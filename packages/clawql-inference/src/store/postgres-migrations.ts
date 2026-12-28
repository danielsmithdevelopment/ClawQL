import type { PoolClient } from "pg";
import { Effect } from "effect";
import { inferenceEmbeddingDimension } from "../cache/vector.js";

/** Forward-only — see docs/deployment/postgres-migration-rollback.md */
export const INFERENCE_PG_SCHEMA_VERSION = 3;

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function currentSchemaVersionEffect(client: PoolClient): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: async () => {
      const result = await client.query<{ version: number | null }>(
        `SELECT MAX(version) AS version FROM clawql_inference_schema_migrations`
      );
      return result.rows[0]?.version ?? 0;
    },
    catch: asError,
  });
}

export function runInferencePostgresMigrationsEffect(
  client: PoolClient
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () =>
        client.query(`
    CREATE TABLE IF NOT EXISTS clawql_inference_schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `),
      catch: asError,
    });

    let version = yield* currentSchemaVersionEffect(client);

    if (version < 1) {
      yield* Effect.tryPromise({
        try: async () => {
          await client.query(`
      CREATE TABLE IF NOT EXISTS clawql_inference_calls (
        id text PRIMARY KEY,
        org_id text NOT NULL DEFAULT '',
        correlation_id text,
        record jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
          await client.query(`
      CREATE INDEX IF NOT EXISTS clawql_inference_calls_correlation_idx
      ON clawql_inference_calls (correlation_id)
    `);
          await client.query(`
      CREATE INDEX IF NOT EXISTS clawql_inference_calls_created_idx
      ON clawql_inference_calls (created_at DESC)
    `);
          await client.query(`
      CREATE INDEX IF NOT EXISTS clawql_inference_calls_model_idx
      ON clawql_inference_calls ((record->>'modelId'))
    `);
          await client.query(
            `INSERT INTO clawql_inference_schema_migrations (version, name) VALUES (1, 'inference_calls_v1')
       ON CONFLICT (version) DO NOTHING`
          );
        },
        catch: asError,
      });
      version = 1;
    }

    if (version < 2) {
      yield* Effect.tryPromise({
        try: async () => {
          await client.query("CREATE EXTENSION IF NOT EXISTS vector");
          const dim = inferenceEmbeddingDimension();
          await client.query(`
      CREATE TABLE IF NOT EXISTS clawql_inference_semantic_cache (
        id text PRIMARY KEY,
        org_id text NOT NULL DEFAULT '',
        user_id text NOT NULL DEFAULT '',
        model_id text NOT NULL,
        signature_text text NOT NULL,
        system_prompt_hash text NOT NULL DEFAULT '',
        embedding vector(${dim}) NOT NULL,
        embedding_dim integer NOT NULL,
        response jsonb NOT NULL,
        resource_tags text[] NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL
      )
    `);
          await client.query(`
      CREATE INDEX IF NOT EXISTS clawql_inference_semantic_cache_model_exp_idx
      ON clawql_inference_semantic_cache (model_id, expires_at DESC)
    `);
          await client.query(`
      CREATE INDEX IF NOT EXISTS clawql_inference_semantic_cache_embedding_idx
      ON clawql_inference_semantic_cache
      USING hnsw (embedding vector_cosine_ops)
    `);
          await client.query(
            `INSERT INTO clawql_inference_schema_migrations (version, name) VALUES (2, 'semantic_cache_pgvector_v1')
       ON CONFLICT (version) DO NOTHING`
          );
        },
        catch: asError,
      });
      version = 2;
    }

    if (version < 3) {
      yield* Effect.tryPromise({
        try: async () => {
          await client.query(`
      ALTER TABLE clawql_inference_semantic_cache
      ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT ''
    `);
          await client.query(`
      ALTER TABLE clawql_inference_semantic_cache
      ADD COLUMN IF NOT EXISTS user_id text NOT NULL DEFAULT ''
    `);
          await client.query(`
      UPDATE clawql_inference_semantic_cache
      SET system_prompt_hash = ''
      WHERE system_prompt_hash IS NULL
    `);
          await client.query(`
      ALTER TABLE clawql_inference_semantic_cache
      ALTER COLUMN system_prompt_hash SET DEFAULT ''
    `);
          await client.query(`
      ALTER TABLE clawql_inference_semantic_cache
      ALTER COLUMN system_prompt_hash SET NOT NULL
    `);
          await client.query(`
      CREATE INDEX IF NOT EXISTS clawql_inference_semantic_cache_scope_exp_idx
      ON clawql_inference_semantic_cache (org_id, user_id, system_prompt_hash, model_id, expires_at DESC)
    `);
          await client.query(`
      ALTER TABLE clawql_inference_calls
      ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT ''
    `);
          await client.query(`
      CREATE INDEX IF NOT EXISTS clawql_inference_calls_org_created_idx
      ON clawql_inference_calls (org_id, created_at DESC)
    `);
          await client.query(
            `INSERT INTO clawql_inference_schema_migrations (version, name) VALUES (3, 'multi_tenant_scoping_v1')
       ON CONFLICT (version) DO NOTHING`
          );
        },
        catch: asError,
      });
    }
  });
}

/** Promise façade. */
export async function runInferencePostgresMigrations(client: PoolClient): Promise<void> {
  return Effect.runPromise(runInferencePostgresMigrationsEffect(client));
}
