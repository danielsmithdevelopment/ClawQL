/**
 * Org-scoped gateway registry — Effect Tag + Layer.
 * Persistence: $CLAWQL_HOME/network/registry/orgs/<orgId>/gateways.json
 */

import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import { readJsonObjectFile, shouldUsePostgresJsonState, updateJsonObject } from "clawql-core";
import { defaultClawqlHome, networkRoot } from "../internal/paths.js";
import {
  GATEWAY_DEGRADED_AFTER_MISSED,
  GATEWAY_HEARTBEAT_INTERVAL_MS,
  GATEWAY_OFFLINE_AFTER_MISSED,
  type GatewayRecord,
  type GatewayStatus,
  type RegisterGatewayInput,
} from "./types.js";

export type GatewayRegistryFile = {
  readonly version: 1;
  readonly gateways: Record<string, GatewayRecord>;
};

export class GatewayRegistryService extends Context.Service<
  GatewayRegistryService,
  {
    readonly registerGateway: (input: RegisterGatewayInput) => Effect.Effect<GatewayRecord>;
    readonly heartbeat: (gatewayId: string, orgId: string) => Effect.Effect<GatewayRecord | null>;
    readonly listMeshPeers: (orgId: string) => Effect.Effect<readonly GatewayRecord[]>;
  }
>()("clawql-network/GatewayRegistryService") {}

export const gatewayRegistryPath = (orgId: string, home?: string): string =>
  join(networkRoot(home ?? defaultClawqlHome()), "registry", "orgs", orgId, "gateways.json");

export const statusFromLastSeen = (
  lastSeenIso: string,
  nowMs: number = Date.now(),
  intervalMs: number = GATEWAY_HEARTBEAT_INTERVAL_MS
): GatewayStatus => {
  const last = Date.parse(lastSeenIso);
  if (!Number.isFinite(last)) return "offline";
  const missed = (nowMs - last) / intervalMs;
  if (missed <= GATEWAY_DEGRADED_AFTER_MISSED) return "healthy";
  if (missed <= GATEWAY_OFFLINE_AFTER_MISSED) return "degraded";
  return "offline";
};

const emptyFile = (): GatewayRegistryFile => ({ version: 1, gateways: {} });

/** Selects files or Postgres for the home this registry was opened with. */
const stateEnv = (home?: string): NodeJS.ProcessEnv => ({
  ...process.env,
  CLAWQL_HOME: home ?? defaultClawqlHome(),
});

const parseFile = (body: Record<string, unknown> | null): GatewayRegistryFile => {
  const gateways = body?.gateways;
  return gateways && typeof gateways === "object" && !Array.isArray(gateways)
    ? { version: 1, gateways: gateways as Record<string, GatewayRecord> }
    : emptyFile();
};

/**
 * A missing or damaged file is an empty registry. A database failure is not: it
 * would show a company with nothing registered.
 */
const loadFile = (path: string, env: NodeJS.ProcessEnv): Effect.Effect<GatewayRegistryFile> =>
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
  change: (file: GatewayRegistryFile) => GatewayRegistryFile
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
            console.error(`[clawql-network] could not save the gateway registry: ${cause.message}`)
          )
    )
  );

const refreshStatuses = (file: GatewayRegistryFile, nowMs: number): GatewayRegistryFile => {
  const gateways: Record<string, GatewayRecord> = {};
  for (const [id, g] of Object.entries(file.gateways)) {
    gateways[id] = { ...g, status: statusFromLastSeen(g.lastSeen, nowMs) };
  }
  return { version: 1, gateways };
};

export const gatewayRegistryLiveLayer = (home?: string): Layer.Layer<GatewayRegistryService> =>
  Layer.succeed(GatewayRegistryService, {
    registerGateway: (input) =>
      Effect.gen(function* () {
        const orgId = input.orgId.trim();
        const gatewayId = input.gatewayId.trim();
        if (!orgId || !gatewayId) {
          return yield* Effect.die(new Error("registerGateway requires orgId and gatewayId"));
        }
        const path = gatewayRegistryPath(orgId, home);
        const now = new Date().toISOString();
        const record: GatewayRecord = {
          gatewayId,
          orgId,
          kind: input.kind,
          meshIdentity: input.meshIdentity.trim(),
          ownerDeveloper:
            input.kind === "edge" ? input.ownerDeveloper?.trim() || undefined : undefined,
          lastSeen: now,
          status: "healthy",
        };
        yield* changeFile(path, stateEnv(home), (file) => ({
          version: 1,
          gateways: { ...file.gateways, [gatewayId]: record },
        }));
        return record;
      }),

    heartbeat: (gatewayId, orgId) =>
      Effect.gen(function* () {
        const path = gatewayRegistryPath(orgId.trim(), home);
        const env = stateEnv(home);
        const file = yield* loadFile(path, env);
        const existing = file.gateways[gatewayId.trim()];
        if (!existing) return null;
        const now = new Date().toISOString();
        const record: GatewayRecord = {
          ...existing,
          lastSeen: now,
          status: "healthy",
        };
        yield* changeFile(path, env, (current) => ({
          version: 1,
          gateways: { ...current.gateways, [record.gatewayId]: record },
        }));
        return record;
      }),

    listMeshPeers: (orgId) =>
      Effect.gen(function* () {
        const path = gatewayRegistryPath(orgId.trim(), home);
        const env = stateEnv(home);
        const file = yield* loadFile(path, env);
        const refreshed = refreshStatuses(file, Date.now());
        if (JSON.stringify(refreshed) !== JSON.stringify(file)) {
          yield* changeFile(path, env, (current) => refreshStatuses(current, Date.now()));
        }
        return Object.values(refreshed.gateways).sort((a, b) =>
          a.gatewayId.localeCompare(b.gatewayId)
        );
      }),
  });

/** In-memory registry for unit tests. */
export const gatewayRegistryMemoryLayer = (
  seed: readonly GatewayRecord[] = []
): Layer.Layer<GatewayRegistryService> => {
  const store = new Map<string, Map<string, GatewayRecord>>();
  for (const g of seed) {
    const byOrg = store.get(g.orgId) ?? new Map();
    byOrg.set(g.gatewayId, g);
    store.set(g.orgId, byOrg);
  }

  return Layer.succeed(GatewayRegistryService, {
    registerGateway: (input) =>
      Effect.sync(() => {
        const now = new Date().toISOString();
        const record: GatewayRecord = {
          ...input,
          ownerDeveloper: input.kind === "edge" ? input.ownerDeveloper : undefined,
          lastSeen: now,
          status: "healthy",
        };
        const byOrg = store.get(record.orgId) ?? new Map();
        byOrg.set(record.gatewayId, record);
        store.set(record.orgId, byOrg);
        return record;
      }),
    heartbeat: (gatewayId, orgId) =>
      Effect.sync(() => {
        const byOrg = store.get(orgId);
        const existing = byOrg?.get(gatewayId);
        if (!existing || !byOrg) return null;
        const record: GatewayRecord = {
          ...existing,
          lastSeen: new Date().toISOString(),
          status: "healthy",
        };
        byOrg.set(gatewayId, record);
        return record;
      }),
    listMeshPeers: (orgId) =>
      Effect.sync(() => {
        const byOrg = store.get(orgId);
        if (!byOrg) return [];
        const now = Date.now();
        return [...byOrg.values()]
          .map((g) => ({ ...g, status: statusFromLastSeen(g.lastSeen, now) }))
          .sort((a, b) => a.gatewayId.localeCompare(b.gatewayId));
      }),
  });
};
