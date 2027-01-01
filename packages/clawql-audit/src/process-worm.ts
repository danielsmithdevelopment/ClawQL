/**
 * Process-scoped durable WORM trail. On by default; set `CLAWQL_WORM_ENABLED=0` to disable.
 * Appends are best-effort unless `CLAWQL_WORM_REQUIRED=1` or `CLAWQL_TIER=regulated`.
 */

import { Context, Effect, Semaphore } from "effect";
import type { WORMAppendInput, WORMEntry } from "./entry.js";
import { isWormEnabled, isWormRequired } from "./enabled.js";
import { AuditError } from "./errors.js";
import {
  createWormTrailConfigFromEnvEffect,
  defaultWormAgentName,
  defaultWormSessionId,
  wormBackendStatusFromConfig,
  type CreateWormTrailConfigOptions,
  type WormBackendStatus,
} from "./env-config.js";
import type { WormUploadStatus } from "./replication/dual-ack.js";
import {
  hasSensitiveWormMetadata,
  isHostedMultiTenantWormMode,
  WORM_SAFE_METADATA_KEYS,
} from "./org-crypto.js";
import { PostgresBackend } from "./storage/postgres.js";
import {
  createWORMAuditTrailEffect,
  WORMAuditTrailService,
  type WORMAuditTrailConfig,
} from "./trail.js";

type TrailSvc = Context.Service.Shape<typeof WORMAuditTrailService>;

/** Prefer `reason`, then `message`, then a nested cause, so boot failures are readable. */
export function auditFailureText(cause: unknown): string {
  if (
    typeof cause === "object" &&
    cause &&
    "reason" in cause &&
    (cause as { reason?: unknown }).reason
  ) {
    const reason = String((cause as { reason: unknown }).reason);
    const nested = "cause" in cause ? (cause as { cause?: unknown }).cause : undefined;
    const nestedText =
      nested instanceof Error && nested.message
        ? nested.message
        : typeof nested === "object" &&
            nested &&
            "reason" in nested &&
            (nested as { reason?: unknown }).reason
          ? String((nested as { reason: unknown }).reason)
          : "";
    return nestedText && !reason.includes(nestedText) ? `${reason}: ${nestedText}` : reason;
  }
  if (cause instanceof Error && cause.message) return cause.message;
  return String(cause);
}

type ProcessWormState = {
  trailSvc: TrailSvc | null;
  appendSem: Semaphore.Semaphore | null;
  bootState: "idle" | "booting" | "ready" | "disabled" | "failed";
  bootFiber: Promise<TrailSvc | null> | null;
  defaultSession: string;
  defaultAgent: string | undefined;
  trailConfig: WORMAuditTrailConfig | null;
  backendStatus: WormBackendStatus | null;
  /** Count of swallowed or required-failed appends (exposed on health). */
  appendFailureCount: number;
  notRunningPrintedAt: number;
  /** A failed start is being tried again. */
  retrying: boolean;
};

/**
 * Shared by every copy of this module in the process. The console loads the ESM build, and a
 * package it uses could load the CommonJS build: both must write to the trail that was started.
 */
const state: ProcessWormState = ((
  globalThis as unknown as Record<symbol, ProcessWormState | undefined>
)[Symbol.for("clawql-audit.process-worm")] ??= {
  trailSvc: null,
  appendSem: null,
  bootState: "idle",
  bootFiber: null,
  defaultSession: "clawql-host",
  defaultAgent: undefined,
  trailConfig: null,
  backendStatus: null,
  appendFailureCount: 0,
  notRunningPrintedAt: Number.NEGATIVE_INFINITY,
  retrying: false,
});

const NOT_RUNNING_MESSAGE_EVERY_MS = 60_000;

/** An entry that nothing will save, although WORM is on. */
function countNotRunning(type: string): void {
  state.appendFailureCount += 1;
  if (Date.now() - state.notRunningPrintedAt < NOT_RUNNING_MESSAGE_EVERY_MS) return;
  state.notRunningPrintedAt = Date.now();
  process.stderr.write(
    `[clawql-audit] ${type} was not saved: WORM is on, but its trail is not running in this process (${state.bootState})\n`
  );
}

export function getProcessWormAppendFailureCount(): number {
  return state.appendFailureCount;
}

export function processWormRequiredFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return isWormRequired(env);
}

export const processWormBootState = (): Effect.Effect<ProcessWormState["bootState"]> =>
  Effect.sync(() => state.bootState);

export const processWormReady = (): Effect.Effect<boolean> =>
  Effect.sync(() => state.bootState === "ready" && state.trailSvc !== null);

