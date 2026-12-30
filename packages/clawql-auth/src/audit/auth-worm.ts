/**
 * Hash-chained append-only auth audit log (WORM) for MCP OAuth / API key events.
 * Default backend: SQLite under CLAWQL_HOME. Hosts inject via {@link createAuthEventSinkFromEnv}.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { Context, Data, Deferred, Effect, Layer } from "effect";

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
 * SQLite waits for a lock without yielding, which stops every request on this server.
 * So one try waits only briefly, and the tries are spread out with real pauses.
 */
const AUTH_WORM_BUSY_TIMEOUT_MS = 20;
const AUTH_WORM_BUSY_PAUSE = "25 millis";
/** How long an entry waits for its turn and for other processes before its failure is reported. */
const AUTH_WORM_WAIT_LIMIT_MS = 30_000;
/** How long entries are saved in one go before other requests get a turn. */
const AUTH_WORM_TURN_MS = 10;
/** What may wait is limited. Above this an entry is refused at once and counted. */
const AUTH_WORM_QUEUE_MAX_ENTRIES = 5_000;
const AUTH_WORM_QUEUE_MAX_BYTES = 8 * 1024 * 1024;
/**
 * Anyone can cause these entries, without a valid token. They may fill only part of the queue,
 * and they wait behind sign-ins and account changes, so a flood cannot push those out.
 */
const ENTRIES_WITHOUT_VALID_TOKEN: ReadonlySet<AuthEvent["type"]> = new Set([
  "API_KEY_INVALID",
  "MCP_TOKEN_VALIDATION_FAILED",
]);
const SHARE_WITHOUT_VALID_TOKEN = 0.8;
/** Under constant load the queue never empties, so lost entries are written down at least this often. */
const AUTH_WORM_LOST_REPORT_MS = 60_000;

type AuthWormLimits = {
  readonly waitLimitMs?: number;
  readonly maxQueuedEntries?: number;
  readonly maxQueuedBytes?: number;
};

type AuthWormJob = {
  readonly deadline: number;
  readonly withoutValidToken: boolean;
  readonly bytes: number;
  /** Runs the work and hands over its result. Throws when the database refuses. */
  readonly run: () => void;
  readonly fail: (cause: unknown) => void;
  cancelled: boolean;
};

/** Lets the server handle other requests. */
const giveOthersATurn: Effect.Effect<void> = Effect.callback((resume) => {
  setImmediate(() => resume(Effect.void));
});

