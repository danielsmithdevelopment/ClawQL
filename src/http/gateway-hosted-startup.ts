/**
 * Hosted multi-tenant gateway boot checks. Fail closed before serving traffic.
 */
import { Data, Effect } from "effect";

export class GatewayHostedStartupError extends Data.TaggedError("GatewayHostedStartupError")<{
  readonly setting: string;
  readonly message: string;
}> {}

function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isHostedMultiTenant(env: NodeJS.ProcessEnv): boolean {
  return envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT);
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

export const assertGatewayHostedStartupEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, GatewayHostedStartupError> =>
  Effect.gen(function* () {
    if (!isHostedMultiTenant(env)) return;

    if (isPostgresBackend(env.CLAWQL_VECTOR_BACKEND)) {
      yield* Effect.fail(
        new GatewayHostedStartupError({
          setting: "CLAWQL_VECTOR_BACKEND",
          message:
            "CLAWQL_VECTOR_BACKEND=postgres is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
            "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
        })
      );
    }

    if (env.CLAWQL_MEMORY_PG_URL?.trim()) {
      yield* Effect.fail(
        new GatewayHostedStartupError({
          setting: "CLAWQL_MEMORY_PG_URL",
          message:
            "CLAWQL_MEMORY_PG_URL is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 " +
            "(clawql_memory_chunk_vector, clawql_cuckoo_chunk_membership, and clawql_vault_merkle lack org_id isolation). Refusing to start.",
        })
      );
    }

    if (env.CLAWQL_VECTOR_DATABASE_URL?.trim()) {
      yield* Effect.fail(
        new GatewayHostedStartupError({
          setting: "CLAWQL_VECTOR_DATABASE_URL",
          message:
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
      yield* Effect.fail(
        new GatewayHostedStartupError({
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
        new GatewayHostedStartupError({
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
        new GatewayHostedStartupError({
          setting: "CLAWQL_PAYMENTS_AUDIT_STORE",
          message:
            "Postgres payments audit store (clawql_payments_audit / clawql_payments_audit_meta) " +
            "is forbidden when CLAWQL_MANAGED_MULTI_TENANT=1 (tables lack org_id isolation). Refusing to start.",
        })
      );
    }
  });

export function assertGatewayHostedStartup(env: NodeJS.ProcessEnv = process.env): void {
  Effect.runSync(
    assertGatewayHostedStartupEffect(env).pipe(
      Effect.catchTag("GatewayHostedStartupError", (e) => Effect.die(new Error(e.message)))
    )
  );
}
