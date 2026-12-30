/**
 * Hash-chained append-only auth audit log (WORM) for MCP OAuth / API key events.
 * Default backend: SQLite under CLAWQL_HOME. Hosts inject via {@link createAuthEventSinkFromEnv}.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { Context, Data, Effect, Layer, Schedule } from "effect";

import type { AuthEvent } from "./auth-events.js";

export const AUTH_WORM_GENESIS_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000";

export type AuthWormRecord = {
  seq: number;
  prev_hash: string;
  hash: string;
  event: AuthEvent;
  created_at: string;
};

export type AuthWormVerifyResult = {
  ok: boolean;
  records: number;
  head_hash: string;
  issues: { seq: number; reason: string }[];
};

export class AuthWormError extends Data.TaggedError("AuthWormError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

function canonicalAuthWormBytes(link: Omit<AuthWormRecord, "hash">): Buffer {
  return Buffer.from(
    JSON.stringify({
      seq: link.seq,
      prev_hash: link.prev_hash,
      event: link.event,
      created_at: link.created_at,
    }),
    "utf8"
  );
}

export function hashAuthWormLink(link: Omit<AuthWormRecord, "hash">): string {
  return createHash("sha256").update(canonicalAuthWormBytes(link)).digest("hex");
}

export function sealAuthWormRecord(input: {
  event: AuthEvent;
  seq: number;
  prev_hash: string;
  created_at?: string;
}): AuthWormRecord {
  const created_at = input.created_at ?? new Date().toISOString();
  const link: Omit<AuthWormRecord, "hash"> = {
    seq: input.seq,
    prev_hash: input.prev_hash,
    event: input.event,
    created_at,
  };
  return { ...link, hash: hashAuthWormLink(link) };
}

export function verifyAuthWormChain(records: AuthWormRecord[]): AuthWormVerifyResult {
  const issues: { seq: number; reason: string }[] = [];
  let expectedSeq = 1;
  let prevHash = AUTH_WORM_GENESIS_HASH;
  for (const record of records) {
    if (record.seq !== expectedSeq) {
      issues.push({ seq: record.seq, reason: `expected seq ${expectedSeq}, got ${record.seq}` });
    }
    if (record.prev_hash !== prevHash) {
      issues.push({ seq: record.seq, reason: `prev_hash mismatch at seq ${record.seq}` });
    }
    const recomputed = hashAuthWormLink(record);
    if (record.hash !== recomputed) {
      issues.push({ seq: record.seq, reason: `hash mismatch at seq ${record.seq}` });
    }
    expectedSeq = record.seq + 1;
    prevHash = record.hash;
  }
  return {
    ok: issues.length === 0,
    records: records.length,
    head_hash: records.length ? records[records.length - 1]!.hash : AUTH_WORM_GENESIS_HASH,
    issues,
  };
}

export type AuthWormStoreMode = "sqlite" | "memory" | "off";

export function resolveAuthAuditStoreMode(env: NodeJS.ProcessEnv = process.env): AuthWormStoreMode {
  const raw = env.CLAWQL_AUTH_AUDIT_STORE?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return "off";
  if (raw === "memory") return "memory";
  return "sqlite";
}

export function defaultAuthAuditDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CLAWQL_AUTH_AUDIT_PATH?.trim();
  if (explicit) return expandHome(explicit);
  const home = env.CLAWQL_HOME?.trim() || `${env.HOME ?? ""}/.clawql`;
  return `${home.replace(/\/$/, "")}/auth-audit.db`;
}

function expandHome(p: string): string {
  if (p.startsWith("~/")) {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    return `${home}/${p.slice(2)}`;
  }
  return p;
}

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

export class AuthWormService extends Context.Service<
  AuthWormService,
  {
    readonly append: (event: AuthEvent) => Effect.Effect<AuthWormRecord, AuthWormError>;
    readonly list: (limit?: number) => Effect.Effect<AuthWormRecord[], AuthWormError>;
    readonly verify: () => Effect.Effect<AuthWormVerifyResult, AuthWormError>;
    readonly reset: () => Effect.Effect<void, AuthWormError>;
  }
>()("clawql/AuthWormService") {}

function memoryAuthWormBackend(): Context.Service.Shape<typeof AuthWormService> {
  let records: AuthWormRecord[] = [];
  return AuthWormService.of({
    append: (event) =>
      Effect.sync(() => {
        const prev_hash =
          records.length > 0 ? records[records.length - 1]!.hash : AUTH_WORM_GENESIS_HASH;
        const record = sealAuthWormRecord({
          event,
          seq: records.length + 1,
          prev_hash,
        });
        records = [...records, record];
        return record;
      }),
    list: (limit = 100) =>
      Effect.sync(() => {
        if (limit <= 0) return [];
        return records.slice(-limit);
      }),
    verify: () => Effect.sync(() => verifyAuthWormChain(records)),
    reset: () =>
      Effect.sync(() => {
        records = [];
      }),
  });
}

/**
 * One wait for another process to finish writing. SQLite waits without yielding, so a
 * writer waits several times and lets this process work in between. On a slow disk one
 * wait is not enough: waiting writers get no fixed order. After the last one the failure
 * is reported.
 */
