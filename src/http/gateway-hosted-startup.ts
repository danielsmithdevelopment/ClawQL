/**
 * Hosted gateway startup guards (T32 items 5 & 7).
 *
 * Fail closed before accepting traffic when:
 *   - `CLAWQL_MANAGED_MULTI_TENANT=1` and `CLAWQL_ERASURE_TOMBSTONES_PATH` is
 *     missing or resolves inside `CLAWQL_HOME`.
 *   - `CLAWQL_BACKUP_REQUIRE_IMMUTABLE=1` and S3 Object Lock / Cloudflare R2
 *     bucket lock verification fails.
 */

import {
  assertOutOfBandErasureTombstonesPathEffect,
  verifyBackupBucketLockEffect,
} from "clawql-core";
import { Data, Effect } from "effect";

export class GatewayHostedStartupError extends Data.TaggedError("GatewayHostedStartupError")<{
  readonly setting: string;
  readonly reason: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.reason;
  }
}

function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function assertGatewayHostedStartupEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, GatewayHostedStartupError> {
  return Effect.gen(function* () {
    if (envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT)) {
      yield* assertOutOfBandErasureTombstonesPathEffect(env).pipe(
        Effect.mapError(
          (cause) =>
            new GatewayHostedStartupError({
              setting: "CLAWQL_ERASURE_TOMBSTONES_PATH",
              reason: cause.reason,
              cause,
            })
        )
      );
    }

    if (envTruthy(env.CLAWQL_BACKUP_REQUIRE_IMMUTABLE)) {
      yield* verifyBackupBucketLockEffect({ env }).pipe(
        Effect.mapError(
          (cause) =>
            new GatewayHostedStartupError({
              setting: "CLAWQL_BACKUP_REQUIRE_IMMUTABLE",
              reason: cause.reason,
              cause,
            })
        )
      );
    }
  });
}

export async function assertGatewayHostedStartup(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await Effect.runPromise(assertGatewayHostedStartupEffect(env));
}
