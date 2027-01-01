/**
 * Domain → WORM append mappers + thin host sink façades.
 * clawql-audit does not depend on clawql-auth / clawql-memory; shapes are structural.
 */

import { Effect } from "effect";
import type { WORMAppendInput, WORMEntry, WORMEntryType } from "./entry.js";
import type { AuditError } from "./errors.js";
import { appendProcessWorm, appendProcessWormEffect } from "./process-worm.js";

export type AuthWormEvent = {
  type: string;
  timestamp: string;
  [key: string]: unknown;
};

export type MemoryWormEventLike = {
  kind: string;
  at: string;
  /** Readable vault path — refused unless `pathId` is also set (then dropped). */
  path?: string;
  /** Opaque path-map id — required when a vault path would otherwise be sealed. */
  pathId?: string;
  correlationId?: string;
  wormRef?: string | null;
  detail?: Record<string, unknown>;
  orgId?: string;
  actor?: string;
};

function looksLikeVaultPath(value: string): boolean {
  const v = value.replace(/\\/g, "/");
  return v.includes("/") || /\.(md|cqk)$/i.test(v) || /^Memory\b/i.test(v);
}

/**
 * Defense in depth: emit-side sanitize should already keyed-hash queries and
 * map paths → pathIds. Refuse plaintext that slipped through.
 */
function scrubMemoryDetail(
  detail: Record<string, unknown> | undefined
): Effect.Effect<Record<string, unknown> | undefined, Error> {
  if (!detail) return Effect.succeed(undefined);
  return Effect.gen(function* () {
    const out: Record<string, unknown> = { ...detail };
    if (typeof out.query === "string") {
      return yield* Effect.fail(
        new Error("MEMORY_* detail.query must be a keyed digest, not plaintext")
      );
    }
    for (const key of ["paths", "pathIds"] as const) {
      const arr = out[key];
      if (!Array.isArray(arr)) continue;
      for (const p of arr) {
        if (typeof p === "string" && looksLikeVaultPath(p)) {
          return yield* Effect.fail(
            new Error(`MEMORY_* detail.${key} must be opaque pathIds, not vault paths`)
          );
        }
      }
    }
    if (Array.isArray(out.pathIds) && "paths" in out) {
      delete out.paths;
    }
    return out;
  });
}

export type WebWormEventLike = {
  type: string;
  ts: string;
  provider?: string;
  query?: string;
  url?: string;
  reason?: string;
  fallback?: string;
  correlationId?: string;
  ok?: boolean;
  detail?: string;
  orgId?: string;
  actor?: string;
};

export type PaymentWormEventLike = {
  ts: string;
  category: string;
  action: string;
  summary: string;
  correlationId?: string;
  payload?: Record<string, unknown>;
  /** The company the payment belongs to. */
  orgId?: string;
  actor?: string;
};

export type InferenceCallLike = {
  timestamp?: string;
  orgId?: string;
  actor?: string;
  correlationId?: string;
  modelId: string;
  provider?: string;
  model?: string;
  tier?: string;
  team?: string;
  tenantId?: string;
  virtualKeyId?: string;
  messageCount?: number;
  cacheIntent?: string;
};

export type InferenceResultLike = {
  timestamp?: string;
  orgId?: string;
  /** Person or service the API key belongs to. */
  actor?: string;
  correlationId?: string;
  modelId: string;
  provider?: string;
  tier?: string;
  virtualKeyId?: string;
  ok: boolean;
  latencyMs?: number;
  cacheHit?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  detail?: string;
};

/** Routing audit rows from clawql-inference (`model_escalation`, `agent_coordination`). */
export type InferenceAuditEntryLike = {
  ts: string;
  category: string;
  action: string;
  summary: string;
  correlationId?: string;
  payload?: Record<string, unknown>;
};

export const wormInputFromAuthEvent = (event: AuthWormEvent): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => {
    const { type, timestamp, ...rest } = event;
    const actor =
      typeof rest.actor === "string" && rest.actor.trim()
        ? rest.actor.trim()
        : typeof rest.subjectId === "string" && rest.subjectId.trim()
          ? rest.subjectId.trim()
          : undefined;
    return {
      type: type as WORMEntryType,
      timestamp,
      sessionId: "",
      metadata: { source: "auth", ...rest, ...(actor ? { actor } : {}) },
    };
  });

