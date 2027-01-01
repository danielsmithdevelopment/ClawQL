/**
 * Typed MEMORY_* WORM / audit event kinds (Convergence Week / OKF v0.2).
 * Emitted alongside vault lifecycle transitions so compliance queries can
 * join trust signals without walking git history alone.
 *
 * Domain emit path is Effect-primary; Promise façade for erase/MCP edges.
 *
 * Before sinks see an event, {@link sanitizeMemoryWormEventEffect} strips
 * erasable text via **lookup-only** path-map resolution (never creates
 * entries — ingest/edit/migrate/erase own upserts under their locks).
 * The audit sink additionally refuses path-without-pathId.
 */

import { getMcpRequestContext } from "clawql-core";
import { Effect, Exit } from "effect";
import {
  keyedWormHashRef,
  loadOrCreateVaultWormHmacKeyEffect,
  lookupPathMapByPathEffect,
  lookupPathMapByPathIdEffect,
} from "../crypto/shred.js";

export const MEMORY_WORM_EVENT_KINDS = [
  "MEMORY_INGESTED",
  "MEMORY_EDITED",
  "MEMORY_RECALL",
  "MEMORY_VERIFIED",
  "MEMORY_STALE",
  "MEMORY_SUPERSEDED",
  "MEMORY_RETRACTED",
  "MEMORY_MIGRATED",
] as const;

export type MemoryWormEventKind = (typeof MEMORY_WORM_EVENT_KINDS)[number];

export type MemoryWormEvent = {
  kind: MemoryWormEventKind;
  at: string;
  /**
   * @deprecated Prefer {@link pathId}. Emit sanitizer looks up path → pathId
   * (no create) and drops `path` before sinks; the audit sink refuses
   * path-without-pathId.
   */
  path?: string;
  /** Opaque id from the erasable path-map (HMAC/UUID) — safe for append-only WORM. */
  pathId?: string;
  correlationId?: string;
  wormRef?: string | null;
  detail?: Record<string, unknown>;
  /** Company of the request that started the memory work, read before its first wait. */
  orgId?: string;
  /** Person on that same request. */
  actor?: string;
};

/** Read once, before the memory work waits. A later read can be another company's request. */
export function memoryWormCompany(): { orgId?: string; actor?: string } {
  const ctx = getMcpRequestContext();
  const orgId = ctx?.orgId?.trim() || ctx?.tenantId?.trim() || undefined;
  const actor = ctx?.sub?.trim() || undefined;
  return { ...(orgId ? { orgId } : {}), ...(actor ? { actor } : {}) };
}

export type EmitMemoryWormOptions = {
  /**
   * Vault root for path-map lookup and query HMAC. Required when the event
   * carries a readable path, pathIds to verify, or a plaintext query.
   * Prefer this over `CLAWQL_OBSIDIAN_VAULT_PATH` (migrate may use `--vault`).
   */
  vaultRoot?: string;
  env?: NodeJS.ProcessEnv;
};

export type MemoryWormSink = (event: MemoryWormEvent) => void | Promise<void>;

const sinks: MemoryWormSink[] = [];

/** Register an optional sink (MCP audit buffer, WORM logger, tests). */
export function registerMemoryWormSink(sink: MemoryWormSink): () => void {
  sinks.push(sink);
  return () => {
    const i = sinks.indexOf(sink);
    if (i >= 0) sinks.splice(i, 1);
  };
}

function resolveVaultRoot(opts?: EmitMemoryWormOptions): string | undefined {
  const fromOpts = opts?.vaultRoot?.trim();
  if (fromOpts) return fromOpts;
  const env = opts?.env ?? process.env;
  const v = env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim();
  return v || undefined;
}

/** Stderr only — never log readable vault paths (logs outlive the vault). */
function warnSanitizeFailure(event: MemoryWormEvent): void {
  const id = event.pathId?.trim() ? ` pathId=${event.pathId.trim().toLowerCase()}` : "";
  process.stderr.write(`[clawql-memory] MEMORY_* WORM sanitize dropped ${event.kind}${id}\n`);
}

/**
 * Lookup-only scrub: resolve readable paths to pathIds already in the map,
 * keyed-hash recall queries, drop unmapped hit paths. Never creates path-map
 * entries (that would resurrect erased notes when recall races erase).
 */
