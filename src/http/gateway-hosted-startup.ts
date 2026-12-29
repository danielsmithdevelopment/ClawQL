/**
 * Hosted gateway startup guards (T32 items 5 & 7 + multi-tenant shared-tables isolation).
 *
 * Fail closed before accepting traffic when:
 *   - `CLAWQL_MANAGED_MULTI_TENANT=1` and `CLAWQL_ERASURE_TOMBSTONES_PATH` is
 *     missing or resolves inside `CLAWQL_HOME`.
 *   - `CLAWQL_MANAGED_MULTI_TENANT=1` and `CLAWQL_RATE_LIMIT_HMAC_SECRET` is
 *     missing, too short, or a placeholder (webhook limiter keys hash client IPs).
 *   - `CLAWQL_MANAGED_MULTI_TENANT=1` and non-tenant-isolated Postgres tables
 *     (`CLAWQL_VECTOR_BACKEND=postgres`, `CLAWQL_MEMORY_PG_URL`,
 *     `CLAWQL_VECTOR_DATABASE_URL`, Ouroboros, Postgres inference store, or
 *     Postgres payments audit store) are configured.
 *   - `CLAWQL_MANAGED_MULTI_TENANT=1` in production with a setting that turns off
 *     tool-call enforcement.
 *   - `CLAWQL_MANAGED_MULTI_TENANT=1` with `VAULT_ADDR` or `VAULT_KUBERNETES_ROLE` set
 *     (customer credentials live in Vault) and Vault is unreachable, sealed, or
 *     refuses the pod's login.
 *   - `CLAWQL_BACKUPS_ENABLED=1` and bucket, credentials, or encryption key are missing.
 *   - `CLAWQL_BACKUP_REQUIRE_IMMUTABLE=1` and S3 Object Lock / Cloudflare R2
 *     bucket lock verification fails.
 */

import {
  assertOutOfBandErasureTombstonesPathEffect,
  resolveRateLimitHmacSecret,
  verifyBackupBucketLockEffect,
} from "clawql-core";
import { Data, Effect } from "effect";

import { assertVaultReady } from "../provider-vault/hashicorp-connection-secrets.js";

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

function isPostgresBackend(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "postgres" || v === "postgresql" || v === "pg" || v === "pgvector";
}

function instanceSpecEnablesOuroboros(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CLAWQL_INSTANCE_SPEC?.trim();
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { ouroboros?: { enabled?: unknown } };
    return parsed?.ouroboros?.enabled === true;
  } catch {
    return false;
  }
}

/** The first setting that switches off tool-call enforcement, if any is set. */
function enforcementBypassSetting(env: NodeJS.ProcessEnv): string | undefined {
  const off = (raw: string | undefined): boolean =>
    ["0", "false", "off", "no"].includes((raw ?? "").trim().toLowerCase());
  if (envTruthy(env.CLAWQL_ALLOW_NO_ENFORCEMENT)) return "CLAWQL_ALLOW_NO_ENFORCEMENT";
  if (off(env.CLAWQL_OPERATION_RISK_ENFORCE)) return "CLAWQL_OPERATION_RISK_ENFORCE";
  if (off(env.CLAWQL_CAPABILITY_LIFECYCLE)) return "CLAWQL_CAPABILITY_LIFECYCLE";
  if (off(env.CLAWQL_ENABLE_SESSION_IFC)) return "CLAWQL_ENABLE_SESSION_IFC";
  return undefined;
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

      yield* Effect.try({
        try: () => resolveRateLimitHmacSecret(env),
        catch: (cause) =>
          new GatewayHostedStartupError({
            setting: "CLAWQL_RATE_LIMIT_HMAC_SECRET",
            reason: `${cause instanceof Error ? cause.message : String(cause)}. Refusing to start.`,
            cause,
          }),
      });

      if (isPostgresBackend(env.CLAWQL_VECTOR_BACKEND)) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_VECTOR_BACKEND",
            reason:
              "CLAWQL_VECTOR_BACKEND=postgres is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
              "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
          })
        );
      }

      if (env.CLAWQL_MEMORY_PG_URL?.trim()) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_MEMORY_PG_URL",
            reason:
              "CLAWQL_MEMORY_PG_URL is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
              "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
          })
        );
      }

      if (env.CLAWQL_VECTOR_DATABASE_URL?.trim()) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_VECTOR_DATABASE_URL",
            reason:
              "CLAWQL_VECTOR_DATABASE_URL is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
              "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
          })
        );
      }

      if (
        envTruthy(env.CLAWQL_ENABLE_OUROBOROS_TOOLS) ||
        instanceSpecEnablesOuroboros(env) ||
        env.CLAWQL_OUROBOROS_DATABASE_URL?.trim() ||
        env.CLAWQL_OUROBOROS_DB_HOST?.trim()
      ) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_ENABLE_OUROBOROS_TOOLS",
            reason:
              "Ouroboros / clawql_ouroboros_events is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
              "(clawql_ouroboros_events lacks org_id isolation). Refusing to start.",
          })
        );
      }

      if (
        isPostgresBackend(env.CLAWQL_INFERENCE_STORE) ||
        env.CLAWQL_INFERENCE_DATABASE_URL?.trim() ||
        env.CLAWQL_INFERENCE_DB_HOST?.trim()
      ) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_INFERENCE_STORE",
            reason:
              "Postgres inference store (clawql_inference_calls / clawql_inference_semantic_cache) " +
              "is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
          })
        );
      }

      if (
        isPostgresBackend(env.CLAWQL_PAYMENTS_AUDIT_STORE) ||
        env.CLAWQL_PAYMENTS_DATABASE_URL?.trim() ||
        env.CLAWQL_PAYMENTS_DB_HOST?.trim()
      ) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: "CLAWQL_PAYMENTS_AUDIT_STORE",
            reason:
              "Postgres payments audit store (clawql_payments_audit / clawql_payments_audit_meta) " +
              "is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 (tables lack org_id isolation). Refusing to start.",
          })
        );
      }

      const bypass = enforcementBypassSetting(env);
      if (env.NODE_ENV === "production" && bypass) {
        return yield* Effect.fail(
          new GatewayHostedStartupError({
            setting: bypass,
            reason: `${bypass} turns off tool-call enforcement and is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 in production. Refusing to start.`,
          })
        );
      }

      if (env.VAULT_ADDR?.trim() || env.VAULT_KUBERNETES_ROLE?.trim()) {
        yield* Effect.tryPromise({
          try: () => assertVaultReady(env),
          catch: (cause) =>
            new GatewayHostedStartupError({
              setting: "VAULT_ADDR",
              reason:
                "Customer credentials are stored in Vault, and Vault is not usable: " +
                `${cause instanceof Error ? cause.message : String(cause)}. ` +
                "Check VAULT_ADDR and VAULT_KUBERNETES_ROLE. Refusing to start.",
              cause,
            }),
        });
      }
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
