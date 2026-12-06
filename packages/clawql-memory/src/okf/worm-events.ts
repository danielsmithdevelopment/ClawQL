/**
 * Typed MEMORY_* WORM / audit event kinds (Convergence Week / OKF v0.2).
 * Emitted alongside vault lifecycle transitions so compliance queries can
 * join trust signals without walking git history alone.
 *
 * Domain emit path is Effect-primary; Promise façade for erase/MCP edges.
 *
 * Before sinks see an event, {@link sanitizeMemoryWormEventEffect} strips
 * erasable text: readable paths → pathId, query → keyed digest, hit paths →
 * pathIds. The audit sink additionally refuses path-without-pathId.
 */

import { Effect } from "effect";
import {
  keyedWormHashRef,
  loadOrCreateVaultWormHmacKeyEffect,
  upsertPathMapEntryEffect,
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
   * @deprecated Prefer {@link pathId}. Emit sanitizer resolves path → pathId
   * and drops `path` before sinks; the audit sink refuses path-without-pathId.
   */
  path?: string;
  /** Opaque id from the erasable path-map (HMAC/UUID) — safe for append-only WORM. */
  pathId?: string;
  correlationId?: string;
  wormRef?: string | null;
  detail?: Record<string, unknown>;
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

function resolveVaultRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim();
  return v || undefined;
}

/**
 * Resolve readable vault paths to opaque pathIds and scrub erasable detail
 * fields before any sink seals the event.
 */
export function sanitizeMemoryWormEventEffect(
  event: MemoryWormEvent,
  opts?: { vaultRoot?: string; env?: NodeJS.ProcessEnv }
): Effect.Effect<MemoryWormEvent, Error> {
  return Effect.gen(function* () {
    const vault = opts?.vaultRoot ?? resolveVaultRoot(opts?.env);
    let pathId = event.pathId;
    const readablePath = event.path?.replace(/\\/g, "/").replace(/^\/+/, "");

    if (readablePath) {
      if (!vault) {
        return yield* Effect.fail(
          new Error("MEMORY_* event has path but CLAWQL_OBSIDIAN_VAULT_PATH is unset")
        );
      }
      const mapped = yield* upsertPathMapEntryEffect(vault, { path: readablePath });
      pathId = mapped.pathId;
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
          // Already an opaque pathId (32 hex) — keep.
          if (/^[a-f0-9]{32}$/i.test(rel)) {
            pathIds.push(rel.toLowerCase());
            continue;
          }
          const mapped = yield* upsertPathMapEntryEffect(vault, { path: rel });
          pathIds.push(mapped.pathId);
        }
        const { paths: _dropPaths, ...rest } = detail;
        void _dropPaths;
        detail = { ...rest, pathIds };
      }
    } else if (detail && typeof detail.query === "string") {
      return yield* Effect.fail(
        new Error("MEMORY_* detail.query present but vault path unset — cannot keyed-hash")
      );
    }

    const out: MemoryWormEvent = {
      kind: event.kind,
      at: event.at,
      pathId,
      correlationId: event.correlationId,
      wormRef: event.wormRef,
      detail,
    };
    // Never forward readable path to sinks.
    return out;
  });
}

/** Emit a MEMORY_* event to all registered sinks (best-effort) — Effect primary. */
export function emitMemoryWormEventEffect(event: MemoryWormEvent): Effect.Effect<void> {
  return Effect.gen(function* () {
    const sealedExit = yield* Effect.exit(sanitizeMemoryWormEventEffect(event));
    if (sealedExit._tag === "Failure") {
      // Best-effort: drop the event rather than seal erasable text.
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
 * or any sink throws. Best-effort ingest still uses {@link emitMemoryWormEventEffect}.
 */
export function emitMemoryWormEventStrictEffect(
  event: MemoryWormEvent
): Effect.Effect<{ readonly recorded: true }, Error> {
  return Effect.gen(function* () {
    if (sinks.length === 0) {
      return yield* Effect.fail(new Error("No MEMORY_* WORM sinks registered"));
    }
    const sealed = yield* sanitizeMemoryWormEventEffect(event);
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
export async function emitMemoryWormEvent(event: MemoryWormEvent): Promise<void> {
  return Effect.runPromise(emitMemoryWormEventEffect(event));
}

/** Promise façade for strict emit. */
export async function emitMemoryWormEventStrict(
  event: MemoryWormEvent
): Promise<{ readonly recorded: true }> {
  return Effect.runPromise(emitMemoryWormEventStrictEffect(event));
}

export function memoryWormEventFromStatus(input: {
  path: string;
  status: string;
  correlationId?: string;
  wormRef?: string | null;
  previousStatus?: string;
}): MemoryWormEvent | null {
  const at = new Date().toISOString();
  // path is resolved to pathId by sanitizeMemoryWormEventEffect before sinks.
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
