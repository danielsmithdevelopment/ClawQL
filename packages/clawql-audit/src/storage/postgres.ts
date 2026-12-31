/**
 * Postgres local backend (production). `pg` is an optionalDependency.
 *
 * Stores already-sealed `hash` / `prev_hash` / `entry_json` from dual-ack.
 * Never reseals — sealing is only via `sealHashChainRecord` → `encodeCanonicalCbor`.
 */

import { createRequire } from "node:module";
import { Effect } from "effect";
import type { WORMEntry, WORMFilter } from "../entry.js";
import { AuditError } from "../errors.js";
import { WORM_CRYPTO_VERSION } from "../org-crypto.js";
import type { MerkleRoot } from "../merkle.js";
import type { LocalStorageBackend, OutboxStats } from "./types.js";

type PgPoolClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  release: (broken?: Error) => void;
};

type PgQuery = { text: string; values: unknown[]; query_timeout?: number };

type PgPool = {
  connect: () => Promise<PgPoolClient>;
  query: (text: string | PgQuery, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  end: () => Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "connect", listener: (client: PgClientEvents) => void): unknown;
};

type PgClientEvents = { on(event: "error", listener: (error: Error) => void): unknown };

type PgModule = {
  Pool: new (config: {
    connectionString: string;
    max?: number;
    connectionTimeoutMillis?: number;
    query_timeout?: number;
  }) => PgPool;
};

function loadPg(): PgModule {
  const req = createRequire(import.meta.url);
  try {
    return req("pg") as PgModule;
  } catch (cause) {
    throw new Error(
      "PostgresBackend requires optional dependency `pg`. Install with: npm install pg",
      { cause }
    );
  }
}

/**
 * Tables + indexes only (first-time owner setup). Append-only FUNCTION + triggers
 * are soft-installed separately.
 *
 * `CREATE … IF NOT EXISTS` still requires CREATE on the schema (and index creates
 * need table ownership), so a DML-only app role fails even when the objects already
 * exist. Probe with `to_regclass` first and skip this batch when everything is present.
 */
const DDL_TABLES = `
CREATE TABLE IF NOT EXISTS worm_entries (
  id TEXT PRIMARY KEY,
  chain_index BIGINT UNIQUE NOT NULL,
  hash TEXT UNIQUE NOT NULL,
  prev_hash TEXT NOT NULL,
  written_at TIMESTAMPTZ NOT NULL,
  entry_json JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS worm_outbox (
  id TEXT PRIMARY KEY,
  entry_json JSONB NOT NULL,
  enqueued_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS worm_merkle_roots (
  root_hex TEXT NOT NULL,
  from_chain_index BIGINT NOT NULL,
  to_chain_index BIGINT NOT NULL,
  entry_count INTEGER NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (from_chain_index, to_chain_index)
);
CREATE INDEX IF NOT EXISTS idx_worm_session ON worm_entries ((entry_json->>'sessionId'));
CREATE INDEX IF NOT EXISTS idx_worm_type ON worm_entries ((entry_json->>'type'));
CREATE INDEX IF NOT EXISTS idx_worm_timestamp ON worm_entries ((entry_json->>'timestamp'));
`;

/**
 * Servers that start together take turns. Statements sent in one query run in one
 * transaction, which holds the lock and is rolled back as a whole on an error.
 */
const withSchemaLock = (ddl: string): string =>
  `SELECT pg_advisory_xact_lock(hashtext('clawql.worm_schema')); ${ddl}`;

const HARD_SCHEMA_OBJECT_NAMES = [
  "worm_entries",
  "worm_outbox",
  "worm_merkle_roots",
  "idx_worm_session",
  "idx_worm_type",
  "idx_worm_timestamp",
] as const;

async function queryHardSchemaObjectsPresent(pool: PgPool): Promise<boolean> {
  const result = await pool.query(
    `SELECT bool_and(
       to_regclass(format('%I.%I', current_schema(), n)) IS NOT NULL
     ) AS ok
     FROM unnest($1::text[]) AS n`,
    [[...HARD_SCHEMA_OBJECT_NAMES]]
  );
  const row = (result.rows as { ok?: boolean | null }[])[0];
  return row?.ok === true;
}