/**
 * Never seal readable `path`. Refuse events that still carry `path` without
 * `pathId` (emit-side sanitize must resolve path → pathId first).
 * Keep in sync with `sealedMemoryWormMetadataJson` in clawql-memory testing.
 */
export const wormInputFromMemoryEvent = (
  event: MemoryWormEventLike
): Effect.Effect<WORMAppendInput, Error> =>
  Effect.gen(function* () {
    if (event.path && !event.pathId) {
      return yield* Effect.fail(
        new Error(
          "MEMORY_* WORM event has readable path without pathId — refuse to seal erasable path"
        )
      );
    }
    const detail = yield* scrubMemoryDetail(event.detail);
    return {
      type: event.kind as WORMEntryType,
      timestamp: event.at,
      sessionId: "",
      metadata: {
        source: "memory",
        ...(event.pathId ? { pathId: event.pathId } : {}),
        correlationId: event.correlationId,
        wormRef: event.wormRef ?? undefined,
        detail,
        ...(event.orgId ? { orgId: event.orgId } : {}),
        ...(event.actor ? { actor: event.actor } : {}),
      },
    } satisfies WORMAppendInput;
  });

export const wormInputFromWebEvent = (event: WebWormEventLike): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: event.type as WORMEntryType,
    timestamp: event.ts,
    sessionId: "",
    metadata: {
      source: "web",
      provider: event.provider,
      query: event.query,
      url: event.url,
      reason: event.reason,
      fallback: event.fallback,
      correlationId: event.correlationId,
      ok: event.ok,
      detail: event.detail,
      ...(event.orgId ? { orgId: event.orgId } : {}),
      ...(event.actor ? { actor: event.actor } : {}),
    },
  }));

export const wormInputFromPaymentEvent = (
  entry: PaymentWormEventLike
): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: entry.action as WORMEntryType,
    timestamp: entry.ts,
    sessionId: "",
    metadata: {
      source: "payments",
      ...(entry.orgId ? { orgId: entry.orgId } : {}),
      ...(entry.actor ? { actor: entry.actor } : {}),
      category: entry.category,
      summary: entry.summary,
      correlationId: entry.correlationId,
      payload: entry.payload,
    },
  }));

export const wormInputFromInferenceCall = (
  input: InferenceCallLike
): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: "INFERENCE_CALL",
    timestamp: input.timestamp ?? new Date().toISOString(),
    sessionId: input.correlationId ?? "",
    virtualKeyId: input.virtualKeyId,
    metadata: {
      source: "inference",
      orgId: input.orgId,
      actor: input.actor,
      modelId: input.modelId,
      provider: input.provider,
      model: input.model,
      tier: input.tier,
      team: input.team,
      tenantId: input.tenantId,
      messageCount: input.messageCount,
      cacheIntent: input.cacheIntent,
      correlationId: input.correlationId,
    },
  }));

export const wormInputFromInferenceResult = (
  input: InferenceResultLike
): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: "INFERENCE_RESULT",
    timestamp: input.timestamp ?? new Date().toISOString(),
    sessionId: input.correlationId ?? "",
    virtualKeyId: input.virtualKeyId,
    metadata: {
      source: "inference",
      orgId: input.orgId,
      actor: input.actor,
      modelId: input.modelId,
      provider: input.provider,
      tier: input.tier,
      ok: input.ok,
      latencyMs: input.latencyMs,
      cacheHit: input.cacheHit,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      detail: input.detail,
      correlationId: input.correlationId,
    },
  }));

export const wormInputFromInferenceAuditEntry = (
  entry: InferenceAuditEntryLike
): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: entry.action as WORMEntryType,
    timestamp: entry.ts,
    sessionId: entry.correlationId ?? "",
    metadata: {
      source: "inference",
      category: entry.category,
      summary: entry.summary,
      correlationId: entry.correlationId,
      payload: entry.payload,
    },
  }));

export const wormInputFromToolAttempt = (input: {
  toolName?: string;
  operationId?: string;
  sessionId?: string;
  argKeys?: string[];
  /** Defaults to `execute` when operationId set, else `mcp`. */
  source?: string;
}): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: "TOOL_CALL_ATTEMPT",
    timestamp: new Date().toISOString(),
    sessionId: input.sessionId ?? "",
    metadata: {
      source: input.source ?? (input.operationId ? "execute" : "mcp"),
      toolName: input.toolName,
      operationId: input.operationId,
      argKeys: input.argKeys,
    },
  }));

