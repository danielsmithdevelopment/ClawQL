/**
 * Shared-store pending executions (Postgres).
 *
 * Consume is one conditional UPDATE using the database clock (`NOW()`):
 * safe across gateway replicas. Managed multi-node must use this backend.
 * Every query is strictly scoped by `org_id`.
 *
 * Env: CLAWQL_PENDING_DATABASE_URL
 */

import { surviveLostPgConnections } from "clawql-core";
import { createRequire } from "node:module";
import { onProcessStop } from "clawql-core";
import { Effect } from "effect";
import {
  claimOutcomeUnknownRedrive,
  type ChangeOnceInput,
  type PendingExecutionRecord,
  type PendingExecutionStatus,
} from "./pending-execution-types.js";
import { answerRepeatedCall, type RepeatedCall } from "./repeated-call.js";
import { resolvePendingOrgId, type PendingOrgScope } from "./pending-org.js";

export type PendingPgPoolClient = {
  query: (
    text: string,
    params?: unknown[]
  ) => Promise<{ rows: unknown[]; rowCount: number | null }>;
  release: () => void;
};

export type PendingPgPool = {
  connect: () => Promise<PendingPgPoolClient>;
  query: (
    text: string,
    params?: unknown[]
  ) => Promise<{ rows: unknown[]; rowCount: number | null }>;
  end: () => Promise<void>;
};

type PgModule = {
  Pool: new (config: { connectionString: string; max?: number }) => PendingPgPool;
};

/** Same predicate shape as SQLite / the TLA+ Consume action, scoped by `org_id`. */
export const POSTGRES_CONSUME_SQL = `
UPDATE pending_executions
SET status = 'outcome_unknown',
    consumed_at = CASE WHEN $4::timestamptz IS NULL THEN NOW() ELSE $4::timestamptz END,
    consumed_by = $1,
    last_error = NULL,
    updated_at = CASE WHEN $4::timestamptz IS NULL THEN NOW() ELSE $4::timestamptz END
WHERE execution_id = $2
  AND status = 'approved'
  AND args_hash = $3
  AND expires_at > CASE WHEN $4::timestamptz IS NULL THEN NOW() ELSE $4::timestamptz END
  AND org_id = $5
RETURNING execution_id, payload_json, consumed_at, consumed_by
`.trim();

/** The row stays locked until commit, so a second attempt waits and then finds it changed. */
export const POSTGRES_CHANGE_ONCE_SQL = `
UPDATE pending_executions
SET status = $1,
    payload_json = payload_json || $2::jsonb,
    last_error = $3,
    updated_at = NOW()
WHERE execution_id = $4
  AND org_id = $5
  AND args_hash = $6
  AND status = $7
  AND ($8::boolean IS NULL OR (expires_at <= NOW()) = $8)
  AND (NOT $9::boolean OR (jsonb_typeof(payload_json->'block') = 'object'
    AND payload_json->'block'->>'liftedAt' IS NULL))
RETURNING payload_json
`.trim();