/** Soft: function + PG14+ triggers. Needs owner / TRIGGER privilege to create. */
const APPEND_ONLY_DDL_REPLACE = `
CREATE OR REPLACE FUNCTION worm_entries_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'worm_entries is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER worm_entries_abort_update
  BEFORE UPDATE ON worm_entries
  FOR EACH ROW
  EXECUTE FUNCTION worm_entries_append_only();

CREATE OR REPLACE TRIGGER worm_entries_abort_delete
  BEFORE DELETE ON worm_entries
  FOR EACH ROW
  EXECUTE FUNCTION worm_entries_append_only();
`;

/** Soft pre-14 fallback (still needs owner/TRIGGER). */
const APPEND_ONLY_DDL_LEGACY = `
CREATE OR REPLACE FUNCTION worm_entries_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'worm_entries is append-only';
END;
$$;

DROP TRIGGER IF EXISTS worm_entries_abort_update ON worm_entries;
CREATE TRIGGER worm_entries_abort_update
  BEFORE UPDATE ON worm_entries
  FOR EACH ROW
  EXECUTE PROCEDURE worm_entries_append_only();

DROP TRIGGER IF EXISTS worm_entries_abort_delete ON worm_entries;
CREATE TRIGGER worm_entries_abort_delete
  BEFORE DELETE ON worm_entries
  FOR EACH ROW
  EXECUTE PROCEDURE worm_entries_append_only();
`;

const APPEND_ONLY_TRIGGER_NAMES = [
  "worm_entries_abort_update",
  "worm_entries_abort_delete",
] as const;

async function queryAppendOnlyTriggersPresent(pool: PgPool): Promise<boolean> {
  const result = await pool.query(
    `SELECT tgname FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'worm_entries'
       AND n.nspname = current_schema()
       AND NOT t.tgisinternal
       AND tgname = ANY($1::text[])`,
    [[...APPEND_ONLY_TRIGGER_NAMES]]
  );
  const names = new Set(
    (result.rows as { tgname?: string }[]).map((r) => r.tgname).filter(Boolean)
  );
  return APPEND_ONLY_TRIGGER_NAMES.every((n) => names.has(n));
}

function tierIsRegulated(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLAWQL_TIER?.trim().toLowerCase() === "regulated";
}

export type PostgresBackendOptions = {
  connectionString: string;
  max?: number;
  queryTimeoutMs?: number;
};

export type PostgresAppendOnlyTriggersStatus = "present" | "missing" | "unknown";

/** A database that does not answer must not hold up the start or an append for ever. */
const CONNECTION_TIMEOUT_MS = 5_000;
/** The driver closes the connection of a query that takes longer. */
const QUERY_TIMEOUT_MS = 30_000;
/** Reading a long log takes time. */
const LOG_QUERY_TIMEOUT_MS = 10 * 60_000;
const LOST_CONNECTION_MESSAGE_EVERY_MS = 10_000;

/**
 * Node ends the process when a broken connection has no `error` listener: the pool reports it for
 * an idle connection, the client for one in use. The query still fails, and the pool opens a new
 * connection. Only the error code is printed, because the message can contain the address.
 * (`clawql-core` has the same function. This package does not depend on it.)
 */
function surviveLostConnections(pool: PgPool): void {
  let printedAt = Number.NEGATIVE_INFINITY;
  const report = (error: Error): void => {
    if (Date.now() - printedAt < LOST_CONNECTION_MESSAGE_EVERY_MS) return;
    printedAt = Date.now();
    const code = (error as { code?: unknown }).code;
    const detail = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
    process.stderr.write(`[clawql-audit] lost a connection to the WORM database${detail}\n`);
  };
  pool.on("error", report);
  pool.on("connect", (client) => void client.on("error", report));
}

const UNREACHABLE =
  /^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|08...|57P0[123]|53300)$/;

/**
 * The code of a failure to reach the database, or null for any other failure, for example a wrong
 * password or missing rights, which trying again does not fix.
 */
export function databaseUnreachableCode(error: unknown): string | null {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 8; depth += 1) {
    const { code } = cause as { code?: unknown };
    if (typeof code === "string" && UNREACHABLE.test(code)) return code;
    if (/^(timeout exceeded when trying to connect|Connection terminated)/.test(cause.message)) {
      return "ETIMEDOUT";
    }
    cause = cause.cause;
  }
  return null;
}

