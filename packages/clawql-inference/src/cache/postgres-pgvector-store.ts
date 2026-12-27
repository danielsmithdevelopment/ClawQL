import type pg from "pg";
import { Effect } from "effect";
import { isHostedInferenceMode, isMultiTenantSemanticCacheMode } from "../policy/hosted-mode.js";
import { ensureInferenceSchema, getInferencePgPool } from "../store/postgres-pool.js";
import type {
  SemanticCacheConfig,
  SemanticCacheEntry,
  SemanticCacheLookupInput,
  SemanticCacheLookupResult,
  SemanticCacheStats,
  SemanticCacheStore,
} from "./types.js";
import { parseVectorText, toVectorLiteral } from "./vector.js";

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function normalizeScopePart(value: string | undefined): string {
  return (value ?? "").trim();
}

/** Distributed semantic cache backed by Postgres pgvector (Layer 5). */
export class PostgresSemanticCacheStore implements SemanticCacheStore {
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly pool: pg.Pool,
    private readonly config: SemanticCacheConfig,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  private tenantScopeRequired(): boolean {
    return Boolean(this.config.requireTenantScope) || isMultiTenantSemanticCacheMode(this.env);
  }

  private async ready(): Promise<void> {
    await ensureInferenceSchema(this.env);
  }

  async lookup(input: SemanticCacheLookupInput): Promise<SemanticCacheLookupResult | null> {
    if (isHostedInferenceMode(this.env)) {
      this.misses += 1;
      return null;
    }

    const orgId = normalizeScopePart(input.orgId);
    const userId = normalizeScopePart(input.userId);
    const systemPromptHash = normalizeScopePart(input.systemPromptHash);
    if (this.tenantScopeRequired() && (!orgId || !userId)) {
      this.misses += 1;
      return null;
    }

    await this.ready();
    const now = input.now ?? Date.now();
    await this.prune(now);
    if (input.embedding.length === 0) {
      this.misses += 1;
      return null;
    }

    const qLit = toVectorLiteral(input.embedding);
    const result = await this.pool.query<{
      id: string;
      org_id: string;
      user_id: string;
      model_id: string;
      signature_text: string;
      system_prompt_hash: string | null;
      emb: string;
      response: unknown;
      resource_tags: string[] | null;
      created_at: Date;
      expires_at: Date;
      similarity: string;
    }>(
      `SELECT id, org_id, user_id, model_id, signature_text, system_prompt_hash, embedding::text AS emb,
              response, resource_tags, created_at, expires_at,
              (1 - (embedding <=> $1::vector))::float8 AS similarity
       FROM clawql_inference_semantic_cache
       WHERE org_id = $2
         AND user_id = $3
         AND system_prompt_hash = $4
         AND model_id = $5
         AND expires_at > to_timestamp($6 / 1000.0)
       ORDER BY embedding <=> $1::vector
       LIMIT 8`,
      [qLit, orgId, userId, systemPromptHash, input.modelId, now]
    );

    let best: SemanticCacheLookupResult | null = null;
    for (const row of result.rows) {
      const similarity = Number(row.similarity);
      if (!Number.isFinite(similarity) || similarity < input.threshold) continue;
      const entry: SemanticCacheEntry = {
        id: row.id,
        orgId: row.org_id,
        userId: row.user_id,
        modelId: row.model_id,
        signatureText: row.signature_text,
        systemPromptHash: row.system_prompt_hash ?? "",
        embedding: parseVectorText(row.emb),
        response: row.response as SemanticCacheEntry["response"],
        createdAt: row.created_at.getTime(),
        expiresAt: row.expires_at.getTime(),
        resourceTags: row.resource_tags ?? undefined,
      };
      if (!best || similarity > best.similarity) {
        best = { entry, similarity };
      }
    }

    if (best) {
      this.hits += 1;
      return best;
    }
    this.misses += 1;
    return null;
  }

