/**
 * Optional register/heartbeat hooks used from AgentAdapter start/health.
 * Uses live file registry when orgId + parentGatewayId are configured.
 */

import { Cause, Effect } from "effect";
import type { AgentName, ClawQLAgentConfig } from "../shared/types.js";
import {
  AgentInstanceRegistryService,
  agentInstanceRegistryLiveLayer,
} from "./agent-instance-registry-service.js";
import { warnIfAgentRegistryMissingParentGateway } from "./registry-startup-warnings.js";
import { isPersistentAgentType, type PersistentAgentType } from "./types.js";

export type RegistrySessionHints = {
  readonly agentId: string;
  readonly agentName: AgentName;
};

const resolveOrgId = (config: ClawQLAgentConfig): string =>
  config.orgId?.trim() || process.env.CLAWQL_ORG_ID?.trim() || "";

const resolveParentGatewayId = (config: ClawQLAgentConfig): string =>
  config.parentGatewayId?.trim() || process.env.CLAWQL_PARENT_GATEWAY_ID?.trim() || "";

const resolveHome = (config: ClawQLAgentConfig): string | undefined =>
  config.registryHome?.trim() || undefined;

/** The registry only feeds the topology view, so an agent runs without it. Say so. */
const logRegistryFailure = <A, E, R>(
  self: Effect.Effect<A, E, R>
): Effect.Effect<A | void, never, R> =>
  Effect.catchCause(self, (cause) =>
    Effect.sync(() =>
      console.error(`[clawql-agents] agent registry not updated: ${Cause.pretty(cause)}`)
    )
  );

/**
 * After start(): register persistent agent instance when org + gateway configured.
 */
export const registerAgentInstanceOnStart = (
  config: ClawQLAgentConfig,
  hints: RegistrySessionHints
): Effect.Effect<void> => {
  if (!isPersistentAgentType(hints.agentName)) return Effect.void;
  const orgId = resolveOrgId(config);
  const parentGatewayId = resolveParentGatewayId(config);
  if (orgId && !parentGatewayId) {
    return warnIfAgentRegistryMissingParentGateway(config, hints.agentName, {
      agentId: hints.agentId,
    });
  }
  if (!orgId || !parentGatewayId) return Effect.void;

  const agentId =
    config.agentInstanceId?.trim() ||
    hints.agentId ||
    `${hints.agentName}-${Date.now().toString(36)}`;

  return Effect.gen(function* () {
    const reg = yield* AgentInstanceRegistryService;
    const lastCorrelationId =
      config.lastCorrelationId?.trim() || process.env.CLAWQL_AGENT_CORRELATION_ID?.trim() || "";
    yield* reg.registerAgentInstance({
      agentId,
      agentType: hints.agentName as PersistentAgentType,
      parentGatewayId,
      orgId,
      ...(lastCorrelationId ? { lastCorrelationId } : {}),
    });
  }).pipe(
    Effect.provide(agentInstanceRegistryLiveLayer(resolveHome(config))),
    logRegistryFailure,
    Effect.asVoid
  );
};

/**
 * From health(): heartbeat when registry + identity configured.
 *
 * Reconnect / backfill: if the instance was never registered (process started
 * before Gap B, or start() ran without org/gateway), and `parentGatewayId` is
 * now available, upsert via `registerAgentInstance` so topology sees it without
 * requiring a full adapter restart.
 */
export const heartbeatAgentInstanceOnHealth = (
  config: ClawQLAgentConfig | null,
  hints: {
    readonly agentId?: string;
    readonly agentName: AgentName;
    readonly lastCorrelationId?: string;
  }
): Effect.Effect<void> => {
  if (!config || !isPersistentAgentType(hints.agentName)) return Effect.void;
  const orgId = resolveOrgId(config);
  if (!orgId) return Effect.void;
  const agentId = config.agentInstanceId?.trim() || hints.agentId || "";
  if (!agentId) return Effect.void;
  const parentGatewayId = resolveParentGatewayId(config);
  const lastCorrelationId =
    hints.lastCorrelationId?.trim() ||
    config.lastCorrelationId?.trim() ||
    process.env.CLAWQL_AGENT_CORRELATION_ID?.trim() ||
    "";

  return Effect.gen(function* () {
    const reg = yield* AgentInstanceRegistryService;
    const beat = yield* reg.heartbeat(
      agentId,
      orgId,
      lastCorrelationId ? { lastCorrelationId } : undefined
    );
    if (beat) return;
    // Unknown to registry — reconnect only when we can form a full record.
    if (!parentGatewayId) {
      yield* warnIfAgentRegistryMissingParentGateway(config, hints.agentName, {
        agentId,
      });
      return;
    }
    yield* reg.registerAgentInstance({
      agentId,
      agentType: hints.agentName as PersistentAgentType,
      parentGatewayId,
      orgId,
      ...(lastCorrelationId ? { lastCorrelationId } : {}),
    });
  }).pipe(
    Effect.provide(agentInstanceRegistryLiveLayer(resolveHome(config))),
    logRegistryFailure,
    Effect.asVoid
  );
};
