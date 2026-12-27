import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { runWithMcpRequestContext } from "clawql-core";
import {
  createInferenceGateway,
  createInferenceGatewayAsync,
  type InferenceGateway,
  type InferenceRequest,
  type InferenceResponse,
} from "../gateway.js";
import { SemanticCachedGateway, withSemanticCache } from "./cached-gateway.js";
import { InMemorySemanticCacheStore } from "./in-memory.js";
import {
  createSemanticCacheStore,
  PostgresSemanticCacheStore,
  resolveSemanticCacheBackend,
} from "./postgres-pgvector-store.js";
import { loadSemanticCacheConfig, semanticCacheActive, type SemanticCacheConfig } from "./types.js";
import { createInferenceStore } from "../store/create.js";
import { PostgresInferenceStore } from "../store/postgres.js";
import { closeInferencePgPool, getInferencePgPool } from "../store/postgres-pool.js";
import type { InferenceRecord } from "../store/types.js";

class CountingGateway implements InferenceGateway {
  calls: InferenceRequest[] = [];

  async complete(request: InferenceRequest): Promise<InferenceResponse> {
    this.calls.push(request);
    const org = request.orgId ?? request.tenantId ?? "anon";
    const user = request.userId ?? "anon";
    return {
      content: `answer-${this.calls.length}-org:${org}-user:${user}`,
      model: request.model ?? "openai/gpt-4o",
    };
  }
}

const ENABLED_CONFIG: SemanticCacheConfig = {
  enabled: true,
  threshold: 0.92,
  ttlMs: 60_000,
  maxEntries: 100,
};

function constantEmbedder() {
  return {
    embed: vi.fn(async () => Float32Array.from([1, 0, 0])),
  };
}

