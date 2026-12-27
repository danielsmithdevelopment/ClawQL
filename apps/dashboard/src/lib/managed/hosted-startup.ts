/**
 * Hosted console boot checks. Fail closed before serving traffic.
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
