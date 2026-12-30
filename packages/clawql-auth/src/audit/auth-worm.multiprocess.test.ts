/**
 * The sign-in audit log with several real processes writing to one database,
 * and with processes killed at random moments.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Result } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  appendFromManyProcesses,
  appendWithRandomKills,
} from "../../../../scripts/testing/audit-append/run.mjs";
import type { AuthEvent } from "./auth-events.js";
import { createAuthEventSinkFromEnv } from "./auth-worm-sink.js";
import {
  AUTH_WORM_GENESIS_HASH,
  AuthWormService,
  authWormLayerForPath,
  authWormLayerFromEnv,
  sealAuthWormRecord,
} from "./auth-worm.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite"
) as typeof import("node:sqlite");

const script = fileURLToPath(
  new URL("../../testdata/auth-audit-append-worker.ts", import.meta.url)
);

const event = (reason: string): AuthEvent => ({
  type: "MCP_TOKEN_VALIDATION_FAILED",
  reason,
  timestamp: "2026-12-30T00:00:00.000Z",
});

function newHome() {
  const home = mkdtempSync(join(tmpdir(), "clawql-auth-audit-mp-"));
  const env = { CLAWQL_HOME: home, CLAWQL_AUTH_AUDIT_STORE: "sqlite", CLAWQL_AUTH_AUDIT_PATH: "" };
  return { env, dbPath: join(home, "auth-audit.db") };
}

const withLog = <A>(
  env: Record<string, string>,
  use: (log: typeof AuthWormService.Service) => Effect.Effect<A, unknown>
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* AuthWormService);
    }).pipe(Effect.provide(authWormLayerFromEnv(env)))
  );

const savedReasons = async (env: Record<string, string>) =>
  (await withLog(env, (log) => log.list(1_000_000))).map((r) =>
    "reason" in r.event ? r.event.reason : ""
  );

const lostEntries = async (env: Record<string, string>) =>
  (await withLog(env, (log) => log.list(1_000_000)))
    .map((r) => r.event)
    .filter((e) => e.type === "AUTH_AUDIT_ENTRIES_LOST");

/** Entries as stored, so a test can prove that none of them changed. */
const storedRows = (dbPath: string) => {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare("SELECT * FROM auth_worm_entries ORDER BY seq").all();
  } finally {
    db.close();
  }
};

const sql = (dbPath: string, statement: string, ...params: (string | number)[]) => {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(statement).run(...params);
  } finally {
    db.close();
  }
};

/** What a kill between the entry and the head update left behind before both were one transaction. */
function insertWithoutHead(dbPath: string, seq: number, prev_hash: string, reason: string) {
  const r = sealAuthWormRecord({ event: event(reason), seq, prev_hash });
  sql(
    dbPath,
    "INSERT INTO auth_worm_entries (seq, prev_hash, hash, event_json, created_at) VALUES (?, ?, ?, ?, ?)",
    r.seq,
    r.prev_hash,
    r.hash,
    JSON.stringify(r.event),
    r.created_at
  );
}

describe("sign-in audit log with several processes", () => {
  it("saves every entry when processes start together on an empty database", async () => {
    const { env } = newHome();
    const { saved, failed } = await appendFromManyProcesses({
      script,
      env,
      workers: 6,
      perWorker: 40,
    });
    expect(failed).toEqual([]);
    expect((await savedReasons(env)).sort()).toEqual([...saved].sort());
    expect(saved).toHaveLength(240);
    expect(await withLog(env, (log) => log.verify())).toMatchObject({ ok: true, records: 240 });
  }, 120_000);

  it("keeps every reported entry, and keeps accepting new ones, when processes are killed", async () => {
    const { env } = newHome();
    const { saved, failed } = await appendWithRandomKills({ script, env, workers: 4, kills: 25 });
    expect(failed).toEqual([]);
    const stored = await savedReasons(env);
    expect(new Set(stored).size).toBe(stored.length);
    expect(saved.filter((id) => !stored.includes(id))).toEqual([]);

    await withLog(env, (log) => log.append(event("after-kills")));
    expect(await withLog(env, (log) => log.verify())).toMatchObject({
      ok: true,
      records: stored.length + 1,
    });
  }, 180_000);
});

