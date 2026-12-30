/**
 * The sign-in audit log with several real processes writing to one database,
 * and with processes killed at random moments.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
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

describe("sign-in audit log behind a slow writer", () => {
  it("saves the entry when another process writes for longer than one wait", async () => {
    const { env, dbPath } = newHome();
    await withLog(env, (log) => log.append(event("one")));
    const holder = spawn(process.execPath, [
      "-e",
      `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(dbPath)});
       db.exec("BEGIN IMMEDIATE"); console.log("held"); setTimeout(() => db.exec("COMMIT"), 6000);`,
    ]);
    await once(holder.stdout, "data");
    await withLog(env, (log) => log.append(event("two")));
    expect(await savedReasons(env)).toEqual(["one", "two"]);
  }, 40_000);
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
