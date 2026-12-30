/**
 * SQLite local backend via Node built-in `node:sqlite` (no better-sqlite3 native addon).
 *
 * Stores already-sealed `hash` / `prev_hash` / `entry_json` from dual-ack.
 * Never reseals — sealing is only via `sealHashChainRecord` → `encodeCanonicalCbor`.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { Effect, Schedule, Semaphore } from "effect";
import type { WORMEntry, WORMFilter } from "../entry.js";
import { AuditError } from "../errors.js";
import { WORM_CRYPTO_VERSION } from "../org-crypto.js";
import type { MerkleRoot } from "../merkle.js";
import type {
  AppendSealedFromTipOptions,
  AppendSealedFromTipResult,
  LocalStorageBackend,
  OutboxStats,
} from "./types.js";

type DatabaseSyncInstance = {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
};

type DatabaseSyncCtor = new (path: string) => DatabaseSyncInstance;

function loadDatabaseSync(): DatabaseSyncCtor {
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as { DatabaseSync: DatabaseSyncCtor };
    return mod.DatabaseSync;
  } catch {
    const req = createRequire(import.meta.url);
    const mod = req("sqlite") as { DatabaseSync: DatabaseSyncCtor };
    return mod.DatabaseSync;
  }
}

function auditSqliteError(op: string, cause: unknown): AuditError {
  if (cause instanceof AuditError) return cause;
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new AuditError({
    reason: `SQLite ${op} failed: ${detail}`,
    cause,
  });
}

/** node:sqlite: SQLITE_CONSTRAINT=19; extended UNIQUE=2067, PRIMARYKEY=1555. */
function isSqliteBusy(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code === "number" && ((code & 0xff) === 5 || code === 261)) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(message);
}

/**
 * SQLite waits for a lock without yielding, which stops every request in this process.
 * So one try waits only briefly, and the tries are spread out with real pauses.
 */
const BUSY_TIMEOUT_MS = 20;
/** How long one call waits for other processes before its failure is reported. */
const DEFAULT_WAIT_LIMIT_MS = 30_000;

/** Blocks. Only for opening the database, before the process serves anything. */
function waitMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isSqliteConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code === "number" && (code & 0xff) === 19) return true;
  return false;
}

function entryJsonMatches(storedJson: string, entry: WORMEntry): boolean {
  try {
    const stored = JSON.parse(storedJson) as WORMEntry;
    return (
      stored.id === entry.id &&
      stored.hash === entry.hash &&
      stored.chainIndex === entry.chainIndex &&
      storedJson === JSON.stringify(entry)
    );
  } catch {
    return false;
  }
}

export type SQLiteBackendOptions = {
  path: string;
  /** How long one call waits for other processes that hold the database (default 30 seconds). */
  waitLimitMs?: number;
};

export class SQLiteBackend implements LocalStorageBackend {
  private readonly db: DatabaseSyncInstance;
  private readonly waitLimitMs: number;
  /**
   * Serialize all DB access — reconciler drain + append share one connection.
   * Callers get their turn in the order they asked.
   */
  private readonly gate = Effect.runSync(Semaphore.make(1));