/** Another process that keeps the log locked for `ms`. Resolves once it holds the lock. */
async function lockFromAnotherProcess(dbPath: string, ms: number) {
  const holder = spawn(process.execPath, [
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(dbPath)});
     db.exec("BEGIN IMMEDIATE"); console.log("held"); setTimeout(() => db.exec("COMMIT"), ${ms});`,
  ]);
  await once(holder.stdout, "data");
  return { released: once(holder, "exit") };
}

describe("sign-in audit log while another process holds it", () => {
  it("keeps the server answering, lets people in, and saves every entry in order", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("first")));
    const sink = createAuthEventSinkFromEnv(env);
    const server = createServer((req, res) => {
      const reason = req.url!.slice(1);
      const work = reason === "health" ? Promise.resolve() : Effect.runPromise(sink(event(reason)));
      void work.then(() => res.end("ok"));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const timed = async (path: string) => {
      const start = performance.now();
      await (await fetch(`http://127.0.0.1:${port}/${path}`)).text();
      return performance.now() - start;
    };
    const { released } = await lockFromAnotherProcess(dbPath, 6_000);

    const names = Array.from({ length: 20 }, (_, i) => `sign-in-${String(i).padStart(2, "0")}`);
    const signIns: Promise<number>[] = [];
    for (const name of names) {
      signIns.push(timed(name));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const health: number[] = [];
    const locked = { still: true };
    void released.then(() => (locked.still = false));
    while (locked.still) {
      health.push(await timed("health"));
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(health.length).toBeGreaterThan(50);
    expect(Math.max(...health)).toBeLessThan(500);
    // Nobody waits for the whole six seconds to be let in.
    expect(Math.max(...(await Promise.all(signIns)))).toBeLessThan(4_000);

    await withLog(env, (log) => log.append(event("last")));
    expect(await savedReasons(env)).toEqual(["first", ...names, "last"]);
    expect((await withLog(env, (log) => log.verify())).ok).toBe(true);
    server.close();
  }, 40_000);

  it("reports the entries when the lock outlasts the limit, all at that limit", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("first")));
    const layer = authWormLayerForPath(dbPath, { waitLimitMs: 700 });
    const { released } = await lockFromAnotherProcess(dbPath, 2_500);
    const start = performance.now();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        Effect.runPromise(
          Effect.gen(function* () {
            return yield* (yield* AuthWormService).append(event(`late-${i}`));
          }).pipe(Effect.provide(layer), Effect.result)
        )
      )
    );
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(results.every((result) => Result.isFailure(result))).toBe(true);
    await released;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* AuthWormService).append(event("after"));
      }).pipe(Effect.provide(layer))
    );
    await vi.waitFor(async () => expect(await lostEntries(env)).toMatchObject([{ count: 10 }]));
    expect((await savedReasons(env)).filter(Boolean)).toEqual(["first", "after"]);
    expect((await withLog(env, (log) => log.verify())).ok).toBe(true);
  }, 20_000);

  /** Adds entries behind a lock and measures how long other requests wait meanwhile. */
  async function flood(input: {
    entries: number;
    lockMs: number;
    limits?: { waitLimitMs: number };
  }) {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("first")));
    const layer = authWormLayerForPath(dbPath, input.limits);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = createServer((_req, res) => res.end("ok"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      const { released } = await lockFromAnotherProcess(dbPath, input.lockMs);
      const adding = Array.from({ length: input.entries }, (_, i) =>
        Effect.runPromise(
          Effect.gen(function* () {
            return yield* (yield* AuthWormService).append(event(`entry-${i}`));
          }).pipe(Effect.provide(layer), Effect.result)
        )
      );
      const work = { done: false };
      const results = Promise.all(adding).then((all) => {
        work.done = true;
        return all.filter(Result.isSuccess).length;
      });
      let slowest = 0;
      // The first request also waits for the loop above, which is the test's own work.
      await (await fetch(`http://127.0.0.1:${port}/`)).text();
      while (!work.done) {
        const start = performance.now();
        await (await fetch(`http://127.0.0.1:${port}/`)).text();
        slowest = Math.max(slowest, performance.now() - start);
      }
      const saved = await results;
      await released;
      return { env, layer, saved, slowest };
    } finally {
      errors.mockRestore();
      server.close();
    }
  }

  it("answers other requests while 2,000 waiting entries are saved", async () => {
    const { env, saved, slowest } = await flood({ entries: 2_000, lockMs: 1_000 });
    expect(saved).toBe(2_000);
    expect(slowest).toBeLessThan(500);
    expect(await savedReasons(env)).toEqual([
      "first",
      ...Array.from({ length: 2_000 }, (_, i) => `entry-${i}`),
    ]);
  }, 60_000);

  it("refuses entries above the limit and says in the log how many are missing", async () => {
    const { env, saved, slowest } = await flood({ entries: 20_000, lockMs: 1_000 });
    expect(saved).toBe(4_000);
    expect(slowest).toBeLessThan(500);
    await vi.waitFor(async () =>
      expect(await lostEntries(env)).toMatchObject([{ count: 16_000, queueFull: 16_000 }])
    );
    expect(await withLog(env, (log) => log.verify())).toMatchObject({ ok: true, records: 4_002 });
  }, 90_000);

  it("does not try late entries again once the limit has passed", async () => {
    const { env, layer, saved, slowest } = await flood({
      entries: 20_000,
      lockMs: 6_000,
      limits: { waitLimitMs: 2_000 },
    });
    expect(saved).toBe(0);
    expect(slowest).toBeLessThan(500);
    await vi.waitFor(
      async () => {
        // The first summary can fail behind the same lock. A later entry brings it back.
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* (yield* AuthWormService).append(event("after"));
          }).pipe(Effect.provide(layer))
        );
        expect(await lostEntries(env)).toMatchObject([{ count: 20_000, queueFull: 16_000 }]);
      },
      { timeout: 10_000, interval: 200 }
    );
  }, 60_000);

  it("saves a sign-in during a flood, before the entries of the flood", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("first")));
    const layer = authWormLayerForPath(dbPath);
    const append = (entry: AuthEvent) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* AuthWormService).append(entry);
        }).pipe(Effect.provide(layer), Effect.result)
      );
    const { released } = await lockFromAnotherProcess(dbPath, 1_000);
    const flood = Array.from({ length: 8_000 }, (_, i) => append(event(`bad-${i}`)));
    const signIn = append({
      type: "MCP_TOKEN_ISSUED",
      clientId: "real",
      grantType: "authorization_code",
      scope: [],
      expiresAt: "2026-12-30T01:00:00.000Z",
      timestamp: "2026-12-30T00:00:00.000Z",
    });
    const saved = await signIn;
    expect(Result.isSuccess(saved) && saved.success.seq).toBe(2);
    expect((await Promise.all(flood)).filter(Result.isSuccess)).toHaveLength(4_000);
    await released;
  }, 60_000);

  it("saves many entries in each turn, so that a flood without a lock loses none", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("first")));
    const layer = authWormLayerForPath(dbPath);
    const working = { now: true };
    // A server under load: every turn of the event loop has other work to do.
    const otherWork = (async () => {
      while (working.now) {
        const until = performance.now() + 2;
        while (performance.now() < until);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const results: Promise<Result.Result<unknown, unknown>>[] = [];
    for (let second = 0; second < 30; second += 1) {
      for (let i = 0; i < 200; i += 1) {
        results.push(
          Effect.runPromise(
            Effect.gen(function* () {
              return yield* (yield* AuthWormService).append(event(`bad-${second}-${i}`));
            }).pipe(Effect.provide(layer), Effect.result)
          )
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const saved = (await Promise.all(results)).filter(Result.isSuccess);
    working.now = false;
    await otherWork;
    expect(saved).toHaveLength(6_000);
  }, 60_000);

  it("dates the summary from the first lost request, not from when it was given up", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("first")));
    const layer = authWormLayerForPath(dbPath, { waitLimitMs: 1_000 });
    const { released } = await lockFromAnotherProcess(dbPath, 1_500);
    const askedAt = Date.now();
    await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* AuthWormService).append(event("late"));
      }).pipe(Effect.provide(layer), Effect.result)
    );
    await released;
    await vi.waitFor(async () => {
      const [summary] = await lostEntries(env);
      expect(summary).toBeDefined();
      expect(Date.parse((summary as { since: string }).since) - askedAt).toBeLessThan(200);
    });
  }, 20_000);

  it("limits the waiting entries by size too", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("first")));
    const layer = authWormLayerForPath(dbPath, { maxQueuedBytes: 6_000 });
    const { released } = await lockFromAnotherProcess(dbPath, 500);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            return yield* (yield* AuthWormService).append(event("x".repeat(1_000)));
          }).pipe(Effect.provide(layer), Effect.result)
        )
      )
    );
    await released;
    expect(results.filter(Result.isSuccess)).toHaveLength(4);
    await vi.waitFor(async () => expect(await lostEntries(env)).toMatchObject([{ count: 6 }]));
  }, 20_000);
});