/** Local/remote backend kinds after a successful boot (null when disabled / not booted). */
export const processWormBackendStatus = (): Effect.Effect<WormBackendStatus | null> =>
  Effect.sync(() => getProcessWormBackendStatus());

/** Whether each append of the running trail waits for the remote copy (see `backendAcks`). */
export function processWormWaitsForRemote(): boolean {
  return state.trailConfig?.waitForRemote === true;
}

export function getProcessWormBackendStatus(): WormBackendStatus | null {
  // Recompute so Postgres append-only trigger status refreshes after schema init.
  if (state.trailConfig) return wormBackendStatusFromConfig(state.trailConfig);
  return state.backendStatus;
}

/** How far the remote copy is behind. Null when there is none, or the trail is not running. */
export const processWormUploadStatusEffect = (): Effect.Effect<
  WormUploadStatus | null,
  AuditError
> => Effect.suspend(() => state.trailSvc?.uploadStatus() ?? Effect.succeed(null));

/** Who the current request belongs to, from verified claims. */
export type ProcessWormCaller = { readonly orgId?: string; readonly actor?: string };

let resolveCaller: (() => ProcessWormCaller | undefined) | undefined;

/**
 * Let the host say whose request is running. Tool-call entries carry no org of
 * their own, and a hosted trail refuses entries it cannot encrypt for one org.
 */
export function setProcessWormCallerResolver(
  resolver: (() => ProcessWormCaller | undefined) | undefined
): void {
  resolveCaller = resolver;
}

/**
 * An entry keeps the company it already names. The trail does not look up a request at save
 * time: after a wait, that request can belong to another company. Hosted WORM refuses fields
 * that can be personal when there is no company, because there is no key to encrypt them.
 * Such an entry is saved without those fields, and marked.
 */
function withCompany(metadata: WORMAppendInput["metadata"]): WORMAppendInput["metadata"] {
  const caller = resolveCaller?.();
  // The company already on the entry stays. The actor is filled only for that same company,
  // so a later request cannot put its person on an entry that waited.
  if (typeof metadata?.orgId === "string" && metadata.orgId) {
    if (metadata.actor || !caller?.actor || caller.orgId !== metadata.orgId) return metadata;
    return { ...metadata, actor: caller.actor };
  }
  const named =
    caller?.orgId || caller?.actor
      ? {
          ...metadata,
          ...(caller.orgId ? { orgId: caller.orgId } : {}),
          ...(caller.actor && !metadata?.actor ? { actor: caller.actor } : {}),
        }
      : metadata;
  if (typeof named?.orgId === "string" && named.orgId) return named;
  if (!isHostedMultiTenantWormMode(process.env) || !hasSensitiveWormMetadata(named)) {
    return named;
  }
  const open = Object.entries(named ?? {}).filter(([key]) => WORM_SAFE_METADATA_KEYS.has(key));
  return { ...Object.fromEntries(open), category: "no_company" };
}

/** Fill sessionId / agentName when callers omit them. A missing company stays missing. */
export const withProcessWormDefaults = (input: WORMAppendInput): Effect.Effect<WORMAppendInput> =>
  Effect.sync(() => ({
    ...input,
    metadata: withCompany(input.metadata),
    sessionId: input.sessionId || state.defaultSession,
    agentName: input.agentName ?? state.defaultAgent,
  }));

const startTrail = (
  env: NodeJS.ProcessEnv,
  config: WORMAuditTrailConfig,
  stillWanted: () => boolean = () => true
): Effect.Effect<TrailSvc, AuditError> =>
  Effect.gen(function* () {
    const sem = yield* Semaphore.make(1);
    const svc = yield* createWORMAuditTrailEffect(config);
    // Fail-closed regulated: touch Postgres schema + append-only guards before ready
    // so missing triggers never leave a "healthy" pod that only dies on first write.
    if (
      env.CLAWQL_TIER?.trim().toLowerCase() === "regulated" &&
      config.local instanceof PostgresBackend
    ) {
      yield* config.local.ensureSchemaReady();
    }
    if (!stillWanted()) {
      yield* Effect.ignore(svc.stop());
      return yield* Effect.fail(new AuditError({ reason: "process WORM was stopped" }));
    }
    state.appendSem = sem;
    state.trailSvc = svc;
    state.trailConfig = config;
    state.backendStatus = wormBackendStatusFromConfig(config);
    state.bootState = "ready";
    return svc;
  }).pipe(
    Effect.tapError(() =>
      config.local instanceof PostgresBackend ? Effect.ignore(config.local.close()) : Effect.void
    )
  );