  constructor(options: SQLiteBackendOptions) {
    mkdirSync(dirname(options.path), { recursive: true });
    const DatabaseSync = loadDatabaseSync();
    let opened: DatabaseSyncInstance | undefined;
    let last: unknown;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        opened = new DatabaseSync(options.path);
        // Busy timeout must be set before journal_mode: WAL setup takes a lock.
        // Schema setup is in the same retry so a lock here cannot leave the
        // process without a trail while consume still succeeds.
        opened.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS worm_entries (
        id TEXT PRIMARY KEY,
        chain_index INTEGER UNIQUE NOT NULL,
        hash TEXT UNIQUE NOT NULL,
        prev_hash TEXT NOT NULL,
        written_at TEXT NOT NULL,
        entry_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worm_outbox (
        id TEXT PRIMARY KEY,
        entry_json TEXT NOT NULL,
        enqueued_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worm_merkle_roots (
        root_hex TEXT NOT NULL,
        from_chain_index INTEGER NOT NULL,
        to_chain_index INTEGER NOT NULL,
        entry_count INTEGER NOT NULL,
        computed_at TEXT NOT NULL,
        PRIMARY KEY (from_chain_index, to_chain_index)
      );
      CREATE INDEX IF NOT EXISTS idx_session ON worm_entries
        ((json_extract(entry_json, '$.sessionId')));
      CREATE INDEX IF NOT EXISTS idx_type ON worm_entries
        ((json_extract(entry_json, '$.type')));
      CREATE INDEX IF NOT EXISTS idx_timestamp ON worm_entries
        ((json_extract(entry_json, '$.timestamp')));
      CREATE TRIGGER IF NOT EXISTS worm_entries_abort_update
      BEFORE UPDATE ON worm_entries
      BEGIN
        SELECT RAISE(ABORT, 'worm_entries is append-only');
      END;
      CREATE TRIGGER IF NOT EXISTS worm_entries_abort_delete
      BEFORE DELETE ON worm_entries
      BEGIN
        SELECT RAISE(ABORT, 'worm_entries is append-only');
      END;
    `);
        break;
      } catch (cause) {
        last = cause;
        try {
          opened?.close();
        } catch {
          /* ignore */
        }
        opened = undefined;
        if (!isSqliteBusy(cause) || attempt === 7) throw cause;
        waitMs(25 * (attempt + 1));
      }
    }
    if (!opened) throw last;
    // Setup is done. From here on a wait must not stop the process.
    opened.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    this.db = opened;
    this.waitLimitMs = options.waitLimitMs ?? DEFAULT_WAIT_LIMIT_MS;
  }

  private withGate = <A>(op: string, fn: () => A): Effect.Effect<A, AuditError> =>
    Effect.suspend(() => {
      // Counted from the call, so a queue behind one lock fails together, not one by one.
      const deadline = Date.now() + this.waitLimitMs;
      return this.gate.withPermits(1)(
        Effect.try({ try: fn, catch: (cause) => cause }).pipe(
          Effect.retry({
            while: (cause) => isSqliteBusy(cause) && Date.now() < deadline,
            schedule: Schedule.spaced("25 millis").pipe(Schedule.jittered),
          }),
          Effect.mapError((cause) => auditSqliteError(op, cause))
        )
      );
    });

  write = (entry: WORMEntry): Effect.Effect<void, AuditError> =>
    this.withGate("write", () => {
      this.db
        .prepare(
          `INSERT INTO worm_entries
              (id, chain_index, hash, prev_hash, written_at, entry_json)
             VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.id,
          entry.chainIndex,
          entry.hash,
          entry.prevHash,
          entry.writtenAt,
          JSON.stringify(entry)
        );
    });

