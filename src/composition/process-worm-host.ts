/**
 * Boot process clawql-audit WORM + register host sinks (memory; auth sink exported).
 * Call once at MCP/HTTP process start. Hash-chained local WORM is on by default;
 * set `CLAWQL_WORM_ENABLED=0` to disable.
 *
 * `clawql-audit` is dynamic-imported so WORM-off Ready (equal-arm) never evaluates
 * cbor/qrcode/raptorq/S3.
 */

function wormEnabledFromEnvSync(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CLAWQL_WORM_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
  return true;
}

import { createRequire } from "node:module";
import { createConsoleAuditEncryptedEntriesChecker, readableErrorText } from "clawql-core";
import { Effect, Result } from "effect";

const requireFromHere = createRequire(import.meta.url);

type ClawqlAudit = typeof import("clawql-audit");

let memoryUnsub: (() => void) | undefined;
let booted = false;
let auditMod: ClawqlAudit | null = null;
let retryTimer: NodeJS.Timeout | undefined;
const RETRY_MS = 30_000;

function copyMemoryEvents(audit: ClawqlAudit): void {
  try {
    const { registerMemoryWormSink } = requireFromHere(
      "clawql-memory/okf"
    ) as typeof import("clawql-memory/okf");
    memoryUnsub = registerMemoryWormSink(audit.createMemoryWormSink());
  } catch {
    /* memory package optional */
  }
}

async function loadAudit(): Promise<ClawqlAudit> {
  if (auditMod) return auditMod;
  auditMod = await import("clawql-audit");
  return auditMod;
}

/**
 * Best-effort boot. Safe when WORM is disabled. Idempotent.
 * Prefer {@link ensureProcessWormHostBootedEffect} for Effect callers.
 *
 * Loads `clawql-memory/okf` only when the trail actually boots — keep slim
 * listen (memory=off, WORM off) off the embedding / ONNX graph.
 */
export function ensureProcessWormHostBootedEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    if (booted) return;

    // Regulated profile: compose fail-closed controls before WORM / plugins (audit 3.05).
    if (tierIsRegulated(env)) {
      const { applyRegulatedProfileEnvEffect } = yield* Effect.promise(
        () => import("./regulated-profile.js")
      );
      yield* applyRegulatedProfileEnvEffect(env);
    }

    if (!wormEnabledFromEnvSync(env)) {
      process.stderr.write(
        "[clawql] WARNING: process WORM disabled (CLAWQL_WORM_ENABLED=0). " +
          "Hash-chained audit trail is off for this process.\n"
      );
      const tier = env.CLAWQL_TIER?.trim().toLowerCase();
      if (tier === "regulated") {
        // Do not set `booted` — operator can fix env and retry.
        return yield* Effect.fail(
          new Error(
            "CLAWQL_TIER=regulated refuses to start with WORM disabled. " +
              "Unset CLAWQL_WORM_ENABLED=0 or leave the regulated profile."
          )
        );
      }
      // Audit 3.03: if a durable local store already exists, append WORM_DISABLED once.
      const audit = yield* Effect.promise(() => loadAudit());
      if (typeof audit.recordProcessWormDisabledEffect === "function") {
        yield* audit
          .recordProcessWormDisabledEffect(env, "CLAWQL_WORM_ENABLED=0")
          .pipe(Effect.catch(() => Effect.void));
      }
      booted = true;
      return;
    }
    const audit = yield* Effect.promise(() => loadAudit());
    const options = {
      orgCrypto: {
        env,
        hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(env),
      },
    };
    const start = yield* audit.bootProcessWormFromEnvEffect(env, options).pipe(Effect.result);
    if (Result.isFailure(start)) {
      const code = audit.databaseUnreachableCode(start.failure);
      if (!code || tierIsRegulated(env) || audit.processWormRequiredFromEnv(env)) {
        return yield* Effect.fail(new Error(readableErrorText(start.failure)));
      }
      process.stderr.write(
        `[clawql] the WORM database is not reachable (${code}), trying again every ` +
          `${RETRY_MS / 1000} s. Until then WORM entries are not saved.\n`
      );
      booted = true;
      retryTimer = setInterval(() => {
        void Effect.runPromise(
          audit.retryProcessWormBootEffect(env, options).pipe(
            Effect.map((svc) => {
              if (!svc) return;
              clearInterval(retryTimer);
              copyMemoryEvents(audit);
              process.stderr.write("[clawql] process WORM is running now\n");
            }),
            Effect.ignore
          )
        );
      }, RETRY_MS);
      retryTimer.unref();
      return;
    }
    const svc = start.success;
    if (!svc) {
      if (tierIsRegulated(env)) {
        return yield* Effect.fail(
          new Error(
            "CLAWQL_TIER=regulated requires a durable process WORM trail. " +
              "Check CLAWQL_WORM_* backends (sqlite/postgres local; s3 remote)."
          )
        );
      }
      booted = true;
      return;
    }
    const status = audit.getProcessWormBackendStatus() ?? null;
    if (tierIsRegulated(env) && status && (!status.localDurable || status.remote === "memory")) {
      yield* audit.stopProcessWormEffect().pipe(Effect.catch(() => Effect.void));
      return yield* Effect.fail(
        new Error(
          "CLAWQL_TIER=regulated refuses non-durable WORM backends " +
            `(local=${status.local}, remote=${status.remote}).`
        )
      );
    }
    copyMemoryEvents(audit);
    booted = true;
    if (status) {
      process.stderr.write(
        `[clawql] process WORM ready local=${status.local} remote=${status.remote}\n`
      );
    } else if (env.CLAWQL_WORM_DEBUG?.trim() === "1") {
      process.stderr.write("[clawql] process WORM trail ready (clawql-audit)\n");
    }
  });
}

function tierIsRegulated(env: NodeJS.ProcessEnv): boolean {
  return env.CLAWQL_TIER?.trim().toLowerCase() === "regulated";
}

/** Promise façade for MCP/HTTP process start. */
export async function ensureProcessWormHostBooted(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return Effect.runPromise(ensureProcessWormHostBootedEffect(env));
}

/** AuthEventSink for createAuth({ authEventSink }) — no-ops until trail is booted. */
export async function getProcessWormAuthEventSink() {
  const audit = await loadAudit();
  return audit.createAuthEventWormSink();
}

export function disposeProcessWormHostEffect(): Effect.Effect<void> {
  return Effect.gen(function* () {
    clearInterval(retryTimer);
    memoryUnsub?.();
    memoryUnsub = undefined;
    booted = false;
    if (!auditMod) return;
    yield* auditMod.stopProcessWormEffect();
  });
}

/** Promise façade for process shutdown. */
export async function disposeProcessWormHost(): Promise<void> {
  return Effect.runPromise(disposeProcessWormHostEffect());
}
