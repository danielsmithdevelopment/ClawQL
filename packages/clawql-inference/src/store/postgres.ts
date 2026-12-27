import type pg from "pg";
import { assertInferencePostgresAllowed } from "../policy/hosted-mode.js";
import type { InferenceListQuery, InferenceRecord, InferenceStore, SpendRow } from "./types.js";
import { InMemoryInferenceStore } from "./in-memory.js";
import { ensureInferenceSchema } from "./postgres-pool.js";

function hydrateRecord(raw: unknown): InferenceRecord {
  return raw as InferenceRecord;
}

export class PostgresInferenceStore implements InferenceStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    assertInferencePostgresAllowed(this.env, "CLAWQL_INFERENCE_STORE=postgres");
  }

  async append(record: InferenceRecord): Promise<void> {
    assertInferencePostgresAllowed(this.env, "CLAWQL_INFERENCE_STORE=postgres");
    await ensureInferenceSchema(this.env);
    const orgId = (record.orgId ?? record.team ?? "").trim();
    const stored: InferenceRecord = orgId ? { ...record, orgId } : record;
    await this.pool.query(
      `INSERT INTO clawql_inference_calls (id, org_id, correlation_id, record, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [stored.id, orgId, stored.correlationId ?? null, JSON.stringify(stored), stored.timestamp]
    );
  }

  private async loadAll(orgId?: string): Promise<InferenceRecord[]> {
    assertInferencePostgresAllowed(this.env, "CLAWQL_INFERENCE_STORE=postgres");
    await ensureInferenceSchema(this.env);
    if (orgId !== undefined) {
      const res = await this.pool.query<{ record: unknown }>(
        `SELECT record FROM clawql_inference_calls
         WHERE org_id = $1
         ORDER BY created_at ASC`,
        [orgId.trim()]
      );
      return res.rows.map((row) => hydrateRecord(row.record));
    }
    const res = await this.pool.query<{ record: unknown }>(
      `SELECT record FROM clawql_inference_calls ORDER BY created_at ASC`
    );
    return res.rows.map((row) => hydrateRecord(row.record));
  }

  async list(query: InferenceListQuery = {}): Promise<InferenceRecord[]> {
    const memory = new InMemoryInferenceStore();
    for (const record of await this.loadAll(query.orgId)) {
      await memory.append(record);
    }
    return memory.list(query);
  }

  async getByCorrelationId(correlationId: string, orgId?: string): Promise<InferenceRecord[]> {
    assertInferencePostgresAllowed(this.env, "CLAWQL_INFERENCE_STORE=postgres");
    await ensureInferenceSchema(this.env);
    if (orgId !== undefined) {
      const res = await this.pool.query<{ record: unknown }>(
        `SELECT record FROM clawql_inference_calls
         WHERE correlation_id = $1 AND org_id = $2
         ORDER BY created_at ASC`,
        [correlationId, orgId.trim()]
      );
      return res.rows.map((row) => hydrateRecord(row.record));
    }
    const res = await this.pool.query<{ record: unknown }>(
      `SELECT record FROM clawql_inference_calls
       WHERE correlation_id = $1
       ORDER BY created_at ASC`,
      [correlationId]
    );
    return res.rows.map((row) => hydrateRecord(row.record));
  }

  async spendRollup(
    options: {
      since?: Date;
      groupBy?: import("./types.js").SpendGroupBy;
      orgId?: string;
    } = {}
  ): Promise<SpendRow[]> {
    const memory = new InMemoryInferenceStore();
    for (const record of await this.loadAll(options.orgId)) {
      await memory.append(record);
    }
    return memory.spendRollup(options);
  }
}