/**
 * A caller that waits only for a limited time has treated the entry as not saved, and may have
 * refused the action. Committing it afterwards would leave an entry for something that did not
 * happen.
 */
function stopIfAborted(callerGaveUp: AbortSignal): void {
  if (callerGaveUp.aborted) {
    throw new AuditError({ reason: "the caller stopped waiting before the entry was saved" });
  }
}

/**
 * Undo the transaction. Returns an error when the connection has to be closed instead, because
 * it broke or gave no answer: the next append must not get it.
 */
async function rollback(client: PgPoolClient, cause: unknown): Promise<Error | undefined> {
  const { code } = (cause ?? {}) as { code?: unknown };
  const answered =
    cause instanceof AuditError || (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code));
  if (!answered) return cause instanceof Error ? cause : new Error(String(cause));
  return client.query("ROLLBACK").then(
    () => undefined,
    (error: Error) => error
  );
}

export class PostgresBackend implements LocalStorageBackend {
  private readonly pool: PgPool;
  private schemaReady = false;
  private appendOnlyTriggers: PostgresAppendOnlyTriggersStatus = "unknown";

  constructor(options: PostgresBackendOptions) {
    const pg = loadPg();
    this.pool = new pg.Pool({
      connectionString: options.connectionString,
      max: options.max ?? 4,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      query_timeout: options.queryTimeoutMs ?? QUERY_TIMEOUT_MS,
    });
    surviveLostConnections(this.pool);
  }

  /** Whether both abort UPDATE/DELETE triggers are installed (after schema init). */
  getAppendOnlyTriggersStatus(): PostgresAppendOnlyTriggersStatus {
    return this.appendOnlyTriggers;
  }

  /**
   * Ensure tables exist and soft-check append-only guards.
   * Regulated boot calls this eagerly so missing triggers fail before ready.
   */
  ensureSchemaReady(): Effect.Effect<void, AuditError> {
    return this.ensureSchema();
  }

  private ensureSchema(): Effect.Effect<void, AuditError> {
    const pool = this.pool;
    const ready = () => this.schemaReady;
    const markReady = () => {
      this.schemaReady = true;
    };
    const setTriggers = (status: PostgresAppendOnlyTriggersStatus) => {
      this.appendOnlyTriggers = status;
    };
    return Effect.tryPromise({
      try: async () => {
        if (ready()) return;
        // Hard: tables/indexes. Skip CREATE when all objects already exist so a
        // DML-only app role (no CREATE on schema / not table owner) can boot after
        // an owner migration. CREATE IF NOT EXISTS alone is not enough — Postgres
        // checks CREATE privilege before noticing the table is already there.
        if (!(await queryHardSchemaObjectsPresent(pool))) {
          // CREATE ... IF NOT EXISTS is not safe when two servers run it at the same moment.
          await pool.query(withSchemaLock(DDL_TABLES));
        }

        // Soft: function + triggers. A least-privilege app role that does not own
        // worm_entries_append_only / cannot CREATE TRIGGER still succeeds when the
        // owner already installed them — we only require pg_trigger presence.
        const installed = await (async (): Promise<boolean> => {
          try {
            await pool.query(withSchemaLock(APPEND_ONLY_DDL_REPLACE));
            return true;
          } catch {
            try {
              await pool.query(APPEND_ONLY_DDL_LEGACY);
              return true;
            } catch {
              return false;
            }
          }
        })();

        const present = installed || (await queryAppendOnlyTriggersPresent(pool));
        if (present) {
          setTriggers("present");
        } else {
          setTriggers("missing");
          const hint =
            "worm_entries append-only triggers are missing " +
            "(need PostgreSQL 14+ CREATE OR REPLACE TRIGGER, or owner/TRIGGER privilege). " +
            "Run schema init as the table owner or GRANT TRIGGER ON worm_entries.";
          if (tierIsRegulated()) {
            throw new Error(
              `CLAWQL_TIER=regulated refuses Postgres WORM without append-only triggers. ${hint}`
            );
          }
          process.stderr.write(`[clawql-audit] warning: ${hint}\n`);
        }
        markReady();
      },
      catch: (cause) => new AuditError({ reason: "Postgres schema init failed", cause }),
    });
  }