const AUTH_WORM_BUSY_TIMEOUT_MS = 5_000;
const AUTH_WORM_BUSY_ATTEMPTS = 6;

function isSqliteBusy(cause: unknown): boolean {
  const code = (cause as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && (code & 0xff) === 5;
}

type AuthWormHead = { seq: number; last_hash: string };

function sqliteAuthWormBackend(path: string): Context.Service.Shape<typeof AuthWormService> {
  mkdirSync(dirname(path), { recursive: true });
  const DatabaseSync = loadDatabaseSync();
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${AUTH_WORM_BUSY_TIMEOUT_MS}`);

  /**
   * IMMEDIATE takes the write lock before the first read, so no other process
   * can append between reading the head and writing the entry. The body is
   * synchronous: the lock is never held across an await.
   */
  const inWriteTransaction = <A>(body: () => A): A => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* SQLite already rolled back; the first error is the one to report */
      }
      throw cause;
    }
  };

  // In one transaction, so two processes starting on an empty database take turns.
  const createTables = () =>
    inWriteTransaction(() =>
      db.exec(`
    CREATE TABLE IF NOT EXISTS auth_worm_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      seq INTEGER NOT NULL DEFAULT 0,
      last_hash TEXT NOT NULL DEFAULT '${AUTH_WORM_GENESIS_HASH}'
    );
    CREATE TABLE IF NOT EXISTS auth_worm_entries (
      seq INTEGER PRIMARY KEY,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL,
      event_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO auth_worm_meta (id, seq, last_hash) VALUES (1, 0, '${AUTH_WORM_GENESIS_HASH}');
  `)
    );
  for (let attempt = 1; ; attempt += 1) {
    try {
      createTables();
      break;
    } catch (cause) {
      if (!isSqliteBusy(cause) || attempt === AUTH_WORM_BUSY_ATTEMPTS) throw cause;
    }
  }

  /**
   * Earlier versions saved the entry and the head separately. A kill between the
   * two left the head one entry behind, and every later append then collided with
   * that entry. When the entries are ahead, continue from the newest entry.
   *
   * Otherwise the saved head decides. A head that is ahead of the entries, or that
   * names a different hash, means entries were removed or changed. Continuing from
   * the newest entry would hide that from verification.
   */
  const readHead = (): AuthWormHead => {
    const saved = db.prepare("SELECT seq, last_hash FROM auth_worm_meta WHERE id = 1").get() as
      AuthWormHead | undefined;
    const newest = db
      .prepare("SELECT seq, hash AS last_hash FROM auth_worm_entries ORDER BY seq DESC LIMIT 1")
      .get() as AuthWormHead | undefined;
    const head = saved ?? { seq: 0, last_hash: AUTH_WORM_GENESIS_HASH };
    return newest && newest.seq > head.seq ? newest : head;
  };

  const loadAll = (): AuthWormRecord[] => {
    const rows = db
      .prepare(
        "SELECT seq, prev_hash, hash, event_json, created_at FROM auth_worm_entries ORDER BY seq"
      )
      .all() as Array<{
      seq: number;
      prev_hash: string;
      hash: string;
      event_json: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      seq: row.seq,
      prev_hash: row.prev_hash,
      hash: row.hash,
      event: JSON.parse(row.event_json) as AuthEvent,
      created_at: row.created_at,
    }));
  };

  return AuthWormService.of({
    append: (event) =>
      Effect.try({
        try: () =>
          inWriteTransaction(() => {
            const head = readHead();
            const record = sealAuthWormRecord({
              event,
              seq: head.seq + 1,
              prev_hash: head.last_hash,
            });
            db.prepare(
              `INSERT INTO auth_worm_entries (seq, prev_hash, hash, event_json, created_at)
               VALUES (?, ?, ?, ?, ?)`
            ).run(
              record.seq,
              record.prev_hash,
              record.hash,
              JSON.stringify(record.event),
              record.created_at
            );
            db.prepare("UPDATE auth_worm_meta SET seq = ?, last_hash = ? WHERE id = 1").run(
              record.seq,
              record.hash
            );
            return record;
          }),
        catch: (cause) => new AuthWormError({ reason: "append_failed", cause }),
      }).pipe(
        Effect.retry({
          while: (error) => isSqliteBusy(error.cause),
          times: AUTH_WORM_BUSY_ATTEMPTS - 1,
          schedule: Schedule.spaced("20 millis"),
        })
      ),
    list: (limit = 100) =>
      Effect.try({
        try: () => {
          const records = loadAll();
          if (limit <= 0) return [];
          return records.slice(-limit);
        },
        catch: (cause) => new AuthWormError({ reason: "list_failed", cause }),
      }),
    verify: () =>
      Effect.try({
        try: () => verifyAuthWormChain(loadAll()),
        catch: (cause) => new AuthWormError({ reason: "verify_failed", cause }),
      }),
    reset: () =>
      Effect.try({
        try: () =>
          inWriteTransaction(() =>
            db.exec(`
            DELETE FROM auth_worm_entries;
            UPDATE auth_worm_meta SET seq = 0, last_hash = '${AUTH_WORM_GENESIS_HASH}' WHERE id = 1;
          `)
          ),
        catch: (cause) => new AuthWormError({ reason: "reset_failed", cause }),
      }),
  });
}

let defaultLayer: Layer.Layer<AuthWormService> | null = null;
let defaultLayerKey: string | null = null;

export function authWormLayerFromEnv(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<AuthWormService> {
  const mode = resolveAuthAuditStoreMode(env);
  const key =
    mode === "sqlite"
      ? `sqlite:${defaultAuthAuditDbPath(env)}`
      : mode === "memory"
        ? "memory"
        : "off";
  if (defaultLayer && defaultLayerKey === key) return defaultLayer;

  if (mode === "off") {
    defaultLayer = Layer.effect(
      AuthWormService,
      Effect.die(new AuthWormError({ reason: "auth_audit_store_off" }))
    );
    defaultLayerKey = key;
    return defaultLayer;
  }

  const service =
    mode === "memory"
      ? memoryAuthWormBackend()
      : sqliteAuthWormBackend(defaultAuthAuditDbPath(env));
  defaultLayer = Layer.succeed(AuthWormService, service);
  defaultLayerKey = key;
  return defaultLayer;
}

export function authWormLayerForTests(
  mode: AuthWormStoreMode = "memory"
): Layer.Layer<AuthWormService> {
  if (mode === "off") {
    return Layer.effect(
      AuthWormService,
      Effect.die(new AuthWormError({ reason: "auth_audit_store_off" }))
    );
  }
  const service =
    mode === "memory" ? memoryAuthWormBackend() : sqliteAuthWormBackend(defaultAuthAuditDbPath());
  return Layer.succeed(AuthWormService, service);
}

export function resetAuthWormStoreForTests(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, AuthWormError> {
  return Effect.gen(function* () {
    defaultLayer = null;
    defaultLayerKey = null;
    const mode = resolveAuthAuditStoreMode(env);
    if (mode === "off") return;
    const worm = yield* AuthWormService;
    yield* worm.reset();
  }).pipe(Effect.provide(authWormLayerFromEnv(env)));
}

export function listAuthWormRecords(
  limit = 100,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<AuthWormRecord[], AuthWormError> {
  if (resolveAuthAuditStoreMode(env) === "off") return Effect.succeed([]);
  return Effect.gen(function* () {
    const worm = yield* AuthWormService;
    return yield* worm.list(limit);
  }).pipe(Effect.provide(authWormLayerFromEnv(env)));
}

export function verifyAuthWormLog(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<AuthWormVerifyResult, AuthWormError> {
  if (resolveAuthAuditStoreMode(env) === "off") {
    return Effect.succeed({
      ok: true,
      records: 0,
      head_hash: AUTH_WORM_GENESIS_HASH,
      issues: [],
    });
  }
  return Effect.gen(function* () {
    const worm = yield* AuthWormService;
    return yield* worm.verify();
  }).pipe(Effect.provide(authWormLayerFromEnv(env)));
}