/**
 * Try again after a start that failed, for example because the database was down. Until it works
 * the state stays "failed", so appends do not wait for the new try.
 */
export const retryProcessWormBootEffect = (
  env: NodeJS.ProcessEnv = process.env,
  options?: CreateWormTrailConfigOptions
): Effect.Effect<TrailSvc | null, AuditError> =>
  Effect.gen(function* () {
    if (state.bootState !== "failed" || state.retrying) return state.trailSvc;
    state.retrying = true;
    return yield* createWormTrailConfigFromEnvEffect(env, options).pipe(
      Effect.flatMap((config) =>
        config ? startTrail(env, config, () => state.bootState === "failed") : Effect.succeed(null)
      ),
      Effect.ensuring(Effect.sync(() => (state.retrying = false)))
    );
  });

/**
 * Boot the process trail from env (idempotent). Returns null when disabled / failed.
 */
export const bootProcessWormFromEnvEffect = (
  env: NodeJS.ProcessEnv = process.env,
  options?: CreateWormTrailConfigOptions
): Effect.Effect<TrailSvc | null, AuditError> =>
  Effect.gen(function* () {
    if (state.bootState === "ready") return state.trailSvc;
    if (state.bootState === "disabled") return null;
    if (state.bootState === "failed") return null;

    if (state.bootFiber) {
      return yield* Effect.tryPromise({
        try: () => state.bootFiber!,
        catch: (cause) => new AuditError({ reason: "WORM boot wait failed", cause }),
      });
    }

    state.bootState = "booting";
    state.defaultSession = yield* defaultWormSessionId(env);
    state.defaultAgent = yield* defaultWormAgentName(env);

    const config = yield* createWormTrailConfigFromEnvEffect(env, options);
    if (!config) {
      state.bootState = "disabled";
      state.trailConfig = null;
      state.backendStatus = null;
      return null;
    }

    state.trailConfig = config;
    const status = wormBackendStatusFromConfig(config);
    state.backendStatus = status;
    process.stderr.write(
      `[clawql-audit] process WORM backends: local=${status.local}` +
        `${status.localDurable ? " (durable)" : " (not durable)"}` +
        ` remote=${status.remote}\n`
    );

    state.bootFiber = Effect.runPromise(
      startTrail(env, config).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            state.bootState = "failed";
            state.trailSvc = null;
            state.appendSem = null;
            state.trailConfig = null;
            state.backendStatus = null;
          })
        )
      )
    );

    return yield* Effect.tryPromise({
      try: () => state.bootFiber!,
      catch: (cause) =>
        new AuditError({
          reason: `WORM boot failed: ${auditFailureText(cause)}`,
          cause,
        }),
    });
  });

/**
 * Append to the process trail.
 * - Default: best-effort (returns null on failure / not ready).
 * - When {@link isWormRequired}: wait for boot if booting; refuse with AuditError on failure.
 */