/** Two processes that start on an empty database would otherwise both create the table. */
const SCHEMA_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('pending_executions', 0));`;

const DDL = `
${SCHEMA_LOCK_SQL}
CREATE TABLE IF NOT EXISTS pending_executions (
  execution_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT '',
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_by TEXT,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pending_exec_status ON pending_executions(status);
CREATE INDEX IF NOT EXISTS idx_pending_exec_org_status ON pending_executions(org_id, status);
`;

const MIGRATE_ORG_ID_DDL = `
${SCHEMA_LOCK_SQL}
ALTER TABLE pending_executions ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_pending_exec_org_status ON pending_executions(org_id, status);
`;

let pool: PendingPgPool | null = null;
let schemaReady = false;
let removeStopTask: (() => void) | undefined;

function loadPg(): PgModule {
  const req = createRequire(import.meta.url);
  try {
    return req("pg") as PgModule;
  } catch (cause) {
    throw new Error(
      "Pending Postgres store requires dependency `pg`. Install with: npm install pg",
      { cause }
    );
  }
}

export function pendingDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.CLAWQL_PENDING_DATABASE_URL?.trim();
  return url || null;
}

function getPool(env: NodeJS.ProcessEnv = process.env): PendingPgPool {
  if (pool) return pool;
  const url = pendingDatabaseUrl(env);
  if (!url) {
    throw new Error(
      "CLAWQL_PENDING_STORE=postgres (or managed multi-node) requires CLAWQL_PENDING_DATABASE_URL"
    );
  }
  const pg = loadPg();
  pool = surviveLostPgConnections(new pg.Pool({ connectionString: url, max: 8 }), "approvals");
  removeStopTask ??= onProcessStop("close", "pending actions database", closePendingPostgresPool);
  return pool;
}

/** Test helper — inject a mock/custom PgPool without opening a network socket. */
export function setPendingPostgresPoolForTests(customPool: PendingPgPool | null): void {
  pool = customPool;
  schemaReady = false;
}

async function closePendingPostgresPool(): Promise<void> {
  removeStopTask?.();
  removeStopTask = undefined;
  if (pool) {
    await pool.end().catch(() => undefined);
    pool = null;
    schemaReady = false;
  }
}

export const resetPendingPostgresPoolForTests = closePendingPostgresPool;

async function probeSchemaState(p: PendingPgPool): Promise<"ready" | "needs_org_id" | "missing"> {
  const tableRes = await p.query(
    `SELECT to_regclass(format('%I.%I', current_schema(), 'pending_executions')) IS NOT NULL AS exists`
  );
  const exists = (tableRes.rows[0] as { exists?: boolean } | undefined)?.exists === true;
  if (!exists) return "missing";
  const colRes = await p.query(
    `SELECT 1 AS ok
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'pending_executions'
       AND column_name = 'org_id'
     LIMIT 1`
  );
  return colRes.rows.length > 0 ? "ready" : "needs_org_id";
}

async function ensureSchema(env: NodeJS.ProcessEnv = process.env): Promise<PendingPgPool> {
  const p = getPool(env);
  if (!schemaReady) {
    const state = await probeSchemaState(p);
    if (state === "missing") {
      await p.query(DDL);
    } else if (state === "needs_org_id") {
      await p.query(MIGRATE_ORG_ID_DDL);
    }
    schemaReady = true;
  }
  return p;
}

function rowToRecord(payload: unknown): PendingExecutionRecord {
  const raw =
    typeof payload === "string"
      ? (JSON.parse(payload) as PendingExecutionRecord)
      : (payload as PendingExecutionRecord);
  return {
    ...raw,
    orgId: raw.orgId ?? null,
    where: raw.where ?? null,
    consumedAt: raw.consumedAt ?? null,
    consumedBy: raw.consumedBy ?? null,
    idempotencyCapable: raw.idempotencyCapable ?? false,
    redriveClaimedAt: raw.redriveClaimedAt ?? null,
    redriveClaimedBy: raw.redriveClaimedBy ?? null,
  };
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return new Date().toISOString();
}

export const readPendingPostgresEffect = (
  executionId: string,
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, env });
      const p = await ensureSchema(env);
      const r = await p.query(
        `SELECT payload_json FROM pending_executions WHERE execution_id = $1 AND org_id = $2`,
        [executionId, orgId]
      );
      if (!r.rows[0]) return null;
      return rowToRecord((r.rows[0] as { payload_json: unknown }).payload_json);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

async function writeRow(
  db: Pick<PendingPgPoolClient, "query">,
  record: PendingExecutionRecord,
  orgId: string
): Promise<void> {
  const stamped: PendingExecutionRecord = orgId ? { ...record, orgId } : record;
  const res = await db.query(
    `
        INSERT INTO pending_executions (
          execution_id, org_id, payload_json, status, args_hash, expires_at,
          consumed_at, consumed_by, last_error, updated_at
        ) VALUES ($1, $2, $3::jsonb, $4, $5, $6::timestamptz, $7::timestamptz, $8, $9, NOW())
        ON CONFLICT (execution_id) DO UPDATE SET
          payload_json = EXCLUDED.payload_json,
          status = EXCLUDED.status,
          args_hash = EXCLUDED.args_hash,
          expires_at = EXCLUDED.expires_at,
          consumed_at = EXCLUDED.consumed_at,
          consumed_by = EXCLUDED.consumed_by,
          last_error = EXCLUDED.last_error,
          updated_at = NOW()
        WHERE pending_executions.org_id = EXCLUDED.org_id
      `,
    [
      stamped.executionId,
      orgId,
      JSON.stringify(stamped),
      stamped.status,
      stamped.argsHash,
      stamped.expiresAt,
      stamped.consumedAt,
      stamped.consumedBy,
      stamped.lastError,
    ]
  );
  if (res.rowCount === 0) {
    throw new Error(
      `Cross-tenant write refused for pending_executions executionId=${stamped.executionId}`
    );
  }
}

export const writePendingPostgresEffect = (
  record: PendingExecutionRecord,
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<string, Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, orgId: scope?.orgId ?? record.orgId, env });
      await writeRow(await ensureSchema(env), record, orgId);
      return `postgres:pending_executions/${record.executionId}`;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const updatePendingPostgresStatusEffect = (
  executionId: string,
  patch: {
    readonly status: PendingExecutionStatus;
    readonly approvedAt?: string | null;
    readonly completedAt?: string | null;
    readonly lastError?: string | null;
    readonly consumedAt?: string | null;
    readonly consumedBy?: string | null;
  },
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<PendingExecutionRecord, Error> =>
  Effect.gen(function* () {
    const existing = yield* readPendingPostgresEffect(executionId, env, scope);
    if (!existing) {
      return yield* Effect.fail(new Error(`Unknown executionId: ${executionId}`));
    }
    const next: PendingExecutionRecord = {
      ...existing,
      status: patch.status,
      approvedAt: patch.approvedAt !== undefined ? patch.approvedAt : existing.approvedAt,
      completedAt: patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
      lastError: patch.lastError !== undefined ? patch.lastError : existing.lastError,
      consumedAt: patch.consumedAt !== undefined ? patch.consumedAt : existing.consumedAt,
      consumedBy: patch.consumedBy !== undefined ? patch.consumedBy : existing.consumedBy,
    };
    yield* writePendingPostgresEffect(next, env, scope);
    return next;
  });

/** Null when the call is not what `from` says any more. */
export const changeOncePostgresEffect = (
  executionId: string,
  input: ChangeOnceInput,
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, env });
      const p = await ensureSchema(env);
      const client = await p.connect();
      try {
        await client.query("BEGIN");
        const updated = await client.query(POSTGRES_CHANGE_ONCE_SQL, [
          input.patch.status,
          JSON.stringify(input.patch),
          input.patch.lastError ?? null,
          executionId,
          orgId,
          input.argsHash,
          input.from.status,
          input.from.expired ?? null,
          input.from.blocking === true,
        ]);
        const row = updated.rows[0] as { payload_json: unknown } | undefined;
        if (!row) {
          await client.query("ROLLBACK");
          return null;
        }
        await input.beforeCommit?.();
        await client.query("COMMIT");
        return rowToRecord(row.payload_json);
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/**
 * Save a new held call, unless an earlier one from the same session answers it. The lock covers
 * the look and the write, so that the same call sent twice at once is held once.
 */
export const holdOncePostgresEffect = (
  record: PendingExecutionRecord,
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<RepeatedCall, Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, orgId: scope?.orgId ?? record.orgId, env });
      const session = record.requester?.scope ?? "";
      const p = await ensureSchema(env);
      const client = await p.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          JSON.stringify(["hold", orgId, session, record.argsHash]),
        ]);
        const { rows } = await client.query(
          `SELECT payload_json FROM pending_executions
           WHERE org_id = $1 AND args_hash = $2 AND payload_json->'requester'->>'scope' = $3
           ORDER BY payload_json->>'createdAt' DESC LIMIT 20`,
          [orgId, record.argsHash, session]
        );
        const earlier = rows.map((row) =>
          rowToRecord((row as { payload_json: unknown }).payload_json)
        );
        const answer = answerRepeatedCall(earlier, Date.now());
        if (answer.kind === "new") {
          await writeRow(client, record, orgId);
        } else if (answer.kind === "ended") {
          await client.query(
            `UPDATE pending_executions SET payload_json = payload_json || $1::jsonb
             WHERE execution_id = $2 AND org_id = $3`,
            [
              JSON.stringify({ reportedAt: new Date().toISOString() }),
              answer.record.executionId,
              orgId,
            ]
          );
        }
        await client.query("COMMIT");
        return answer;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export type TryConsumeApprovedInput = {
  readonly argsHash: string;
  readonly consumedBy?: string;
  /** Test override only — production uses DB NOW(). */
  readonly nowMs?: number;
};

export const tryConsumeApprovedPostgresEffect = (
  executionId: string,
  input: TryConsumeApprovedInput,
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, env });
      const p = await ensureSchema(env);
      const client = await p.connect();
      const consumedBy = input.consumedBy?.trim() || `pid:${process.pid}`;
      const nowParam = input.nowMs !== undefined ? new Date(input.nowMs).toISOString() : null;
      try {
        await client.query("BEGIN");
        const r = await client.query(POSTGRES_CONSUME_SQL, [
          consumedBy,
          executionId,
          input.argsHash,
          nowParam,
          orgId,
        ]);
        if (!r.rows[0]) {
          await client.query("ROLLBACK");
          return null;
        }
        const row = r.rows[0] as {
          payload_json: unknown;
          consumed_at: unknown;
          consumed_by: unknown;
        };
        const existing = rowToRecord(row.payload_json);
        const next: PendingExecutionRecord = {
          ...existing,
          status: "outcome_unknown",
          consumedAt: toIso(row.consumed_at),
          consumedBy: String(row.consumed_by ?? consumedBy),
          lastError: null,
        };
        await client.query(
          `UPDATE pending_executions SET payload_json = $1::jsonb WHERE execution_id = $2 AND org_id = $3`,
          [JSON.stringify(next), executionId, orgId]
        );
        await client.query("COMMIT");
        return next;
      } catch (e) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw e;
      } finally {
        client.release();
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/**
 * Keyed outcome_unknown redrive claim under row lock (audit 2.18), scoped by `org_id`.
 */
export const tryClaimOutcomeUnknownRedrivePostgresEffect = (
  executionId: string,
  claimedBy: string,
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, env });
      const p = await ensureSchema(env);
      const client = await p.connect();
      try {
        await client.query("BEGIN");
        const r = await client.query(
          `SELECT payload_json FROM pending_executions WHERE execution_id = $1 AND org_id = $2 FOR UPDATE`,
          [executionId, orgId]
        );
        if (!r.rows[0]) {
          await client.query("ROLLBACK");
          return null;
        }
        const existing = rowToRecord((r.rows[0] as { payload_json: unknown }).payload_json);
        const now = new Date().toISOString();
        const next = claimOutcomeUnknownRedrive(existing, claimedBy, now);
        if (!next) {
          await client.query("ROLLBACK");
          return null;
        }
        await client.query(
          `UPDATE pending_executions SET payload_json = $1::jsonb, updated_at = NOW() WHERE execution_id = $2 AND org_id = $3`,
          [JSON.stringify(next), executionId, orgId]
        );
        await client.query("COMMIT");
        return next;
      } catch (e) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw e;
      } finally {
        client.release();
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const listPendingPostgresIdsEffect = (
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<readonly string[], Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, env });
      const p = await ensureSchema(env);
      const r = await p.query(
        `SELECT execution_id FROM pending_executions WHERE org_id = $1 ORDER BY execution_id`,
        [orgId]
      );
      return r.rows.map((row) => (row as { execution_id: string }).execution_id);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const deletePendingPostgresEffect = (
  executionId: string,
  env: NodeJS.ProcessEnv = process.env,
  scope?: Omit<PendingOrgScope, "env">
): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: async () => {
      const orgId = resolvePendingOrgId({ ...scope, env });
      const p = await ensureSchema(env);
      await p.query(`DELETE FROM pending_executions WHERE execution_id = $1 AND org_id = $2`, [
        executionId,
        orgId,
      ]);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
