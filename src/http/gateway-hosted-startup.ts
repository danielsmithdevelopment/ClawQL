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

    if (envTruthy(env.CLAWQL_BACKUPS_ENABLED)) {
      if (!env.CLAWQL_BACKUP_BUCKET?.trim()) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_BACKUP_BUCKET",
            reason:
              "CLAWQL_BACKUP_BUCKET is required when CLAWQL_BACKUPS_ENABLED=1 so erasures upload to the backup bucket. Refusing to start.",
          })
        );
      }
      const accessKey =
        env.CLAWQL_BACKUP_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim() || "";
      const secretKey =
        env.CLAWQL_BACKUP_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim() || "";
      if (!accessKey || !secretKey) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_BACKUP_ACCESS_KEY_ID",
            reason:
              "Backup bucket credentials (CLAWQL_BACKUP_ACCESS_KEY_ID/CLAWQL_BACKUP_SECRET_ACCESS_KEY or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY) are required when CLAWQL_BACKUPS_ENABLED=1. Refusing to start.",
          })
        );
      }
      if (!env.CLAWQL_ERASURE_TOMBSTONES_KEY?.trim() && !env.CLAWQL_BACKUP_ENCRYPTION_KEY?.trim()) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_BACKUP_ENCRYPTION_KEY",
            reason:
              "CLAWQL_ERASURE_TOMBSTONES_KEY or CLAWQL_BACKUP_ENCRYPTION_KEY is required when CLAWQL_BACKUPS_ENABLED=1 to encrypt tombstones uploaded to the backup bucket. Refusing to start.",
          })
        );
      }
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
