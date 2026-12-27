/**
 * PostgresInferenceStore integration. Skips unless CLAWQL_INFERENCE_DATABASE_URL is set (local CI / dev).
 * Optional CI: enable repository variable CLAWQL_ENABLE_INFERENCE_POSTGRES_CI=1 (mirrors ouroboros-postgres-optional).
 */

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PostgresInferenceStore } from "./postgres.js";
import { getInferencePgPool } from "./postgres-pool.js";
import type { InferenceRecord } from "./types.js";

const dbUrl = process.env.CLAWQL_INFERENCE_DATABASE_URL?.trim();

describe.skipIf(!dbUrl)("PostgresInferenceStore integration", () => {
  it("appends and lists inference records", async () => {
    const env = { CLAWQL_INFERENCE_DATABASE_URL: dbUrl! };
    const pool = getInferencePgPool(env);
    if (!pool) throw new Error("expected postgres pool");

    const store = new PostgresInferenceStore(pool, env);
    const record: InferenceRecord = {
      id: randomUUID(),
      correlationId: `corr_${randomUUID()}`,
      timestamp: new Date().toISOString(),
      modelId: "openai/gpt-4o",
      provider: "openai",
      tier: "standard",
      team: "eng",
      messages: [{ role: "user", content: "hi" }],
      response: "hello",
      usage: { inputTokens: 1, outputTokens: 2 },
      latencyMs: 12,
      evaluatorVerdict: "none",
    };

    await store.append(record);
    const listed = await store.list({ modelId: record.modelId, limit: 5 });
    expect(listed.some((r) => r.id === record.id)).toBe(true);

    const traced = await store.getByCorrelationId(record.correlationId!);
    expect(traced).toHaveLength(1);
  });

  it("isolates clawql_inference_calls by org_id in live Postgres", async () => {
    const env = { CLAWQL_INFERENCE_DATABASE_URL: dbUrl! };
    const pool = getInferencePgPool(env);
    if (!pool) throw new Error("expected postgres pool");

    const store = new PostgresInferenceStore(pool, env);
    const corr = `corr_iso_${randomUUID()}`;
    const recA: InferenceRecord = {
      id: randomUUID(),
      orgId: "org-alpha",
      correlationId: corr,
      timestamp: new Date().toISOString(),
      modelId: "openai/gpt-4o",
      provider: "openai",
      messages: [{ role: "user", content: "secret alpha" }],
      response: "alpha answer",
      latencyMs: 10,
      evaluatorVerdict: "none",
    };

    await store.append(recA);

    const alphaList = await store.list({ orgId: "org-alpha", correlationId: corr });
    expect(alphaList.some((r) => r.id === recA.id)).toBe(true);

    const betaList = await store.list({ orgId: "org-beta", correlationId: corr });
    expect(betaList).toHaveLength(0);

    const betaTrace = await store.getByCorrelationId(corr, "org-beta");
    expect(betaTrace).toHaveLength(0);
  });
});