export const appendProcessWormEffect = (
  input: WORMAppendInput
): Effect.Effect<WORMEntry | null, AuditError> =>
  Effect.gen(function* () {
    const required = isWormRequired();

    if (state.bootState === "booting" && state.bootFiber) {
      yield* Effect.tryPromise({
        try: () => state.bootFiber!,
        catch: (cause) =>
          new AuditError({
            reason: `WORM boot wait failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      }).pipe(
        Effect.catch((err: AuditError) => {
          if (required) return Effect.fail(err);
          state.appendFailureCount += 1;
          return Effect.succeed(null);
        })
      );
    }

    const svc = state.trailSvc;
    const sem = state.appendSem;
    if (!svc || !sem || state.bootState !== "ready") {
      if (required) {
        state.appendFailureCount += 1;
        return yield* Effect.fail(
          new AuditError({
            reason:
              "Process WORM trail is required (CLAWQL_TIER=regulated or CLAWQL_WORM_REQUIRED=1) but is not ready",
          })
        );
      }
      if (isWormEnabled()) countNotRunning(input.type);
      return null;
    }
    const body = yield* withProcessWormDefaults(input);
    return yield* sem
      .withPermits(1)(svc.append(body))
      .pipe(
        Effect.map((e) => e as WORMEntry | null),
        Effect.catch((err: AuditError) => {
          state.appendFailureCount += 1;
          process.stderr.write(`[clawql-audit] process WORM append failed: ${err.reason}\n`);
          if (required) return Effect.fail(err);
          return Effect.succeed(null);
        })
      );
  });

export const stopProcessWormEffect = (): Effect.Effect<void> =>
  Effect.gen(function* () {
    const svc = state.trailSvc;
    const sem = state.appendSem;
    if (svc && sem && state.bootState === "ready") {
      // Normal shutdown marker (audit 3.03) — distinct from config WORM_DISABLED.
      const body = yield* withProcessWormDefaults({
        type: "WORM_STOPPED",
        timestamp: new Date().toISOString(),
        sessionId: state.defaultSession,
        metadata: { reason: "process_worm_stop" },
      });
      yield* sem
        .withPermits(1)(svc.append(body))
        // A store that does not answer must not keep the process from stopping.
        .pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
    }
    state.trailSvc = null;
    state.appendSem = null;
    state.bootFiber = null;
    state.trailConfig = null;
    state.backendStatus = null;
    state.bootState = "idle";
    if (svc) {
      yield* svc.stop().pipe(Effect.catch(() => Effect.void));
    }
  });

/** Send the remote store every entry that so far is only in the local one. */
export const sendPendingProcessWormEntriesEffect = (): Effect.Effect<void, AuditError> =>
  Effect.suspend(() => state.trailSvc?.drainOutbox() ?? Effect.void);

export const resetProcessWormForTests = (): Effect.Effect<void> => stopProcessWormEffect();

/**
 * When WORM is configured off, open an existing durable local store (if any) and
 * append a final `WORM_DISABLED` marker (audit 3.03). No-op when no store exists.
 */
export const recordProcessWormDisabledEffect = (
  env: NodeJS.ProcessEnv = process.env,
  reason = "CLAWQL_WORM_ENABLED=0"
): Effect.Effect<void> =>
  Effect.gen(function* () {
    // Temporarily allow boot with WORM enabled against the existing sqlite path,
    // append the marker, then tear down — without flipping process.env permanently.
    const patch: NodeJS.ProcessEnv = {
      ...env,
      CLAWQL_WORM_ENABLED: "1",
      // Prefer existing sqlite; never invent a memory trail just to disable.
      CLAWQL_WORM_LOCAL: env.CLAWQL_WORM_LOCAL?.trim() || "sqlite",
    };
    const prev = {
      enabled: process.env.CLAWQL_WORM_ENABLED,
      local: process.env.CLAWQL_WORM_LOCAL,
      remote: process.env.CLAWQL_WORM_REMOTE,
      tier: process.env.CLAWQL_TIER,
    };
    try {
      process.env.CLAWQL_WORM_ENABLED = "1";
      process.env.CLAWQL_WORM_LOCAL = patch.CLAWQL_WORM_LOCAL;
      // Avoid regulated refusals during the disable marker write.
      delete process.env.CLAWQL_TIER;
      const svc = yield* bootProcessWormFromEnvEffect(patch).pipe(
        Effect.catch(() => Effect.succeed(null))
      );
      if (!svc) return;
      const body = yield* withProcessWormDefaults({
        type: "WORM_DISABLED",
        timestamp: new Date().toISOString(),
        sessionId: state.defaultSession,
        metadata: { reason },
      });
      if (state.appendSem) {
        yield* state.appendSem
          .withPermits(1)(svc.append(body))
          .pipe(Effect.catch(() => Effect.void));
      }
      yield* stopProcessWormEffect();
    } finally {
      if (prev.enabled === undefined) delete process.env.CLAWQL_WORM_ENABLED;
      else process.env.CLAWQL_WORM_ENABLED = prev.enabled;
      if (prev.local === undefined) delete process.env.CLAWQL_WORM_LOCAL;
      else process.env.CLAWQL_WORM_LOCAL = prev.local;
      if (prev.remote === undefined) delete process.env.CLAWQL_WORM_REMOTE;
      else process.env.CLAWQL_WORM_REMOTE = prev.remote;
      if (prev.tier === undefined) delete process.env.CLAWQL_TIER;
      else process.env.CLAWQL_TIER = prev.tier;
    }
  });

/** Thin host façade — MCP / Express boot. */
export async function bootProcessWormFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options?: CreateWormTrailConfigOptions
): Promise<TrailSvc | null> {
  return Effect.runPromise(
    bootProcessWormFromEnvEffect(env, options).pipe(Effect.catch(() => Effect.succeed(null)))
  );
}

/** Thin host façade — AuthEventSink / MemoryWormSink / fire-and-forget. */
export async function appendProcessWorm(input: WORMAppendInput): Promise<WORMEntry | null> {
  return Effect.runPromise(appendProcessWormEffect(input));
}

export async function stopProcessWorm(): Promise<void> {
  return Effect.runPromise(stopProcessWormEffect());
}

export function getProcessWormService(): TrailSvc | null {
  return state.trailSvc;
}
