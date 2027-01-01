/**
 * Shared-store pending executions (SQLite).
 *
 * Consume is one SQL statement — safe across gateway processes that share the DB file.
 * Multi-node managed still needs Postgres with the same predicate (documented in ADR 0014).
 *
 * `node:sqlite` is loaded lazily via createRequire so tsup/esbuild does not rewrite a
 * static `import … from "node:sqlite"` into a bare `sqlite` specifier that breaks
 * Docker/webpack consumers (same pattern as clawql-auth / clawql-audit).
 */

import type { McpRequestContext } from "clawql-core";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveClawqlHome } from "../spec/custom-sources-store.js";
import {
  claimOutcomeUnknownRedrive,
  type PendingExecutionRecord,
  type PendingExecutionStatus,
} from "./pending-execution-types.js";
import { resolvePendingOrgId } from "./pending-org.js";

const DIR_MODE = 0o700;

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
  // Prefer node: protocol; fall back for runtimes that strip the prefix.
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

/** Single conditional consume — zero rows ⇒ refuse. Uses DB `unixepoch('now')*1000` when nowMs omitted. */
export const CONSUME_SQL = `
UPDATE pending_executions
SET status = 'outcome_unknown',
    consumed_at = ?,
    consumed_by = ?,
    last_error = NULL,
    updated_at = ?
WHERE execution_id = ?
  AND status = 'approved'
  AND args_hash = ?
  AND expires_at_ms > ?
  AND org_id = ?
RETURNING execution_id
`.trim();

/**
 * The one open database. Every operation here is synchronous and finishes its statements and
 * transaction before it returns, so the handle is never in use when another home needs a turn.
 */
let cached: { home: string; db: DatabaseSyncInstance } | null = null;

function closeCachedDb(): void {
  const open = cached;
  cached = null;
  try {
    open?.db.close();
  } catch {
    /* The next home must not fail because of this one. */
  }
}

export function pendingSqlitePath(home = resolveClawqlHome()): string {
  return join(home, "pending-executions.sqlite");
}

function isSqliteBusy(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const err = cause as { errcode?: unknown; errstr?: string; message?: string };
  if (typeof err.errcode === "number" && ((err.errcode & 0xff) === 5 || err.errcode === 261)) {
    return true;
  }
  return /database is locked|SQLITE_BUSY/i.test(err.errstr ?? err.message ?? "");
}

function openDb(home: string): DatabaseSyncInstance {
  if (cached?.home === home) return cached.db;
  // A dropped handle stays open until garbage collection, and SQLite then rewrites the old
  // home's files at a moment nobody chose.
  closeCachedDb();
  let last: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return openDbOnce(home);
    } catch (cause) {
      last = cause;
      if (!isSqliteBusy(cause) || attempt === 7) throw cause;
      const waitMs = 25 * (attempt + 1);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
  throw last;
}

function openDbOnce(home: string): DatabaseSyncInstance {
  mkdirSync(home, { recursive: true, mode: DIR_MODE });
  const DatabaseSync = loadDatabaseSync();
  const db = new DatabaseSync(pendingSqlitePath(home));
  try {
    // Busy timeout must be set before journal_mode: WAL setup takes a lock.
    db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS pending_executions (
      execution_id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      args_hash TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      consumed_at TEXT,
      consumed_by TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_executions(status);
  `);
    const cols = db.prepare(`PRAGMA table_info(pending_executions)`).all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === "org_id")) {
      db.exec(`ALTER TABLE pending_executions ADD COLUMN org_id TEXT NOT NULL DEFAULT '';`);
    }
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_pending_org_status ON pending_executions(org_id, status);`
    );
  } catch (cause) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw cause;
  }
  cached = { home, db };
  return db;
}

/** Test helper — close cached handle so a new home can open. */
export function resetPendingSqliteCacheForTests(): void {
  closeCachedDb();
}