export function sanitizeMemoryWormEventEffect(
  event: MemoryWormEvent,
  opts?: EmitMemoryWormOptions
): Effect.Effect<MemoryWormEvent, Error> {
  return Effect.gen(function* () {
    const vault = resolveVaultRoot(opts);
    let pathId = event.pathId?.trim().toLowerCase() || undefined;
    const readablePath = event.path?.replace(/\\/g, "/").replace(/^\/+/, "");

    if (readablePath) {
      if (!vault) {
        return yield* Effect.fail(
          new Error("MEMORY_* event has path but vaultRoot was not provided")
        );
      }
      const mapped = yield* lookupPathMapByPathEffect(vault, readablePath);
      if (!mapped) {
        return yield* Effect.fail(
          new Error("MEMORY_* path not in path-map (lookup-only; will not create)")
        );
      }
      pathId = mapped.pathId;
    } else if (pathId) {
      // Trust emitter-supplied pathId shape. Erase may have already deleted the
      // map row before MEMORY_RETRACTED; do not require a live map entry here.
      if (!/^[a-f0-9]{32}$/i.test(pathId)) {
        return yield* Effect.fail(new Error(`MEMORY_* pathId is not 32 hex: ${pathId}`));
      }
    }

    let detail = event.detail ? { ...event.detail } : undefined;
    if (detail && vault) {
      if (typeof detail.query === "string") {
        const q = detail.query;
        const vaultKey = yield* loadOrCreateVaultWormHmacKeyEffect(vault);
        detail = {
          ...detail,
          query: {
            length: q.length,
            hash: keyedWormHashRef(vaultKey, q),
          },
        };
      }
      if (Array.isArray(detail.paths) || Array.isArray(detail.pathIds)) {
        const raw = (detail.paths ?? detail.pathIds) as unknown[];
        const pathIds: string[] = [];
        for (const p of raw) {
          if (typeof p !== "string" || !p.trim()) continue;
          const rel = p.replace(/\\/g, "/").replace(/^\/+/, "");
          if (/^[a-f0-9]{32}$/i.test(rel)) {
            const byId = yield* lookupPathMapByPathIdEffect(vault, rel);
            if (byId) pathIds.push(byId.pathId);
            continue;
          }
          const byPath = yield* lookupPathMapByPathEffect(vault, rel);
          if (byPath) pathIds.push(byPath.pathId);
          // Unmapped hit (e.g. erased between recall and emit) — drop.
        }
        const { paths: _dropPaths, ...rest } = detail;
        void _dropPaths;
        detail = { ...rest, pathIds };
      }
    } else if (detail && typeof detail.query === "string") {
      return yield* Effect.fail(
        new Error("MEMORY_* detail.query present but vaultRoot unset — cannot keyed-hash")
      );
    }

    const out: MemoryWormEvent = {
      kind: event.kind,
      at: event.at,
      pathId,
      correlationId: event.correlationId,
      wormRef: event.wormRef,
      detail,
      ...(event.orgId ? { orgId: event.orgId } : {}),
      ...(event.actor ? { actor: event.actor } : {}),
    };
    return out;
  });
}

/** Emit a MEMORY_* event to all registered sinks (best-effort) — Effect primary. */
export function emitMemoryWormEventEffect(
  event: MemoryWormEvent,
  opts?: EmitMemoryWormOptions
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const sealedExit = yield* Effect.exit(sanitizeMemoryWormEventEffect(event, opts));
    if (Exit.isFailure(sealedExit)) {
      warnSanitizeFailure(event);
      return;
    }
    const sealed = sealedExit.value;
    for (const sink of sinks) {
      yield* Effect.tryPromise({
        try: async () => {
          await sink(sealed);
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }).pipe(Effect.ignore);
    }
  });
}

/**
 * Strict emit for regulated memory_edit: fails when no sinks are registered
 * or any sink throws. Best-effort ingest still uses {@link emitMemoryWormEventEffect}
 * (vault write already succeeded; drop+warn rather than fail the write).
 */
export function emitMemoryWormEventStrictEffect(
  event: MemoryWormEvent,
  opts?: EmitMemoryWormOptions
): Effect.Effect<{ readonly recorded: true }, Error> {
  return Effect.gen(function* () {
    if (sinks.length === 0) {
      return yield* Effect.fail(new Error("No MEMORY_* WORM sinks registered"));
    }
    const sealed = yield* sanitizeMemoryWormEventEffect(event, opts);
    for (const sink of sinks) {
      yield* Effect.tryPromise({
        try: async () => {
          await sink(sealed);
        },
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      });
    }
    return { recorded: true as const };
  });
}

/** Promise façade. */
export async function emitMemoryWormEvent(
  event: MemoryWormEvent,
  opts?: EmitMemoryWormOptions
): Promise<void> {
  return Effect.runPromise(emitMemoryWormEventEffect(event, opts));
}

/** Promise façade for strict emit. */
export async function emitMemoryWormEventStrict(
  event: MemoryWormEvent,
  opts?: EmitMemoryWormOptions
): Promise<{ readonly recorded: true }> {
  return Effect.runPromise(emitMemoryWormEventStrictEffect(event, opts));
}

export function memoryWormEventFromStatus(input: {
  path: string;
  status: string;
  correlationId?: string;
  wormRef?: string | null;
  previousStatus?: string;
}): MemoryWormEvent | null {
  const at = new Date().toISOString();
  // path is looked up (not created) by sanitizeMemoryWormEventEffect before sinks.
  const base = {
    at,
    path: input.path,
    correlationId: input.correlationId,
    wormRef: input.wormRef,
    detail: { status: input.status, previousStatus: input.previousStatus },
  };
  switch (input.status) {
    case "stale":
      return { kind: "MEMORY_STALE", ...base };
    case "superseded":
      return { kind: "MEMORY_SUPERSEDED", ...base };
    case "retracted":
      return { kind: "MEMORY_RETRACTED", ...base };
    default:
      return null;
  }
}