  async put(entry: SemanticCacheEntry): Promise<void> {
    if (isHostedInferenceMode(this.env)) {
      return;
    }

    const orgId = normalizeScopePart(entry.orgId);
    const userId = normalizeScopePart(entry.userId);
    const systemPromptHash = normalizeScopePart(entry.systemPromptHash);
    if (this.tenantScopeRequired() && (!orgId || !userId)) {
      return;
    }

    await this.ready();
    const literal = toVectorLiteral(entry.embedding);
    await this.pool.query(
      `INSERT INTO clawql_inference_semantic_cache (
        id, org_id, user_id, model_id, signature_text, system_prompt_hash, embedding, embedding_dim,
        response, resource_tags, created_at, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, $9::jsonb, $10, to_timestamp($11 / 1000.0), to_timestamp($12 / 1000.0))
      ON CONFLICT (id) DO UPDATE SET
        response = EXCLUDED.response,
        expires_at = EXCLUDED.expires_at,
        resource_tags = EXCLUDED.resource_tags
      WHERE clawql_inference_semantic_cache.org_id = EXCLUDED.org_id
        AND clawql_inference_semantic_cache.user_id = EXCLUDED.user_id`,
      [
        entry.id,
        orgId,
        userId,
        entry.modelId,
        entry.signatureText,
        systemPromptHash,
        literal,
        entry.embedding.length,
        JSON.stringify(entry.response),
        entry.resourceTags ?? [],
        entry.createdAt,
        entry.expiresAt,
      ]
    );

    const overflow = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM clawql_inference_semantic_cache
       WHERE org_id = $1 AND user_id = $2 AND model_id = $3`,
      [orgId, userId, entry.modelId]
    );
    const count = Number.parseInt(overflow.rows[0]?.count ?? "0", 10);
    if (count > this.config.maxEntries) {
      await this.pool.query(
        `DELETE FROM clawql_inference_semantic_cache
         WHERE id IN (
           SELECT id FROM clawql_inference_semantic_cache
           WHERE org_id = $1 AND user_id = $2 AND model_id = $3
           ORDER BY created_at ASC
           LIMIT $4
         )`,
        [orgId, userId, entry.modelId, count - this.config.maxEntries]
      );
    }
  }

  async invalidateByTags(
    tags: string[],
    now: number = Date.now(),
    scope?: { orgId?: string; userId?: string }
  ): Promise<number> {
    if (!tags.length || isHostedInferenceMode(this.env)) return 0;
    await this.ready();
    await this.prune(now);
    const scopeOrg = scope?.orgId?.trim();
    const scopeUser = scope?.userId?.trim();
    if (scopeOrg && scopeUser) {
      const result = await this.pool.query(
        `DELETE FROM clawql_inference_semantic_cache
         WHERE resource_tags && $1::text[] AND org_id = $2 AND user_id = $3`,
        [tags, scopeOrg, scopeUser]
      );
      return result.rowCount ?? 0;
    }
    if (scopeOrg) {
      const result = await this.pool.query(
        `DELETE FROM clawql_inference_semantic_cache
         WHERE resource_tags && $1::text[] AND org_id = $2`,
        [tags, scopeOrg]
      );
      return result.rowCount ?? 0;
    }
    const result = await this.pool.query(
      `DELETE FROM clawql_inference_semantic_cache
       WHERE resource_tags && $1::text[]`,
      [tags]
    );
    return result.rowCount ?? 0;
  }

  stats(): SemanticCacheStats {
    const hosted = isHostedInferenceMode(this.env);
    return {
      entries: 0,
      hits: this.hits,
      misses: this.misses,
      enabled: hosted ? false : this.config.enabled,
      threshold: this.config.threshold,
      ttlMs: this.config.ttlMs,
    };
  }

  async prune(now: number = Date.now()): Promise<number> {
    if (isHostedInferenceMode(this.env)) return 0;
    await this.ready();
    const result = await this.pool.query(
      `DELETE FROM clawql_inference_semantic_cache WHERE expires_at <= to_timestamp($1 / 1000.0)`,
      [now]
    );
    return result.rowCount ?? 0;
  }
}

export type SemanticCacheBackend = "memory" | "postgres";

export function resolveSemanticCacheBackend(
  env: NodeJS.ProcessEnv = process.env
): SemanticCacheBackend {
  if (isHostedInferenceMode(env)) return "memory";
  const raw = env.CLAWQL_INFERENCE_SEMANTIC_CACHE_BACKEND?.trim().toLowerCase();
  if (raw === "memory" || raw === "inmemory" || raw === "in-memory") return "memory";
  if (raw === "postgres" || raw === "pg" || raw === "pgvector") return "postgres";
  if (getInferencePgPool(env)) return "postgres";
  return "memory";
}

export function createSemanticCacheStoreEffect(
  config: SemanticCacheConfig,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<SemanticCacheStore, Error> {
  return Effect.gen(function* () {
    if (isHostedInferenceMode(env)) {
      const { InMemorySemanticCacheStore } = yield* Effect.tryPromise({
        try: () => import("./in-memory.js"),
        catch: asError,
      });
      return new InMemorySemanticCacheStore({
        enabled: false,
        threshold: config.threshold,
        ttlMs: config.ttlMs,
        maxEntries: config.maxEntries,
        requireTenantScope: true,
        env,
      });
    }

    const backend = resolveSemanticCacheBackend(env);
    if (backend === "postgres") {
      const pool = getInferencePgPool(env);
      if (!pool) {
        console.warn(
          "[clawql-inference] CLAWQL_INFERENCE_SEMANTIC_CACHE_BACKEND=postgres but no inference DB configured; using in-memory cache"
        );
      } else {
        return new PostgresSemanticCacheStore(pool, config, env);
      }
    }

    const { InMemorySemanticCacheStore } = yield* Effect.tryPromise({
      try: () => import("./in-memory.js"),
      catch: asError,
    });
    return new InMemorySemanticCacheStore({
      enabled: config.enabled,
      threshold: config.threshold,
      ttlMs: config.ttlMs,
      maxEntries: config.maxEntries,
      requireTenantScope: config.requireTenantScope,
      env,
    });
  });
}

/** Promise façade. */
export async function createSemanticCacheStore(
  config: SemanticCacheConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<SemanticCacheStore> {
  return Effect.runPromise(createSemanticCacheStoreEffect(config, env));
}