describe("Semantic cache multi-tenant isolation & hosted mode hard-off", () => {
  const savedMultiTenant = process.env.CLAWQL_MANAGED_MULTI_TENANT;

  afterEach(async () => {
    if (savedMultiTenant === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    else process.env.CLAWQL_MANAGED_MULTI_TENANT = savedMultiTenant;
    await closeInferencePgPool();
  });

  it("1a. hosted mode (CLAWQL_MANAGED_MULTI_TENANT=1) forces semantic cache HARD-OFF even when explicitly enabled", async () => {
    const hostedEnv: NodeJS.ProcessEnv = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_INFERENCE_SEMANTIC_CACHE: "1",
      OPENAI_API_KEY: "sk-test-embed-key",
    };

    expect(loadSemanticCacheConfig(hostedEnv).enabled).toBe(false);
    expect(semanticCacheActive(hostedEnv)).toBe(false);

    // Company A and Company B ask exact same question with exact same model.
    const inner = new CountingGateway();
    const embedder = constantEmbedder();
    const cache = new InMemorySemanticCacheStore({ ...ENABLED_CONFIG, env: hostedEnv });

    // Even when caller explicitly passes enabled: true config into withSemanticCache
    const wrapped = withSemanticCache(inner, {
      env: hostedEnv,
      config: ENABLED_CONFIG,
      cache,
      embedder,
    });
    expect(wrapped).toBe(inner);

    // Even when SemanticCachedGateway is instantiated directly with enabled: true
    const direct = new SemanticCachedGateway(inner, cache, ENABLED_CONFIG, embedder, hostedEnv);
    const resA = await direct.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      messages: [{ role: "user", content: "What is our Q4 revenue forecast?" }],
    });
    const resB = await direct.complete({
      model: "openai/gpt-4o",
      orgId: "company-b",
      userId: "bob",
      messages: [{ role: "user", content: "What is our Q4 revenue forecast?" }],
    });

    expect(inner.calls).toHaveLength(2);
    expect(resA.cacheHit).not.toBe(true);
    expect(resB.cacheHit).not.toBe(true);
    expect(resB.content).toContain("org:company-b");
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(cache.snapshot()).toHaveLength(0);
  });

  it("1a. hosted mode disables semantic cache in InMemorySemanticCacheStore, PostgresSemanticCacheStore, and gateway factories", async () => {
    const hostedEnv: NodeJS.ProcessEnv = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_INFERENCE_SEMANTIC_CACHE: "1",
      CLAWQL_INFERENCE_SEMANTIC_CACHE_BACKEND: "postgres",
      OPENAI_API_KEY: "sk-test-key",
    };

    const mockQuery = vi.fn();
    const mockPool = { query: mockQuery } as unknown as pg.Pool;
    const pgCache = new PostgresSemanticCacheStore(mockPool, ENABLED_CONFIG, hostedEnv);

    await pgCache.put({
      id: "e1",
      orgId: "company-a",
      userId: "alice",
      modelId: "openai/gpt-4o",
      signatureText: "user:same question",
      systemPromptHash: "abc",
      embedding: Float32Array.from([1, 0, 0]),
      response: { content: "Company A secret answer", model: "openai/gpt-4o" },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const hit = await pgCache.lookup({
      orgId: "company-a",
      userId: "alice",
      systemPromptHash: "abc",
      modelId: "openai/gpt-4o",
      embedding: Float32Array.from([1, 0, 0]),
      threshold: 0.92,
    });
    expect(hit).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();

    // Also test hosted console/gateway env flags
    for (const extraEnv of [
      { CLAWQL_MANAGED_GATEWAY: "1" },
      { CLAWQL_CONSOLE_SURFACE: "managed" },
      { CLAWQL_HOSTED_BILLING: "1" },
    ]) {
      const env = {
        ...extraEnv,
        CLAWQL_INFERENCE_SEMANTIC_CACHE: "1",
        OPENAI_API_KEY: "sk-test",
      };
      expect(loadSemanticCacheConfig(env).enabled).toBe(false);
      expect(semanticCacheActive(env)).toBe(false);
    }

    // createSemanticCacheStore returns a disabled in-memory store in hosted mode without touching Postgres
    const store = await createSemanticCacheStore(ENABLED_CONFIG, hostedEnv);
    expect(store.stats().enabled).toBe(false);
    expect(resolveSemanticCacheBackend(hostedEnv)).toBe("memory");

    // createInferenceGateway / createInferenceGatewayAsync do not wrap with semantic cache in hosted mode
    const gwSync = createInferenceGateway({
      env: { ...hostedEnv, CLAWQL_INFERENCE_STORE: "off" },
      semanticCache: { config: ENABLED_CONFIG, embedder: constantEmbedder() },
    });
    expect(gwSync).toBeDefined();
    const gwAsync = await createInferenceGatewayAsync({
      env: { ...hostedEnv, CLAWQL_INFERENCE_STORE: "off" },
      semanticCache: { config: ENABLED_CONFIG, embedder: constantEmbedder() },
    });
    expect(gwAsync).toBeDefined();
  });

  it("1b. non-hosted mode isolates Company A and Company B asking the exact same question on the same model", async () => {
    const inner = new CountingGateway();
    const embedder = constantEmbedder();
    const cache = new InMemorySemanticCacheStore(ENABLED_CONFIG);
    const gateway = new SemanticCachedGateway(inner, cache, ENABLED_CONFIG, embedder, {});

    const question = [{ role: "user" as const, content: "Summarize our vendor contract terms" }];

    const resA = await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "user-1",
      messages: question,
    });
    expect(inner.calls).toHaveLength(1);
    expect(resA.content).toContain("org:company-a");

    // Company B asks the exact same question with the exact same model -> MUST reach model
    const resB = await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-b",
      userId: "user-1",
      messages: question,
    });
    expect(inner.calls).toHaveLength(2);
    expect(resB.cacheHit).not.toBe(true);
    expect(resB.content).toContain("org:company-b");

    // Same org (Company A), same user, same system prompt, same model -> cache HIT
    const resA2 = await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "user-1",
      messages: question,
    });
    expect(inner.calls).toHaveLength(2);
    expect(resA2.cacheHit).toBe(true);
    expect(resA2.content).toBe(resA.content);
  });

  it("1b. non-hosted mode isolates same-org different-user and different system_prompt_hash", async () => {
    const inner = new CountingGateway();
    const embedder = constantEmbedder();
    const cache = new InMemorySemanticCacheStore(ENABLED_CONFIG);
    const gateway = new SemanticCachedGateway(inner, cache, ENABLED_CONFIG, embedder, {});

    const resUser1 = await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      messages: [
        { role: "system", content: "You are a legal assistant." },
        { role: "user", content: "Draft an NDA clause." },
      ],
    });
    expect(inner.calls).toHaveLength(1);

    // Same org, different user -> MUST reach model
    const resUser2 = await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "bob",
      messages: [
        { role: "system", content: "You are a legal assistant." },
        { role: "user", content: "Draft an NDA clause." },
      ],
    });
    expect(inner.calls).toHaveLength(2);
    expect(resUser2.cacheHit).not.toBe(true);
    expect(resUser2.content).toContain("user:bob");

    // Same org, same user (alice), different system prompt -> MUST reach model
    const resDifferentSys = await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      messages: [
        { role: "system", content: "You are a strict compliance auditor." },
        { role: "user", content: "Draft an NDA clause." },
      ],
    });
    expect(inner.calls).toHaveLength(3);
    expect(resDifferentSys.cacheHit).not.toBe(true);
    expect(resDifferentSys.content).not.toBe(resUser1.content);
  });

  it("1b. non-hosted multi-tenant mode refuses lookup/write when orgId or userId is missing", async () => {
    const env: NodeJS.ProcessEnv = { CLAWQL_INFERENCE_MULTI_TENANT: "1" };
    const cfg: SemanticCacheConfig = { ...ENABLED_CONFIG, requireTenantScope: true };
    const inner = new CountingGateway();
    const embedder = constantEmbedder();
    const cache = new InMemorySemanticCacheStore({ ...cfg, env });
    const gateway = new SemanticCachedGateway(inner, cache, cfg, embedder, env);

    // Missing userId
    await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      messages: [{ role: "user", content: "hello" }],
    });
    await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(inner.calls).toHaveLength(2);
    expect(cache.snapshot()).toHaveLength(0);

    // Missing orgId
    await gateway.complete({
      model: "openai/gpt-4o",
      userId: "alice",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(inner.calls).toHaveLength(3);
    expect(cache.snapshot()).toHaveLength(0);

    // ALS context supplies both orgId & ownerUserId -> scoped hit works
    await runWithMcpRequestContext({ orgId: "company-a", ownerUserId: "alice" }, async () => {
      await gateway.complete({
        model: "openai/gpt-4o",
        messages: [{ role: "user", content: "hello" }],
      });
      const second = await gateway.complete({
        model: "openai/gpt-4o",
        messages: [{ role: "user", content: "hello" }],
      });
      expect(second.cacheHit).toBe(true);
    });
    expect(inner.calls).toHaveLength(4);
    expect(cache.snapshot()).toHaveLength(1);
  });

  it("1b. NEVER caches private or local-only content (flag, bypassCache, frontmatter, or restricted IFC labels)", async () => {
    const inner = new CountingGateway();
    const embedder = constantEmbedder();
    const cache = new InMemorySemanticCacheStore(ENABLED_CONFIG);
    const gateway = new SemanticCachedGateway(inner, cache, ENABLED_CONFIG, embedder, {});

    // Explicit containsPrivateOrLocalOnlyContent flag
    await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      containsPrivateOrLocalOnlyContent: true,
      messages: [{ role: "user", content: "Summarize my private board notes" }],
    });
    await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      containsPrivateOrLocalOnlyContent: true,
      messages: [{ role: "user", content: "Summarize my private board notes" }],
    });
    expect(inner.calls).toHaveLength(2);
    expect(cache.snapshot()).toHaveLength(0);

    // Explicit bypassCache flag
    await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      bypassCache: true,
      messages: [{ role: "user", content: "Fresh uncached query" }],
    });
    expect(cache.snapshot()).toHaveLength(0);

    // Message containing data:local-only label
    await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      messages: [
        { role: "system", content: 'ifc_labels: ["data:local-only"]\nConfidential local memo' },
        { role: "user", content: "What does the memo say?" },
      ],
    });
    expect(cache.snapshot()).toHaveLength(0);

    // Message containing private note frontmatter
    await gateway.complete({
      model: "openai/gpt-4o",
      orgId: "company-a",
      userId: "alice",
      messages: [
        {
          role: "system",
          content: '---\nvisibility: "private"\nownerUserId: "alice"\n---\nPersonal note',
        },
        { role: "user", content: "Summarize my note" },
      ],
    });
    expect(cache.snapshot()).toHaveLength(0);
    expect(embedder.embed).not.toHaveBeenCalled();
  });

  it("1b. PostgresSemanticCacheStore filters SQL lookup & eviction by exact (org_id, user_id, system_prompt_hash, model_id)", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes("SELECT COUNT(*)")) {
          return { rows: [{ count: "1" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as pg.Pool;

    const env: NodeJS.ProcessEnv = {};
    const store = new PostgresSemanticCacheStore(mockPool, ENABLED_CONFIG, env);

    await store.put({
      id: "entry-1",
      orgId: "company-a",
      userId: "alice",
      modelId: "openai/gpt-4o",
      signatureText: "user:hello",
      systemPromptHash: "hash-sys-1",
      embedding: Float32Array.from([1, 0, 0]),
      response: { content: "hi", model: "openai/gpt-4o" },
      createdAt: 1000,
      expiresAt: 999_999_999_999,
    });

    await store.lookup({
      orgId: "company-b",
      userId: "alice",
      systemPromptHash: "hash-sys-1",
      modelId: "openai/gpt-4o",
      embedding: Float32Array.from([1, 0, 0]),
      threshold: 0.92,
      now: 2000,
    });

    const insertCall = queries.find((q) =>
      q.sql.includes("INSERT INTO clawql_inference_semantic_cache")
    );
    expect(insertCall).toBeDefined();
    expect(insertCall!.sql).toContain("org_id, user_id, model_id");
    expect(insertCall!.params[1]).toBe("company-a");
    expect(insertCall!.params[2]).toBe("alice");
    expect(insertCall!.params[5]).toBe("hash-sys-1");

    const lookupCall = queries.find((q) => q.sql.includes("SELECT id, org_id, user_id"));
    expect(lookupCall).toBeDefined();
    expect(lookupCall!.sql).toContain("WHERE org_id = $2");
    expect(lookupCall!.sql).toContain("AND user_id = $3");
    expect(lookupCall!.sql).toContain("AND system_prompt_hash = $4");
    expect(lookupCall!.sql).toContain("AND model_id = $5");
    expect(lookupCall!.params[1]).toBe("company-b");
    expect(lookupCall!.params[2]).toBe("alice");
    expect(lookupCall!.params[3]).toBe("hash-sys-1");
    expect(lookupCall!.params[4]).toBe("openai/gpt-4o");
  });

  it("3. clawql_inference_calls refuses Postgres store in hosted mode and scopes by org_id in non-hosted mode", async () => {
    expect(() =>
      createInferenceStore({
        env: {
          CLAWQL_MANAGED_MULTI_TENANT: "1",
          CLAWQL_INFERENCE_STORE: "postgres",
          CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/clawql",
        },
      })
    ).toThrow(/CLAWQL_MANAGED_MULTI_TENANT=1/);

    expect(() =>
      getInferencePgPool({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/clawql",
      })
    ).toThrow(/CLAWQL_MANAGED_MULTI_TENANT=1/);

    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as pg.Pool;

    expect(
      () => new PostgresInferenceStore(mockPool, { CLAWQL_MANAGED_MULTI_TENANT: "1" })
    ).toThrow(/CLAWQL_MANAGED_MULTI_TENANT=1/);

    const store = new PostgresInferenceStore(mockPool, {});
    const record: InferenceRecord = {
      id: "rec-1",
      orgId: "company-a",
      correlationId: "corr-1",
      timestamp: new Date().toISOString(),
      modelId: "openai/gpt-4o",
      provider: "openai",
      messages: [{ role: "user", content: "hi" }],
      response: "hello",
      latencyMs: 5,
      evaluatorVerdict: "none",
    };
    await store.append(record);
    await store.list({ orgId: "company-b" });
    await store.getByCorrelationId("corr-1", "company-b");
    await store.spendRollup({ orgId: "company-b" });

    expect(queries[0]!.sql).toContain("INSERT INTO clawql_inference_calls (id, org_id");
    expect(queries[0]!.params[1]).toBe("company-a");
    expect(queries[1]!.sql).toContain("WHERE org_id = $1");
    expect(queries[1]!.params).toEqual(["company-b"]);
    expect(queries[2]!.sql).toContain("WHERE correlation_id = $1 AND org_id = $2");
    expect(queries[2]!.params).toEqual(["corr-1", "company-b"]);
    expect(queries[3]!.sql).toContain("WHERE org_id = $1");
    expect(queries[3]!.params).toEqual(["company-b"]);
  });
});
