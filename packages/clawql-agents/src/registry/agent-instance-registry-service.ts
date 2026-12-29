/**
 * Org-scoped persistent agent instance registry — Effect Tag + Layer.
 * Persistence: $CLAWQL_HOME/agents/registry/orgs/<orgId>/instances.json
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Context, Effect, Layer } from "effect";
import { readJsonObjectFile, shouldUsePostgresJsonState, updateJsonObject } from "clawql-core";
import {
  AGENT_HEARTBEAT_INTERVAL_MS,
  AGENT_IDLE_AFTER_MISSED,
  AGENT_OFFLINE_AFTER_MISSED,
  type AgentHeartbeatOptions,
  type AgentInstanceRecord,
  type AgentInstanceStatus,
  type RegisterAgentInstanceInput,
} from "./types.js";

export type AgentInstanceRegistryFile = {
  readonly version: 1;
  readonly instances: Record<string, AgentInstanceRecord>;
};

export class AgentInstanceRegistryService extends Context.Service<
  AgentInstanceRegistryService,
  {
    readonly registerAgentInstance: (
      input: RegisterAgentInstanceInput
    ) => Effect.Effect<AgentInstanceRecord>;
    readonly heartbeat: (
      agentId: string,
      orgId: string,
      opts?: AgentHeartbeatOptions
    ) => Effect.Effect<AgentInstanceRecord | null>;
    readonly listAgentInstances: (orgId: string) => Effect.Effect<readonly AgentInstanceRecord[]>;
  }
>()("clawql-agents/AgentInstanceRegistryService") {}

function defaultHome(): string {
  const raw = process.env.CLAWQL_HOME?.trim();
  if (raw) return resolve(raw);
  return resolve(homedir(), ".ClawQL");
}

export const agentInstanceRegistryPath = (orgId: string, home?: string): string =>
  join(home ?? defaultHome(), "agents", "registry", "orgs", orgId, "instances.json");

export const statusFromLastActive = (
  lastActiveIso: string,
  nowMs: number = Date.now(),
  intervalMs: number = AGENT_HEARTBEAT_INTERVAL_MS
): AgentInstanceStatus => {
  const last = Date.parse(lastActiveIso);
  if (!Number.isFinite(last)) return "offline";
  const missed = (nowMs - last) / intervalMs;
  if (missed <= AGENT_IDLE_AFTER_MISSED) return "active";
  if (missed <= AGENT_OFFLINE_AFTER_MISSED) return "idle";
  return "offline";
};

const emptyFile = (): AgentInstanceRegistryFile => ({ version: 1, instances: {} });

/** Selects files or Postgres for the home this registry was opened with. */
const stateEnv = (home?: string): NodeJS.ProcessEnv => ({
  ...process.env,
  CLAWQL_HOME: home ?? defaultHome(),
});

const parseFile = (body: Record<string, unknown> | null): AgentInstanceRegistryFile => {
  const instances = body?.instances;
  return instances && typeof instances === "object" && !Array.isArray(instances)
    ? { version: 1, instances: instances as Record<string, AgentInstanceRecord> }
    : emptyFile();
};

/**
 * A missing or damaged file is an empty registry. A database failure is not: it
 * would show a company with nothing registered.
 */
