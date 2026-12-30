/**
 * Start the process WORM trail for a server: the gateway and the console use the same rules.
 *
 * `clawql-audit` is loaded only here, so a server without WORM never evaluates cbor, qrcode,
 * raptorq or S3.
 */

import { isWormEnabled, isWormRequired } from "clawql-audit/enabled";
import {
  createConsoleAuditEncryptedEntriesChecker,
  getMcpRequestContext,
  readableErrorText,
} from "clawql-core";
import { Effect, Result } from "effect";
import { loadClawqlAuditEffect, type ClawqlAuditModule } from "./clawql-audit-lazy.js";

const isRegulated = (env: NodeJS.ProcessEnv): boolean =>
  env.CLAWQL_TIER?.trim().toLowerCase() === "regulated";

const refuse = (reason: string): Effect.Effect<never, Error> => Effect.fail(new Error(reason));

const RETRY_MS = 30_000;

/** Stops when the trail runs, or when the server has stopped it. */
function keepTrying(audit: ClawqlAuditModule, start: Effect.Effect<unknown, unknown>): void {
  const timer = setInterval(() => {
    const attempt = Effect.gen(function* () {
      yield* start.pipe(Effect.ignore);
      const now = yield* audit.processWormBootState();
      if (now === "failed") return;
      clearInterval(timer);
      if (now === "ready") process.stderr.write("[clawql] process WORM is running now\n");
    });
    void Effect.runPromise(attempt);
  }, RETRY_MS);
  timer.unref();
}

/**
 * Fails when the trail cannot start. The caller must then stop the server.
 * Returns false when WORM is switched off.
 *
 * A database that is down does not stop the server unless entries are required: the start is
 * tried again in the background, and entries are counted as not saved until it works.
 */
export const bootHostWormEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    if (!isWormEnabled(env)) {
      process.stderr.write(
        "[clawql] WARNING: process WORM disabled (CLAWQL_WORM_ENABLED=0). " +
          "Hash-chained audit trail is off for this process.\n"
      );
      if (isRegulated(env)) {
        return yield* refuse(
          "CLAWQL_TIER=regulated refuses to start with WORM disabled. " +
            "Unset CLAWQL_WORM_ENABLED=0 or leave the regulated profile."
        );
      }
      // Audit 3.03: if a durable local store already exists, append WORM_DISABLED once.
      const audit = yield* loadClawqlAuditEffect();
      yield* audit
        .recordProcessWormDisabledEffect(env, "CLAWQL_WORM_ENABLED=0")
        .pipe(Effect.catch(() => Effect.void));
      return false;
    }
    const audit = yield* loadClawqlAuditEffect();
    const options = {
      orgCrypto: {
        env,
        hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(env),
      },
    };
    const start = yield* audit.bootProcessWormFromEnvEffect(env, options).pipe(Effect.result);
    audit.setProcessWormCompany(() => {
      const context = getMcpRequestContext();
      return context?.orgId?.trim() || context?.tenantId;
    });
    if (Result.isFailure(start)) {
      const code = audit.databaseUnreachableCode(start.failure);
      if (!code || isRegulated(env) || isWormRequired(env)) {
        return yield* refuse(readableErrorText(start.failure));
      }
      process.stderr.write(
        `[clawql] the WORM database is not reachable (${code}), trying again every ` +
          `${RETRY_MS / 1000} s. Until then WORM entries are not saved.\n`
      );
      keepTrying(audit, audit.retryProcessWormBootEffect(env, options));
      return true;
    }
    const trail = start.success;
    if (!trail) {
      return isRegulated(env)
        ? yield* refuse(
            "CLAWQL_TIER=regulated requires a durable process WORM trail. " +
              "Check CLAWQL_WORM_* backends (sqlite/postgres local; s3 remote)."
          )
        : false;
    }
    const status = audit.getProcessWormBackendStatus();
    if (isRegulated(env) && status && (!status.localDurable || status.remote === "memory")) {
      yield* audit.stopProcessWormEffect().pipe(Effect.catch(() => Effect.void));
      return yield* refuse(
        "CLAWQL_TIER=regulated refuses non-durable WORM backends " +
          `(local=${status.local}, remote=${status.remote}).`
      );
    }
    if (status) {
      process.stderr.write(
        `[clawql] process WORM ready local=${status.local} remote=${status.remote}\n`
      );
    }
    return true;
  });