  private clearStuckTxn(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      /* no open transaction */
    }
  }

  private insertEntryAndOutbox(entry: WORMEntry): void {
    const json = JSON.stringify(entry);
    this.db
      .prepare(
        `INSERT INTO worm_entries
            (id, chain_index, hash, prev_hash, written_at, entry_json)
           VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(entry.id, entry.chainIndex, entry.hash, entry.prevHash, entry.writtenAt, json);
    this.db
      .prepare(`INSERT INTO worm_outbox (id, entry_json, enqueued_at) VALUES (?, ?, ?)`)
      .run(entry.id, json, new Date().toISOString());
  }

  private resolveConstraintAsIdempotent(entry: WORMEntry, err: unknown): void {
    const existing = this.db
      .prepare(`SELECT id, hash, entry_json FROM worm_entries WHERE hash = ? OR id = ?`)
      .get(entry.hash, entry.id) as { id?: string; hash?: string; entry_json?: string } | undefined;
    if (
      existing?.hash === entry.hash &&
      existing?.id === entry.id &&
      typeof existing.entry_json === "string" &&
      entryJsonMatches(existing.entry_json, entry)
    ) {
      const inOutbox = this.db
        .prepare(`SELECT 1 AS ok FROM worm_outbox WHERE id = ?`)
        .get(entry.id) as { ok?: number } | undefined;
      if (!inOutbox) {
        this.db
          .prepare(`INSERT INTO worm_outbox (id, entry_json, enqueued_at) VALUES (?, ?, ?)`)
          .run(entry.id, JSON.stringify(entry), new Date().toISOString());
      }
      return;
    }
    if (existing?.hash === entry.hash && existing.id && existing.id !== entry.id) {
      throw new Error(
        `UNIQUE constraint failed: worm_entries.hash ` +
          `(existing id=${existing.id} vs new id=${entry.id} — seal payload likely missing id)`,
        { cause: err }
      );
    }
    throw err;
  }

  writeWithOutbox = (entry: WORMEntry): Effect.Effect<void, AuditError> =>
    this.withGate("writeWithOutbox", () => {
      // Clear a stuck txn (e.g. prior fiber interrupted mid-BEGIN) before starting.
      this.clearStuckTxn();
      // IMMEDIATE acquires the write lock up front (cross-process safe with WAL).
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.insertEntryAndOutbox(entry);
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        // Idempotent: prior attempt committed then failed the Effect (e.g. outboxDelete).
        // Use errcode (not message regex) and require matching entry_json.
        if (isSqliteConstraintError(err)) {
          this.resolveConstraintAsIdempotent(entry, err);
          return;
        }
        throw err;
      }
    });

  appendSealedFromTip = (
    seal: (tip: WORMEntry | null) => Omit<WORMEntry, "backendAcks">,
    options?: AppendSealedFromTipOptions
  ): Effect.Effect<AppendSealedFromTipResult, AuditError> =>
    this.withGate("appendSealedFromTip", () => {
      this.clearStuckTxn();
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const rejectType = options?.rejectIfExistsOfType?.trim();
        if (rejectType) {
          // P1: check-under-lock — at most one entry of this type across processes.
          const rejectRow = this.db
            .prepare(
              `SELECT 1 AS ok FROM worm_entries
               WHERE json_extract(entry_json, '$.type') = ?
               LIMIT 1`
            )
            .get(rejectType) as { ok: number } | undefined;
          if (rejectRow) {
            throw new AuditError({
              reason: `Chain already has a ${rejectType} marker (at most one)`,
            });
          }
        }
        const existingType = options?.returnExistingOfType?.trim();
        if (existingType) {
          // U1: check-under-lock — earliest record of this type wins across processes.
          const existingRow = this.db
            .prepare(
              `SELECT entry_json FROM worm_entries
               WHERE json_extract(entry_json, '$.type') = ?
               ORDER BY chain_index ASC LIMIT 1`
            )
            .get(existingType) as { entry_json: string } | undefined;
          if (existingRow) {
            this.db.exec("COMMIT");
            return {
              entry: JSON.parse(existingRow.entry_json) as WORMEntry,
              inserted: false,
            };
          }
        }
        const tipRow = this.db
          .prepare(`SELECT entry_json FROM worm_entries ORDER BY chain_index DESC LIMIT 1`)
          .get() as { entry_json: string } | undefined;
        const tip = tipRow ? (JSON.parse(tipRow.entry_json) as WORMEntry) : null;
        const sealed = seal(tip);
        const entry: WORMEntry = { ...sealed, backendAcks: [] };
        this.insertEntryAndOutbox(entry);
        this.db.exec("COMMIT");
        return { entry, inserted: true };
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw err;
      }
    });

  outboxList = (limit?: number, skip = 0): Effect.Effect<WORMEntry[], AuditError> =>
    this.withGate("outboxList", () => {
      const rows = this.db
        .prepare(
          `SELECT entry_json FROM worm_outbox ORDER BY enqueued_at ASC, id ASC LIMIT ? OFFSET ?`
        )
        .all(limit ?? -1, skip) as { entry_json: string }[];
      return rows.map((r) => JSON.parse(r.entry_json) as WORMEntry);
    });

  outboxStats = (): Effect.Effect<OutboxStats, AuditError> =>
    this.withGate("outboxStats", () => {
      const row = this.db
        .prepare(`SELECT count(*) AS waiting, min(enqueued_at) AS oldest FROM worm_outbox`)
        .get() as { waiting: number; oldest: string | null };
      return { waiting: row.waiting, oldestAt: row.oldest };
    });

  entriesFrom = (chainIndex: number): Effect.Effect<WORMEntry[], AuditError> =>
    this.withGate("entriesFrom", () => {
      const rows = this.db
        .prepare(`SELECT entry_json FROM worm_entries WHERE chain_index >= ? ORDER BY chain_index`)
        .all(chainIndex) as { entry_json: string }[];
      return rows.map((r) => JSON.parse(r.entry_json) as WORMEntry);
    });

  hasEncryptedEntriesFor = (orgId: string): Effect.Effect<boolean, AuditError> =>
    this.withGate("hasEncryptedEntriesFor", () => {
      const row = this.db
        .prepare(
          `SELECT 1 AS ok FROM worm_entries
           WHERE json_extract(entry_json, '$.metadata.orgId') = ?
             AND json_extract(entry_json, '$.metadata.cryptoVersion') = ?
           LIMIT 1`
        )
        .get(orgId, WORM_CRYPTO_VERSION);
      return row !== undefined;
    });

  outboxDelete = (id: string): Effect.Effect<void, AuditError> =>
    this.withGate("outboxDelete", () => {
      this.db.prepare(`DELETE FROM worm_outbox WHERE id = ?`).run(id);
    });

  storeMerkleRoot = (root: MerkleRoot): Effect.Effect<void, AuditError> =>
    this.withGate("storeMerkleRoot", () => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO worm_merkle_roots
              (root_hex, from_chain_index, to_chain_index, entry_count, computed_at)
             VALUES (?, ?, ?, ?, ?)`
        )
        .run(
          root.rootHex,
          root.fromChainIndex,
          root.toChainIndex,
          root.entryCount,
          root.computedAt
        );
    });

  listMerkleRoots = (): Effect.Effect<MerkleRoot[], AuditError> =>
    this.withGate("listMerkleRoots", () => {
      const rows = this.db
        .prepare(
          `SELECT root_hex, from_chain_index, to_chain_index, entry_count, computed_at
             FROM worm_merkle_roots ORDER BY from_chain_index ASC`
        )
        .all() as Array<{
        root_hex: string;
        from_chain_index: number;
        to_chain_index: number;
        entry_count: number;
        computed_at: string;
      }>;
      return rows.map((r) => ({
        rootHex: r.root_hex,
        fromChainIndex: r.from_chain_index,
        toChainIndex: r.to_chain_index,
        entryCount: r.entry_count,
        computedAt: r.computed_at,
      }));
    });

  query = (filter: WORMFilter): Effect.Effect<WORMEntry[], AuditError> =>
    this.withGate("query", () => {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filter.sessionId) {
        conditions.push(`json_extract(entry_json, '$.sessionId') = ?`);
        params.push(filter.sessionId);
      }
      if (filter.type) {
        conditions.push(`json_extract(entry_json, '$.type') = ?`);
        params.push(filter.type);
      }
      if (filter.agentName) {
        conditions.push(`json_extract(entry_json, '$.agentName') = ?`);
        params.push(filter.agentName);
      }
      if (filter.since) {
        conditions.push(`json_extract(entry_json, '$.timestamp') >= ?`);
        params.push(filter.since);
      }
      if (filter.until) {
        conditions.push(`json_extract(entry_json, '$.timestamp') <= ?`);
        params.push(filter.until);
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      let sql = `SELECT entry_json FROM worm_entries ${where} ORDER BY chain_index ASC`;
      if (filter.limit !== undefined) {
        sql += ` LIMIT ${Number(filter.limit)}`;
        if (filter.offset !== undefined) {
          sql += ` OFFSET ${Number(filter.offset)}`;
        }
      } else if (filter.offset !== undefined) {
        sql += ` LIMIT -1 OFFSET ${Number(filter.offset)}`;
      }
      const rows = this.db.prepare(sql).all(...params) as { entry_json: string }[];
      return rows.map((r) => JSON.parse(r.entry_json) as WORMEntry);
    });

  all = (): Effect.Effect<WORMEntry[], AuditError> => this.query({});

  latestEntry = (): Effect.Effect<WORMEntry | null, AuditError> =>
    this.withGate("latestEntry", () => {
      const row = this.db
        .prepare(`SELECT entry_json FROM worm_entries ORDER BY chain_index DESC LIMIT 1`)
        .get() as { entry_json: string } | undefined;
      return row ? (JSON.parse(row.entry_json) as WORMEntry) : null;
    });

  close(): void {
    this.db.close();
  }
}