function rowToRecord(payloadJson: string): PendingExecutionRecord {
  const raw = JSON.parse(payloadJson) as PendingExecutionRecord;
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

function upsertRecord(
  db: DatabaseSyncInstance,
  record: PendingExecutionRecord,
  orgId: string
): void {
  const expiresAtMs = Date.parse(record.expiresAt);
  const updatedAt = new Date().toISOString();
  const stamped: PendingExecutionRecord = orgId ? { ...record, orgId } : record;
  const payload = JSON.stringify(stamped);
  const existing = db
    .prepare(`SELECT org_id FROM pending_executions WHERE execution_id = ?`)
    .get(stamped.executionId) as { org_id: string } | undefined;
  if (existing && existing.org_id !== orgId) {
    throw new Error(
      `Cross-tenant write refused for pending_executions executionId=${stamped.executionId}`
    );
  }
  db.prepare(
    `
    INSERT INTO pending_executions (
      execution_id, org_id, payload_json, status, args_hash, expires_at_ms,
      consumed_at, consumed_by, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(execution_id) DO UPDATE SET
      payload_json = excluded.payload_json,
      status = excluded.status,
      args_hash = excluded.args_hash,
      expires_at_ms = excluded.expires_at_ms,
      consumed_at = excluded.consumed_at,
      consumed_by = excluded.consumed_by,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `
  ).run(
    stamped.executionId,
    orgId,
    payload,
    stamped.status,
    stamped.argsHash,
    Number.isFinite(expiresAtMs) ? expiresAtMs : 0,
    stamped.consumedAt,
    stamped.consumedBy,
    stamped.lastError,
    updatedAt
  );
}

export const readPendingSqliteEffect = (
  executionId: string,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.try({
    try: () => {
      const scopeOrgId = resolvePendingOrgId({ home, orgId, context });
      const db = openDb(home);
      const row = db
        .prepare(
          `SELECT payload_json FROM pending_executions WHERE execution_id = ? AND org_id = ?`
        )
        .get(executionId, scopeOrgId) as { payload_json: string } | undefined;
      return row ? rowToRecord(row.payload_json) : null;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const writePendingSqliteEffect = (
  record: PendingExecutionRecord,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<string, Error> =>
  Effect.try({
    try: () => {
      const scopeOrgId = resolvePendingOrgId({ home, orgId: orgId ?? record.orgId, context });
      const db = openDb(home);
      upsertRecord(db, record, scopeOrgId);
      return pendingSqlitePath(home);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const updatePendingSqliteStatusEffect = (
  executionId: string,
  patch: {
    readonly status: PendingExecutionStatus;
    readonly approvedAt?: string | null;
    readonly completedAt?: string | null;
    readonly lastError?: string | null;
    readonly consumedAt?: string | null;
    readonly consumedBy?: string | null;
  },
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord, Error> =>
  Effect.gen(function* () {
    const existing = yield* readPendingSqliteEffect(executionId, home, orgId, context);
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
    yield* writePendingSqliteEffect(next, home, orgId, context);
    return next;
  });

export type TryConsumeApprovedInput = {
  readonly argsHash: string;
  readonly consumedBy?: string;
  readonly nowMs?: number;
};

export const tryConsumeApprovedSqliteEffect = (
  executionId: string,
  input: TryConsumeApprovedInput,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.try({
    try: () => {
      const scopeOrgId = resolvePendingOrgId({ home, orgId, context });
      const nowMs = input.nowMs ?? Date.now();
      const consumedAt = new Date(nowMs).toISOString();
      const consumedBy = input.consumedBy?.trim() || `pid:${process.pid}`;
      let last: unknown;
      for (let attempt = 0; attempt < 8; attempt++) {
        const db = openDb(home);
        try {
          db.exec("BEGIN IMMEDIATE");
          const hit = db
            .prepare(CONSUME_SQL)
            .get(
              consumedAt,
              consumedBy,
              consumedAt,
              executionId,
              input.argsHash,
              nowMs,
              scopeOrgId
            ) as { execution_id: string } | undefined;
          if (!hit) {
            db.exec("ROLLBACK");
            return null;
          }
          const row = db
            .prepare(
              `SELECT payload_json FROM pending_executions WHERE execution_id = ? AND org_id = ?`
            )
            .get(executionId, scopeOrgId) as { payload_json: string };
          const existing = rowToRecord(row.payload_json);
          const next: PendingExecutionRecord = {
            ...existing,
            status: "outcome_unknown",
            consumedAt,
            consumedBy,
            lastError: null,
          };
          db.prepare(
            `UPDATE pending_executions SET payload_json = ?, updated_at = ? WHERE execution_id = ? AND org_id = ?`
          ).run(JSON.stringify(next), consumedAt, executionId, scopeOrgId);
          db.exec("COMMIT");
          return next;
        } catch (e) {
          last = e;
          try {
            db.exec("ROLLBACK");
          } catch {
            /* ignore */
          }
          if (!isSqliteBusy(e) || attempt === 7) throw e;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        }
      }
      throw last;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/**
 * Keyed outcome_unknown redrive claim under BEGIN IMMEDIATE (audit 2.18).
 * Read-modify-write without the write lock allows two claimants to both win.
 */
export const tryClaimOutcomeUnknownRedriveSqliteEffect = (
  executionId: string,
  claimedBy: string,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.try({
    try: () => {
      const scopeOrgId = resolvePendingOrgId({ home, orgId, context });
      const db = openDb(home);
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db
          .prepare(
            `SELECT payload_json FROM pending_executions WHERE execution_id = ? AND org_id = ?`
          )
          .get(executionId, scopeOrgId) as { payload_json: string } | undefined;
        if (!row) {
          db.exec("ROLLBACK");
          return null;
        }
        const existing = rowToRecord(row.payload_json);
        const now = new Date().toISOString();
        const next = claimOutcomeUnknownRedrive(existing, claimedBy, now);
        if (!next) {
          db.exec("ROLLBACK");
          return null;
        }
        db.prepare(
          `UPDATE pending_executions SET payload_json = ?, updated_at = ? WHERE execution_id = ? AND org_id = ?`
        ).run(JSON.stringify(next), now, executionId, scopeOrgId);
        db.exec("COMMIT");
        return next;
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw e;
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const listPendingSqliteIdsEffect = (
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<readonly string[], Error> =>
  Effect.try({
    try: () => {
      const scopeOrgId = resolvePendingOrgId({ home, orgId, context });
      const db = openDb(home);
      const rows = db
        .prepare(
          `SELECT execution_id FROM pending_executions WHERE org_id = ? ORDER BY execution_id`
        )
        .all(scopeOrgId) as { execution_id: string }[];
      return rows.map((r) => r.execution_id);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const listSameCallSqliteEffect = (
  argsHash: string,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<readonly PendingExecutionRecord[], Error> =>
  Effect.try({
    try: () => {
      const scopeOrgId = resolvePendingOrgId({ home, orgId, context });
      const rows = openDb(home)
        .prepare(`SELECT payload_json FROM pending_executions WHERE org_id = ? AND args_hash = ?`)
        .all(scopeOrgId, argsHash) as { payload_json: string }[];
      return rows.map((row) => rowToRecord(row.payload_json));
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const deletePendingSqliteEffect = (
  executionId: string,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<void, Error> =>
  Effect.try({
    try: () => {
      const scopeOrgId = resolvePendingOrgId({ home, orgId, context });
      openDb(home)
        .prepare(`DELETE FROM pending_executions WHERE execution_id = ? AND org_id = ?`)
        .run(executionId, scopeOrgId);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