const loadFile = (path: string, env: NodeJS.ProcessEnv): Effect.Effect<AgentInstanceRegistryFile> =>
  Effect.tryPromise({
    try: async () => parseFile(await readJsonObjectFile(path, env)),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.catch((cause) =>
      shouldUsePostgresJsonState(path, env) ? Effect.die(cause) : Effect.succeed(emptyFile())
    )
  );

/**
 * One atomic change, so two servers keep each other's entries. As before, a file
 * that cannot be written is only logged. A database failure reaches the caller.
 */
const changeFile = (
  path: string,
  env: NodeJS.ProcessEnv,
  change: (file: AgentInstanceRegistryFile) => AgentInstanceRegistryFile
): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () => updateJsonObject(path, (current) => ({ ...change(parseFile(current)) }), env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.asVoid,
    Effect.catch((cause) =>
      shouldUsePostgresJsonState(path, env)
        ? Effect.die(cause)
        : Effect.sync(() =>
            console.error(`[clawql-agents] could not save the agent registry: ${cause.message}`)
          )
    )
  );

const refreshStatuses = (
  file: AgentInstanceRegistryFile,
  nowMs: number
): AgentInstanceRegistryFile => {
  const instances: Record<string, AgentInstanceRecord> = {};
  for (const [id, a] of Object.entries(file.instances)) {
    instances[id] = { ...a, status: statusFromLastActive(a.lastActive, nowMs) };
  }
  return { version: 1, instances };
};

export const agentInstanceRegistryLiveLayer = (
  home?: string
): Layer.Layer<AgentInstanceRegistryService> =>
  Layer.succeed(AgentInstanceRegistryService, {
    registerAgentInstance: (input) =>
      Effect.gen(function* () {
        const orgId = input.orgId.trim();
        const agentId = input.agentId.trim();
        if (!orgId || !agentId || !input.parentGatewayId.trim()) {
          return yield* Effect.die(
            new Error("registerAgentInstance requires agentId, orgId, parentGatewayId")
          );
        }
        const path = agentInstanceRegistryPath(orgId, home);
        const now = new Date().toISOString();
        const corr = input.lastCorrelationId?.trim();
        const record: AgentInstanceRecord = {
          agentId,
          agentType: input.agentType,
          parentGatewayId: input.parentGatewayId.trim(),
          orgId,
          lastActive: now,
          status: "active",
          ...(corr ? { lastCorrelationId: corr } : {}),
        };
        yield* changeFile(path, stateEnv(home), (file) => ({
          version: 1,
          instances: { ...file.instances, [agentId]: record },
        }));
        return record;
      }),

    heartbeat: (agentId, orgId, opts) =>
      Effect.gen(function* () {
        const path = agentInstanceRegistryPath(orgId.trim(), home);
        const env = stateEnv(home);
        const file = yield* loadFile(path, env);
        const existing = file.instances[agentId.trim()];
        if (!existing) return null;
        const corr = opts?.lastCorrelationId?.trim();
        const record: AgentInstanceRecord = {
          ...existing,
          lastActive: new Date().toISOString(),
          status: "active",
          ...(corr
            ? { lastCorrelationId: corr }
            : existing.lastCorrelationId
              ? { lastCorrelationId: existing.lastCorrelationId }
              : {}),
        };
        yield* changeFile(path, env, (current) => ({
          version: 1,
          instances: { ...current.instances, [record.agentId]: record },
        }));
        return record;
      }),

    listAgentInstances: (orgId) =>
      Effect.gen(function* () {
        const path = agentInstanceRegistryPath(orgId.trim(), home);
        const env = stateEnv(home);
        const file = yield* loadFile(path, env);
        const refreshed = refreshStatuses(file, Date.now());
        if (JSON.stringify(refreshed) !== JSON.stringify(file)) {
          yield* changeFile(path, env, (current) => refreshStatuses(current, Date.now()));
        }
        return Object.values(refreshed.instances).sort((a, b) =>
          a.agentId.localeCompare(b.agentId)
        );
      }),
  });

export const agentInstanceRegistryMemoryLayer = (
  seed: readonly AgentInstanceRecord[] = []
): Layer.Layer<AgentInstanceRegistryService> => {
  const store = new Map<string, Map<string, AgentInstanceRecord>>();
  for (const a of seed) {
    const byOrg = store.get(a.orgId) ?? new Map();
    byOrg.set(a.agentId, a);
    store.set(a.orgId, byOrg);
  }
  return Layer.succeed(AgentInstanceRegistryService, {
    registerAgentInstance: (input) =>
      Effect.sync(() => {
        const corr = input.lastCorrelationId?.trim();
        const record: AgentInstanceRecord = {
          ...input,
          lastActive: new Date().toISOString(),
          status: "active",
          ...(corr ? { lastCorrelationId: corr } : {}),
        };
        const byOrg = store.get(record.orgId) ?? new Map();
        byOrg.set(record.agentId, record);
        store.set(record.orgId, byOrg);
        return record;
      }),
    heartbeat: (agentId, orgId, opts) =>
      Effect.sync(() => {
        const byOrg = store.get(orgId);
        const existing = byOrg?.get(agentId);
        if (!existing || !byOrg) return null;
        const corr = opts?.lastCorrelationId?.trim();
        const record: AgentInstanceRecord = {
          ...existing,
          lastActive: new Date().toISOString(),
          status: "active",
          ...(corr
            ? { lastCorrelationId: corr }
            : existing.lastCorrelationId
              ? { lastCorrelationId: existing.lastCorrelationId }
              : {}),
        };
        byOrg.set(agentId, record);
        return record;
      }),
    listAgentInstances: (orgId) =>
      Effect.sync(() => {
        const byOrg = store.get(orgId);
        if (!byOrg) return [];
        const now = Date.now();
        return [...byOrg.values()]
          .map((a) => ({ ...a, status: statusFromLastActive(a.lastActive, now) }))
          .sort((a, b) => a.agentId.localeCompare(b.agentId));
      }),
  });
};