  write(entry: WORMEntry): Effect.Effect<void, AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    return Effect.gen(function* () {
      yield* ensure;
      yield* Effect.tryPromise({
        try: () =>
          pool.query(
            `INSERT INTO worm_entries
              (id, chain_index, hash, prev_hash, written_at, entry_json)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              entry.id,
              entry.chainIndex,
              entry.hash,
              entry.prevHash,
              entry.writtenAt,
              JSON.stringify(entry),
            ]
          ),
        catch: (cause) => new AuditError({ reason: "Postgres write failed", cause }),
      });
    });
  }

  writeWithOutbox(entry: WORMEntry): Effect.Effect<void, AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    return Effect.gen(function* () {
      yield* ensure;
      yield* Effect.tryPromise({
        try: async () => {
          const client = await pool.connect();
          let broken: Error | undefined;
          try {
            await client.query("BEGIN");
            await client.query(
              `INSERT INTO worm_entries
                (id, chain_index, hash, prev_hash, written_at, entry_json)
               VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
              [
                entry.id,
                entry.chainIndex,
                entry.hash,
                entry.prevHash,
                entry.writtenAt,
                JSON.stringify(entry),
              ]
            );
            await client.query(
              `INSERT INTO worm_outbox (id, entry_json, enqueued_at) VALUES ($1, $2::jsonb, $3)`,
              [entry.id, JSON.stringify(entry), new Date().toISOString()]
            );
            await client.query("COMMIT");
          } catch (err) {
            broken = await rollback(client, err);
            throw err;
          } finally {
            client.release(broken);
          }
        },
        catch: (cause) => new AuditError({ reason: "Postgres writeWithOutbox failed", cause }),
      });
    });
  }

  appendSealedFromTip(
    seal: (tip: WORMEntry | null) => Omit<WORMEntry, "backendAcks">,
    options?: {
      readonly returnExistingOfType?: string;
      readonly rejectIfExistsOfType?: string;
    }
  ): Effect.Effect<{ entry: WORMEntry; inserted: boolean }, AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    const returnExistingOfType = options?.returnExistingOfType?.trim();
    const rejectIfExistsOfType = options?.rejectIfExistsOfType?.trim();
    return Effect.gen(function* () {
      yield* ensure;
      return yield* Effect.tryPromise({
        try: async (callerGaveUp) => {
          const client = await pool.connect();
          let broken: Error | undefined;
          try {
            await client.query("BEGIN");
            // Contention only. An advisory lock excludes callers that take this
            // same lock; it does not stop a writer that skips it. The chain
            // cannot fork because chain_index is UNIQUE, with hash UNIQUE as the
            // backup. Do not weaken those constraints. A SELECT/INSERT role
            // cannot take LOCK TABLE EXCLUSIVE, and this lock needs neither
            // UPDATE nor DELETE on worm_entries.
            await client.query("SELECT pg_advisory_xact_lock(hashtext('clawql.worm_entries'))");
            stopIfAborted(callerGaveUp);
            if (rejectIfExistsOfType) {
              const rejectRes = await client.query(
                `SELECT 1 AS ok FROM worm_entries
                 WHERE entry_json->>'type' = $1
                 LIMIT 1`,
                [rejectIfExistsOfType]
              );
              if (rejectRes.rows[0] != null) {
                // Throw without ROLLBACK here — the outer catch rolls back once.
                throw new AuditError({
                  reason: `Chain already has a ${rejectIfExistsOfType} marker (at most one)`,
                });
              }
            }
            if (returnExistingOfType) {
              // U1: check-under-lock — earliest record of this type wins across connections.
              const existingRes = await client.query(
                `SELECT entry_json FROM worm_entries
                 WHERE entry_json->>'type' = $1
                 ORDER BY chain_index ASC LIMIT 1`,
                [returnExistingOfType]
              );
              if (existingRes.rows[0] != null) {
                await client.query("COMMIT");
                return {
                  entry: (existingRes.rows[0] as { entry_json: WORMEntry }).entry_json as WORMEntry,
                  inserted: false,
                };
              }
            }
            const tipRes = await client.query(
              `SELECT entry_json FROM worm_entries ORDER BY chain_index DESC LIMIT 1`
            );
            const tip =
              tipRes.rows[0] != null
                ? ((tipRes.rows[0] as { entry_json: WORMEntry }).entry_json as WORMEntry)
                : null;
            const sealed = seal(tip);
            const entry: WORMEntry = { ...sealed, backendAcks: [] };
            await client.query(
              `INSERT INTO worm_entries
                (id, chain_index, hash, prev_hash, written_at, entry_json)
               VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
              [
                entry.id,
                entry.chainIndex,
                entry.hash,
                entry.prevHash,
                entry.writtenAt,
                JSON.stringify(entry),
              ]
            );
            await client.query(
              `INSERT INTO worm_outbox (id, entry_json, enqueued_at) VALUES ($1, $2::jsonb, $3)`,
              [entry.id, JSON.stringify(entry), new Date().toISOString()]
            );
            stopIfAborted(callerGaveUp);
            await client.query("COMMIT");
            return { entry, inserted: true };
          } catch (err) {
            broken = await rollback(client, err);
            throw err;
          } finally {
            client.release(broken);
          }
        },
        catch: (cause) =>
          cause instanceof AuditError
            ? cause
            : new AuditError({ reason: "Postgres appendSealedFromTip failed", cause }),
      });
    });
  }

  outboxList(limit?: number, skip = 0): Effect.Effect<WORMEntry[], AuditError> {
    return this.entriesOf(
      "outboxList",
      `SELECT entry_json FROM worm_outbox ORDER BY enqueued_at ASC, id ASC LIMIT $1 OFFSET $2`,
      [limit ?? null, skip]
    );
  }

  outboxStats(): Effect.Effect<OutboxStats, AuditError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.ensureSchemaReady();
      return yield* Effect.tryPromise({
        try: async () => {
          const res = await this.pool.query(
            `SELECT count(*)::int AS waiting, min(enqueued_at) AS oldest FROM worm_outbox`
          );
          const row = res.rows[0] as { waiting: number; oldest: string | Date | null };
          return {
            waiting: row.waiting,
            oldestAt: row.oldest ? new Date(row.oldest).toISOString() : null,
          };
        },
        catch: (cause) => new AuditError({ reason: "Postgres outboxStats failed", cause }),
      });
    });
  }

  entriesFrom(chainIndex: number): Effect.Effect<WORMEntry[], AuditError> {
    return this.entriesOf(
      "entriesFrom",
      `SELECT entry_json FROM worm_entries WHERE chain_index >= $1 ORDER BY chain_index`,
      [chainIndex],
      LOG_QUERY_TIMEOUT_MS
    );
  }

  hasEncryptedEntriesFor(orgId: string): Effect.Effect<boolean, AuditError> {
    return this.entriesOf(
      "hasEncryptedEntriesFor",
      `SELECT entry_json FROM worm_entries
       WHERE entry_json->'metadata'->>'orgId' = $1
         AND entry_json->'metadata'->>'cryptoVersion' = $2
       LIMIT 1`,
      [orgId, WORM_CRYPTO_VERSION]
    ).pipe(Effect.map((entries) => entries.length > 0));
  }

  private entriesOf(
    operation: string,
    sql: string,
    params: unknown[],
    queryTimeoutMs?: number
  ): Effect.Effect<WORMEntry[], AuditError> {
    const pool = this.pool;
    return this.ensureSchema().pipe(
      Effect.andThen(
        Effect.tryPromise({
          try: async () =>
            (
              await pool.query({
                text: sql,
                values: params,
                ...(queryTimeoutMs ? { query_timeout: queryTimeoutMs } : {}),
              })
            ).rows.map((row) => (row as { entry_json: WORMEntry }).entry_json),
          catch: (cause) => new AuditError({ reason: `Postgres ${operation} failed`, cause }),
        })
      )
    );
  }

  outboxDelete(id: string): Effect.Effect<void, AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    return Effect.gen(function* () {
      yield* ensure;
      yield* Effect.tryPromise({
        try: () => pool.query(`DELETE FROM worm_outbox WHERE id = $1`, [id]),
        catch: (cause) => new AuditError({ reason: "Postgres outboxDelete failed", cause }),
      });
    });
  }

  storeMerkleRoot(root: MerkleRoot): Effect.Effect<void, AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    return Effect.gen(function* () {
      yield* ensure;
      yield* Effect.tryPromise({
        try: () =>
          pool.query(
            `INSERT INTO worm_merkle_roots
              (root_hex, from_chain_index, to_chain_index, entry_count, computed_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (from_chain_index, to_chain_index) DO UPDATE SET
               root_hex = EXCLUDED.root_hex,
               entry_count = EXCLUDED.entry_count,
               computed_at = EXCLUDED.computed_at`,
            [root.rootHex, root.fromChainIndex, root.toChainIndex, root.entryCount, root.computedAt]
          ),
        catch: (cause) => new AuditError({ reason: "Postgres storeMerkleRoot failed", cause }),
      });
    });
  }

  listMerkleRoots(): Effect.Effect<MerkleRoot[], AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    return Effect.gen(function* () {
      yield* ensure;
      return yield* Effect.tryPromise({
        try: async () => {
          const res = await pool.query(
            `SELECT root_hex, from_chain_index, to_chain_index, entry_count, computed_at
             FROM worm_merkle_roots ORDER BY from_chain_index ASC`
          );
          return res.rows.map((r) => {
            const row = r as {
              root_hex: string;
              from_chain_index: string | number;
              to_chain_index: string | number;
              entry_count: number;
              computed_at: Date | string;
            };
            return {
              rootHex: row.root_hex,
              fromChainIndex: Number(row.from_chain_index),
              toChainIndex: Number(row.to_chain_index),
              entryCount: Number(row.entry_count),
              computedAt:
                typeof row.computed_at === "string"
                  ? row.computed_at
                  : row.computed_at.toISOString(),
            };
          });
        },
        catch: (cause) => new AuditError({ reason: "Postgres listMerkleRoots failed", cause }),
      });
    });
  }

  query(filter: WORMFilter): Effect.Effect<WORMEntry[], AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    return Effect.gen(function* () {
      yield* ensure;
      return yield* Effect.tryPromise({
        try: async () => {
          const conditions: string[] = [];
          const params: unknown[] = [];
          const push = (clause: string, value: unknown) => {
            params.push(value);
            conditions.push(clause.replace("?", `$${params.length}`));
          };
          if (filter.sessionId) push(`entry_json->>'sessionId' = ?`, filter.sessionId);
          if (filter.type) push(`entry_json->>'type' = ?`, filter.type);
          if (filter.agentName) push(`entry_json->>'agentName' = ?`, filter.agentName);
          if (filter.since) push(`entry_json->>'timestamp' >= ?`, filter.since);
          if (filter.until) push(`entry_json->>'timestamp' <= ?`, filter.until);
          const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
          let sql = `SELECT entry_json FROM worm_entries ${where} ORDER BY chain_index ASC`;
          if (filter.limit !== undefined) {
            sql += ` LIMIT ${Number(filter.limit)}`;
            if (filter.offset !== undefined) sql += ` OFFSET ${Number(filter.offset)}`;
          } else if (filter.offset !== undefined) {
            sql += ` OFFSET ${Number(filter.offset)}`;
          }
          const res = await pool.query({
            text: sql,
            values: params,
            query_timeout: LOG_QUERY_TIMEOUT_MS,
          });
          return res.rows.map((r) => (r as { entry_json: WORMEntry }).entry_json);
        },
        catch: (cause) => new AuditError({ reason: "Postgres query failed", cause }),
      });
    });
  }

  all(): Effect.Effect<WORMEntry[], AuditError> {
    return this.query({});
  }

  latestEntry(): Effect.Effect<WORMEntry | null, AuditError> {
    const pool = this.pool;
    const ensure = this.ensureSchema();
    return Effect.gen(function* () {
      yield* ensure;
      return yield* Effect.tryPromise({
        try: async () => {
          const res = await pool.query(
            `SELECT entry_json FROM worm_entries ORDER BY chain_index DESC LIMIT 1`
          );
          if (!res.rows[0]) return null;
          return (res.rows[0] as { entry_json: WORMEntry }).entry_json;
        },
        catch: (cause) => new AuditError({ reason: "Postgres latestEntry failed", cause }),
      });
    });
  }

  close(): Effect.Effect<void, AuditError> {
    const pool = this.pool;
    return Effect.tryPromise({
      try: () => pool.end(),
      catch: (cause) => new AuditError({ reason: "Postgres pool end failed", cause }),
    });
  }
}
