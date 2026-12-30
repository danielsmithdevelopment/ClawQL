/**
 * Start the process WORM trail for a server: the gateway and the console use the same rules.
 *
 * `clawql-audit` is loaded only here, so a server without WORM never evaluates cbor, qrcode,
 * raptorq or S3.
 */

import { isWormEnabled } from "clawql-audit/enabled";
import {
  createConsoleAuditEncryptedEntriesChecker,
  getMcpRequestContext,
  readableErrorText,
} from "clawql-core";
import { Effect } from "effect";
import { loadClawqlAuditEffect } from "./clawql-audit-lazy.js";

const isRegulated = (env: NodeJS.ProcessEnv): boolean =>
  env.CLAWQL_TIER?.trim().toLowerCase() === "regulated";

const refuse = (reason: string): Effect.Effect<never, Error> => Effect.fail(new Error(reason));

/**
 * Fails when the trail cannot start. The caller must then stop the server.
 * Returns false when WORM is switched off.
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
    const trail = yield* audit
      .bootProcessWormFromEnvEffect(env, {
        orgCrypto: {
          env,
          hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(env),
        },
      })
      .pipe(Effect.mapError((error) => new Error(readableErrorText(error))));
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
    audit.setProcessWormCompany(() => {
      const context = getMcpRequestContext();
      return context?.orgId?.trim() || context?.tenantId;
    });
    if (status) {
      process.stderr.write(
        `[clawql] process WORM ready local=${status.local} remote=${status.remote}\n`
      );
    }
    return true;
  });