export const wormInputFromToolResult = (input: {
  toolName?: string;
  operationId?: string;
  sessionId?: string;
  ok: boolean;
  detail?: string;
  source?: string;
}): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: "TOOL_CALL_RESULT",
    timestamp: new Date().toISOString(),
    sessionId: input.sessionId ?? "",
    metadata: {
      source: input.source ?? (input.operationId ? "execute" : "mcp"),
      toolName: input.toolName,
      operationId: input.operationId,
      ok: input.ok,
      detail: input.detail,
    },
  }));

export const wormInputFromPanguardDeny = (input: {
  toolName: string;
  reason?: string;
  orgId?: string;
  actor?: string;
}): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: "PANGUARD_DENY",
    timestamp: new Date().toISOString(),
    sessionId: "",
    metadata: {
      source: "panguard",
      toolName: input.toolName,
      reason: input.reason ?? `Panguard policy blocked tool: ${input.toolName}`,
      ...(input.orgId ? { orgId: input.orgId } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
    },
  }));

export const wormInputFromPanguardAllow = (input: {
  toolName: string;
  orgId?: string;
  actor?: string;
}): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    type: "PANGUARD_ALLOW",
    timestamp: new Date().toISOString(),
    sessionId: "",
    metadata: {
      source: "panguard",
      toolName: input.toolName,
      ...(input.orgId ? { orgId: input.orgId } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
    },
  }));

export const appendAuthEventToWormEffect = (
  event: AuthWormEvent
): Effect.Effect<WORMEntry | null, AuditError> =>
  Effect.gen(function* () {
    const input = yield* wormInputFromAuthEvent(event);
    return yield* appendProcessWormEffect(input);
  });

export const appendMemoryEventToWormEffect = (
  event: MemoryWormEventLike
): Effect.Effect<WORMEntry | null, AuditError | Error> =>
  Effect.gen(function* () {
    const input = yield* wormInputFromMemoryEvent(event);
    return yield* appendProcessWormEffect(input);
  });

export const appendWebEventToWormEffect = (
  event: WebWormEventLike
): Effect.Effect<WORMEntry | null, AuditError> =>
  Effect.gen(function* () {
    const input = yield* wormInputFromWebEvent(event);
    return yield* appendProcessWormEffect(input);
  });

export const appendPaymentEventToWormEffect = (
  entry: PaymentWormEventLike
): Effect.Effect<WORMEntry | null, AuditError> =>
  Effect.gen(function* () {
    const input = yield* wormInputFromPaymentEvent(entry);
    return yield* appendProcessWormEffect(input);
  });

export const appendInferenceCallToWormEffect = (
  input: InferenceCallLike
): Effect.Effect<WORMEntry | null, AuditError> =>
  Effect.gen(function* () {
    const body = yield* wormInputFromInferenceCall(input);
    return yield* appendProcessWormEffect(body);
  });

export const appendInferenceResultToWormEffect = (
  input: InferenceResultLike
): Effect.Effect<WORMEntry | null, AuditError> =>
  Effect.gen(function* () {
    const body = yield* wormInputFromInferenceResult(input);
    return yield* appendProcessWormEffect(body);
  });

export const appendInferenceAuditEntryToWormEffect = (
  entry: InferenceAuditEntryLike
): Effect.Effect<WORMEntry | null, AuditError> =>
  Effect.gen(function* () {
    const body = yield* wormInputFromInferenceAuditEntry(entry);
    return yield* appendProcessWormEffect(body);
  });

/** Host AuthEventSink — inject into createAuth({ authEventSink }). */
export function createAuthEventWormSink(): (event: AuthWormEvent) => Promise<void> {
  return async (event) => {
    await appendProcessWorm(await Effect.runPromise(wormInputFromAuthEvent(event)));
  };
}

/** Host MemoryWormSink — pass to registerMemoryWormSink. */
export function createMemoryWormSink(): (event: MemoryWormEventLike) => Promise<void> {
  return async (event) => {
    const entry = await appendProcessWorm(await Effect.runPromise(wormInputFromMemoryEvent(event)));
    // Strict memory_edit (regulated) needs a thrown error when the trail is
    // disabled / not booted; best-effort ingest emit ignores sink failures.
    if (!entry) {
      throw new Error("WORM append returned null (trail disabled or not ready)");
    }
  };
}