function isSqliteBusy(cause: unknown): boolean {
  const code = (cause as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && (code & 0xff) === 5;
}

type AuthWormHead = { seq: number; last_hash: string };

function sqliteAuthWormBackend(
  path: string,
  limits: AuthWormLimits = {}
): Context.Service.Shape<typeof AuthWormService> {
  const waitLimitMs = limits.waitLimitMs ?? AUTH_WORM_WAIT_LIMIT_MS;
  const maxQueuedEntries = limits.maxQueuedEntries ?? AUTH_WORM_QUEUE_MAX_ENTRIES;
  const maxQueuedBytes = limits.maxQueuedBytes ?? AUTH_WORM_QUEUE_MAX_BYTES;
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
  let tablesReady = false;
  const ensureTables = (): void => {
    if (tablesReady) return;
    createTables();
    tablesReady = true;
  };
  try {
    ensureTables();
  } catch (cause) {
    // Another process is writing: the first use creates them. Anything else stops the start.
    if (!isSqliteBusy(cause)) throw cause;
  }

  /** One use at a time, so this process never competes with itself. Each list keeps its order. */
  const jobs: AuthWormJob[] = [];
  const jobsWithoutValidToken: AuthWormJob[] = [];
  let queuedBytes = 0;
  let queuedBytesWithoutValidToken = 0;
  const queued = (): number => jobs.length + jobsWithoutValidToken.length;
  const enqueue = (job: AuthWormJob): void => {
    (job.withoutValidToken ? jobsWithoutValidToken : jobs).push(job);
    queuedBytes += job.bytes;
    if (job.withoutValidToken) queuedBytesWithoutValidToken += job.bytes;
  };
  const isFull = (bytes: number, withoutValidToken: boolean): boolean =>
    queued() >= maxQueuedEntries ||
    queuedBytes + bytes > maxQueuedBytes ||
    (withoutValidToken &&
      (jobsWithoutValidToken.length >= maxQueuedEntries * SHARE_WITHOUT_VALID_TOKEN ||
        queuedBytesWithoutValidToken + bytes > maxQueuedBytes * SHARE_WITHOUT_VALID_TOKEN));
  let draining = false;
  /** Entries that were not saved since the last summary entry. */
  let lost: { count: number; queueFull: number; since: string; reportAt: number } | null = null;

  const countLost = (queueFull: boolean, askedAt: number): void => {
    const since = new Date(askedAt).toISOString();
    lost ??= {
      count: 0,
      queueFull: 0,
      since,
      reportAt: Date.now() + AUTH_WORM_LOST_REPORT_MS,
    };
    if (since < lost.since) lost.since = since;
    lost.count += 1;
    if (queueFull) lost.queueFull += 1;
  };

  /** Set when the summary entry could not be saved either. The next entry brings it back. */
  let summaryFailed = false;
  /** One entry that says how many are missing, so a flood or a long lock stays visible in the log. */
  const lostSummaryJob = (deadline: number): AuthWormJob => {
    const summary = lost!;
    lost = null;
    return {
      deadline,
      withoutValidToken: false,
      bytes: 0,
      cancelled: false,
      run: () => {
        appendNow({
          type: "AUTH_AUDIT_ENTRIES_LOST",
          count: summary.count,
          queueFull: summary.queueFull,
          since: summary.since,
          timestamp: new Date().toISOString(),
        });
        console.error(
          `[clawql-auth-audit] ${summary.count} entries were not saved since ${summary.since}`
        );
      },
      // Counted again, and written after a later entry.
      fail: () => {
        summaryFailed = true;
        lost = {
          count: summary.count + (lost?.count ?? 0),
          queueFull: summary.queueFull + (lost?.queueFull ?? 0),
          since: summary.since,
          reportAt: Date.now() + AUTH_WORM_LOST_REPORT_MS,
        };
      },
    };
  };

  const drain = Effect.gen(function* () {
    summaryFailed = false;
    let turnStartedAt = performance.now();
    while (true) {
      if (queued() === 0 && lost && !summaryFailed) {
        enqueue(lostSummaryJob(Date.now() + waitLimitMs));
      }
      const list = jobs.length > 0 ? jobs : jobsWithoutValidToken;
      const job = list[0];
      if (!job) {
        draining = false;
        return;
      }
      let saved = false;
      if (!job.cancelled) {
        if (Date.now() >= job.deadline) {
          job.fail(new Error(`its turn did not come within ${waitLimitMs / 1000} seconds`));
        } else {
          try {
            ensureTables();
            job.run();
            saved = true;
          } catch (cause) {
            if (isSqliteBusy(cause)) {
              yield* Effect.sleep(AUTH_WORM_BUSY_PAUSE);
              turnStartedAt = performance.now();
              continue;
            }
            job.fail(cause);
          }
        }
      }
      list.shift();
      queuedBytes -= job.bytes;
      if (job.withoutValidToken) queuedBytesWithoutValidToken -= job.bytes;
      if (saved && lost && queued() > 0 && Date.now() >= lost.reportAt) {
        enqueue(lostSummaryJob(Date.now() + waitLimitMs));
      }
      if (performance.now() - turnStartedAt >= AUTH_WORM_TURN_MS) {
        yield* giveOthersATurn;
        turnStartedAt = performance.now();
      }
    }
  });

  const use = <A>(
    reason: string,
    body: () => A,
    entry?: AuthEvent
  ): Effect.Effect<A, AuthWormError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const askedAt = Date.now();
        const bytes = entry ? JSON.stringify(entry).length : 0;
        const withoutValidToken = entry ? ENTRIES_WITHOUT_VALID_TOKEN.has(entry.type) : false;
        if (entry && isFull(bytes, withoutValidToken)) {
          countLost(true, askedAt);
          return yield* Effect.fail(
            new AuthWormError({ reason, cause: new Error("too many entries are waiting") })
          );
        }
        const done = yield* Deferred.make<A, AuthWormError>();
        const job: AuthWormJob = {
          // Counted from the request, so a long queue behind one lock fails together, not one by one.
          deadline: askedAt + waitLimitMs,
          withoutValidToken,
          bytes,
          cancelled: false,
          run: () => {
            const result = body();
            Deferred.doneUnsafe(done, Effect.succeed(result));
          },
          fail: (cause) => {
            if (entry) countLost(false, askedAt);
            Deferred.doneUnsafe(done, Effect.fail(new AuthWormError({ reason, cause })));
          },
        };
        enqueue(job);
        if (!draining) {
          draining = true;
          yield* Effect.forkDetach(drain);
        }
        return yield* restore(Deferred.await(done)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              job.cancelled = true;
            })
          )
        );
      })
    );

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

  const appendNow = (event: AuthEvent): AuthWormRecord =>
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
    });

  return AuthWormService.of({
    append: (event) => use("append_failed", () => appendNow(event), event),
    list: (limit = 100) => use("list_failed", () => (limit <= 0 ? [] : loadAll().slice(-limit))),
    verify: () => use("verify_failed", () => verifyAuthWormChain(loadAll())),
    reset: () =>
      use("reset_failed", () =>
        inWriteTransaction(() =>
          db.exec(`
            DELETE FROM auth_worm_entries;
            UPDATE auth_worm_meta SET seq = 0, last_hash = '${AUTH_WORM_GENESIS_HASH}' WHERE id = 1;
          `)
        )
      ),
  });
}

/** A log at a given path, with its own limits. */
export function authWormLayerForPath(
  path: string,
  limits: AuthWormLimits = {}
): Layer.Layer<AuthWormService> {
  return Layer.succeed(AuthWormService, sqliteAuthWormBackend(path, limits));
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