describe("sign-in audit log left behind by an earlier version", () => {
  it("continues a log that a kill had blocked, without changing its entries", async () => {
    const { env, dbPath } = newHome();
    const first = await withLog(env, (log) => log.append(event("one")));
    insertWithoutHead(dbPath, 2, first.hash, "two");
    const before = storedRows(dbPath);

    const third = await withLog(env, (log) => log.append(event("three")));
    expect(third.seq).toBe(3);
    expect(storedRows(dbPath).slice(0, 2)).toEqual(before);
    expect(await savedReasons(env)).toEqual(["one", "two", "three"]);
    expect(await withLog(env, (log) => log.verify())).toMatchObject({ ok: true, records: 3 });
  });

  it("continues a log blocked at its very first entry", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.verify());
    insertWithoutHead(dbPath, 1, AUTH_WORM_GENESIS_HASH, "one");
    await withLog(env, (log) => log.append(event("two")));
    expect(await savedReasons(env)).toEqual(["one", "two"]);
    expect(await withLog(env, (log) => log.verify())).toMatchObject({ ok: true, records: 2 });
  });

  it("still fails the check after an entry was edited, and after the newest was removed", async () => {
    const edited = newHome();
    const removed = newHome();
    for (const { env } of [edited, removed]) {
      for (const reason of ["one", "two", "three"]) {
        await withLog(env, (log) => log.append(event(reason)));
      }
    }
    sql(
      edited.dbPath,
      "UPDATE auth_worm_entries SET event_json = ? WHERE seq = 2",
      JSON.stringify(event("changed"))
    );
    sql(removed.dbPath, "DELETE FROM auth_worm_entries WHERE seq = 3");
    for (const { env } of [edited, removed]) {
      await withLog(env, (log) => log.append(event("four")));
      await withLog(env, (log) => log.append(event("five")));
      expect((await withLog(env, (log) => log.verify())).ok).toBe(false);
    }
  });
});

describe("sign-in audit entry that cannot be saved", () => {
  it("fails the append and prints an error from the sink", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("one")));
    sql(
      dbPath,
      "CREATE TRIGGER no_more BEFORE INSERT ON auth_worm_entries BEGIN SELECT RAISE(ABORT, 'disk refused'); END"
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(withLog(env, (log) => log.append(event("two")))).rejects.toMatchObject({
        reason: "append_failed",
      });
      await Effect.runPromiseExit(createAuthEventSinkFromEnv(env)(event("three")));
      const printed = errors.mock.calls.flat().join("\n");
      expect(printed).toContain("MCP_TOKEN_VALIDATION_FAILED");
      expect(printed).toContain("disk refused");
    } finally {
      errors.mockRestore();
    }
    expect(await savedReasons(env)).toEqual(["one"]);
  });
});
