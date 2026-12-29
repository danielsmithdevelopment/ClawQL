/**
 * Hosted console boot checks. Fail closed before serving traffic.
 *
 * Keep this module Edge-bundle-safe (no `pg` or Node-only module imports)
 * because `src/instrumentation.ts` is statically traced for both Node and Edge
 * runtimes during `next build`.
 */
import { Data, Effect } from "effect";

import { envTruthy, isHostedMultiTenant } from "@/lib/managed/hosted-mode";

export class HostedConsoleStartupError extends Data.TaggedError("HostedConsoleStartupError")<{
  readonly setting: string;
  readonly message: string;
}> {}

function isPostgresBackend(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "postgres" || v === "postgresql" || v === "pg" || v === "pgvector";
}

function normalizePosixPath(raw: string, baseDir: string): string {
  const replaced = raw.trim().replace(/\\/g, "/");
  const combined = replaced.startsWith("/") ? replaced : `${baseDir.replace(/\/+$/, "")}/${replaced}`;
  const out: string[] = [];
  for (const seg of combined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return `/${out.join("/")}`;
}

function resolveHostedHomePath(env: NodeJS.ProcessEnv, baseDir: string): string {
  const configured = env.CLAWQL_HOME?.trim();
  if (configured) return normalizePosixPath(configured, baseDir);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || "/root";
  return normalizePosixPath(`${home.replace(/\/+$/, "")}/.ClawQL`, "/");
}

function isSameOrInsidePath(candidate: string, parent: string): boolean {
  if (candidate === parent) return true;
  const prefix = parent.endsWith("/") ? parent : `${parent}/`;
  return candidate.startsWith(prefix);
}

const MIN_RATE_LIMIT_HMAC_SECRET_LENGTH = 32;
const PLACEHOLDER_HMAC_SECRET_RE =
  /^(?:changeme|change-me|placeholder|replace-me|replace_me|your-secret|example-secret|todo|fixme)(?:[-_:\s].*)?$/i;

export const assertHostedConsoleStartupEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, HostedConsoleStartupError> =>
  Effect.gen(function* () {
    if (envTruthy(env.CLAWQL_HOSTED_BILLING) && !isHostedMultiTenant(env)) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_HOSTED_BILLING",
          message:
            "CLAWQL_HOSTED_BILLING=1 requires CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
        })
      );
    }
    if (!isHostedMultiTenant(env)) return;
    if (!env.CLAWQL_CONSOLE_ORIGIN?.trim()) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_CONSOLE_ORIGIN",
          message:
            "CLAWQL_CONSOLE_ORIGIN is required when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
        })
      );
    }
    if (!env.CLAWQL_PASSKEY_RP_ID?.trim()) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_PASSKEY_RP_ID",
          message:
            "CLAWQL_PASSKEY_RP_ID is required when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
        })
      );
    }

    const rateLimitHmacSecret = env.CLAWQL_RATE_LIMIT_HMAC_SECRET?.trim() ?? "";
    if (!rateLimitHmacSecret) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_RATE_LIMIT_HMAC_SECRET",
          message:
            "CLAWQL_RATE_LIMIT_HMAC_SECRET (dedicated >=32-character secret) is required when CLAWQL_MANAGED_MULTI_TENANT=1 so auth and failed-login rate-limit keys are HMAC-hashed at startup. Set dashboard.managed.rateLimitHmacSecretExistingSecret in Helm. Refusing to start.",
        })
      );
    } else if (rateLimitHmacSecret.length < MIN_RATE_LIMIT_HMAC_SECRET_LENGTH) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_RATE_LIMIT_HMAC_SECRET",
          message: `CLAWQL_RATE_LIMIT_HMAC_SECRET must be at least ${MIN_RATE_LIMIT_HMAC_SECRET_LENGTH} characters when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.`,
        })
      );
    } else if (PLACEHOLDER_HMAC_SECRET_RE.test(rateLimitHmacSecret)) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_RATE_LIMIT_HMAC_SECRET",
          message:
            "CLAWQL_RATE_LIMIT_HMAC_SECRET must not be a placeholder value when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing to start.",
        })
      );
    }

    const serviceRoleKey = env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY?.trim() ?? "";
    if (!serviceRoleKey) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_SUPABASE_SERVICE_ROLE_KEY",
          message:
            "CLAWQL_SUPABASE_SERVICE_ROLE_KEY is required when CLAWQL_MANAGED_MULTI_TENANT=1. Without it, invited people and buyers are never linked to their company, and role changes never reach the sign-in service. Set dashboard.managed.supabaseServiceRoleKeyExistingSecret in Helm. Refusing to start.",
        })
      );
    }
    // The anon key and NEXT_PUBLIC_* values are public: the browser receives them.
    const publicCopy = Object.entries(env).find(
      ([name, value]) =>
        (name.startsWith("NEXT_PUBLIC_") || name === "CLAWQL_SUPABASE_ANON_KEY") &&
        value?.trim() === serviceRoleKey
    );
    if (publicCopy) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_SUPABASE_SERVICE_ROLE_KEY",
          message: `CLAWQL_SUPABASE_SERVICE_ROLE_KEY has the same value as ${publicCopy[0]}, which is public. Refusing to start.`,
        })
      );
    }

    const rawTombstones = env.CLAWQL_ERASURE_TOMBSTONES_PATH?.trim();
    if (!rawTombstones) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_ERASURE_TOMBSTONES_PATH",
          message:
            "CLAWQL_ERASURE_TOMBSTONES_PATH is required in hosted mode and must live outside CLAWQL_HOME. Refusing to start.",
        })
      );
    } else {
      const cwd = typeof process.cwd === "function" ? process.cwd() : "/";
      const resolvedTombstones = normalizePosixPath(rawTombstones, cwd);
      const resolvedHome = resolveHostedHomePath(env, cwd);
      if (isSameOrInsidePath(resolvedTombstones, resolvedHome)) {
        yield* Effect.fail(
          new HostedConsoleStartupError({
            setting: "CLAWQL_ERASURE_TOMBSTONES_PATH",
            message: `CLAWQL_ERASURE_TOMBSTONES_PATH (${resolvedTombstones}) must not be inside CLAWQL_HOME (${resolvedHome}); restoring CLAWQL_HOME would wipe it. Refusing to start.`,
          })
        );
      }
    }

    if (envTruthy(env.CLAWQL_BACKUPS_ENABLED)) {
      if (!env.CLAWQL_BACKUP_BUCKET?.trim()) {
        yield* Effect.fail(
          new HostedConsoleStartupError({
            setting: "CLAWQL_BACKUP_BUCKET",
            message:
              "CLAWQL_BACKUP_BUCKET is required when CLAWQL_BACKUPS_ENABLED=1 so erasures upload to the backup bucket. Refusing to start.",
          })
        );
      }
      const accessKey =
        env.CLAWQL_BACKUP_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim() || "";
      const secretKey =
        env.CLAWQL_BACKUP_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim() || "";
      if (!accessKey || !secretKey) {
        yield* Effect.fail(
          new HostedConsoleStartupError({
            setting: "CLAWQL_BACKUP_ACCESS_KEY_ID",
            message:
              "Backup bucket credentials (CLAWQL_BACKUP_ACCESS_KEY_ID/CLAWQL_BACKUP_SECRET_ACCESS_KEY or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY) are required when CLAWQL_BACKUPS_ENABLED=1. Refusing to start.",
          })
        );
      }
      if (!env.CLAWQL_ERASURE_TOMBSTONES_KEY?.trim() && !env.CLAWQL_BACKUP_ENCRYPTION_KEY?.trim()) {
        yield* Effect.fail(
          new HostedConsoleStartupError({
            setting: "CLAWQL_BACKUP_ENCRYPTION_KEY",
            message:
              "CLAWQL_ERASURE_TOMBSTONES_KEY or CLAWQL_BACKUP_ENCRYPTION_KEY is required when CLAWQL_BACKUPS_ENABLED=1 to encrypt tombstones uploaded to the backup bucket. Refusing to start.",
          })
        );
      }
    }

    if (isPostgresBackend(env.CLAWQL_VECTOR_BACKEND)) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_VECTOR_BACKEND",
          message:
            "CLAWQL_VECTOR_BACKEND=postgres is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
            "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
        })
      );
    }
    if (env.CLAWQL_MEMORY_PG_URL?.trim()) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_MEMORY_PG_URL",
          message:
            "CLAWQL_MEMORY_PG_URL is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
            "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
        })
      );
    }
    if (env.CLAWQL_VECTOR_DATABASE_URL?.trim()) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_VECTOR_DATABASE_URL",
          message:
            "CLAWQL_VECTOR_DATABASE_URL is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
            "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
        })
      );
    }
    if (
      envTruthy(env.CLAWQL_ENABLE_OUROBOROS_TOOLS) ||
      env.CLAWQL_OUROBOROS_DATABASE_URL?.trim() ||
      env.CLAWQL_OUROBOROS_DB_HOST?.trim()
    ) {
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_ENABLE_OUROBOROS_TOOLS",
          message:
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
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_INFERENCE_STORE",
          message:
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
      yield* Effect.fail(
        new HostedConsoleStartupError({
          setting: "CLAWQL_PAYMENTS_AUDIT_STORE",
          message:
            "Postgres payments audit store (clawql_payments_audit / clawql_payments_audit_meta) " +
            "is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 (tables lack org_id isolation). Refusing to start.",
        })
      );
    }
  });

export function assertHostedConsoleStartup(env: NodeJS.ProcessEnv = process.env): void {
  Effect.runSync(
    assertHostedConsoleStartupEffect(env).pipe(
      Effect.catchTag("HostedConsoleStartupError", (e) => Effect.die(new Error(e.message)))
    )
  );
}
