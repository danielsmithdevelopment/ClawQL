/** Another process holds the WORM database: this process keeps working, and no entry is lost. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import type { WORMEntry } from "../entry.js";
import { SQLiteBackend } from "./sqlite.js";

async function lockFromAnotherProcess(path: string, ms: number) {
  const holder = spawn(process.execPath, [
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(path)});
     db.exec("BEGIN IMMEDIATE"); console.log("held"); setTimeout(() => db.exec("COMMIT"), ${ms});`,
  ]);
  await once(holder.stdout, "data");
  return { released: once(holder, "exit") };
}

const newPath = () => join(mkdtempSync(join(tmpdir(), "worm-no-freeze-")), "worm.sqlite");

const append = (backend: SQLiteBackend, id: string) =>
  backend.appendSealedFromTip((tip) => ({
    id,
    hash: `hash-${id}`,
    prevHash: tip?.hash ?? "genesis",
    chainIndex: tip ? tip.chainIndex + 1 : 0,
    writtenAt: "2026-12-30T00:00:00.000Z",
    type: "TOOL_CALL_ATTEMPT",
    timestamp: "2026-12-30T00:00:00.000Z",
    sessionId: "s",
  }));

const savedIds = async (backend: SQLiteBackend) =>
  (await Effect.runPromise(backend.all())).map((entry: WORMEntry) => entry.id);

describe("SQLite WORM while another process holds the database", () => {
  it("keeps the server answering and saves every entry in order", async () => {
    const path = newPath();
    const backend = new SQLiteBackend({ path });
    await Effect.runPromise(append(backend, "first"));
    const server = createServer((_req, res) => res.end("ok"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const { released } = await lockFromAnotherProcess(path, 6_000);
    const locked = { still: true };
    void released.then(() => (locked.still = false));
    const ids = Array.from({ length: 20 }, (_, i) => `entry-${String(i).padStart(2, "0")}`);
    const appends = Promise.all(ids.map((id) => Effect.runPromise(append(backend, id))));
    const health: number[] = [];
    while (locked.still) {
      const start = performance.now();
      await (await fetch(url)).text();
      health.push(performance.now() - start);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await appends;
    // A wait that blocks this process takes about 5 seconds. A busy machine takes less than 2.
    expect(health.length).toBeGreaterThan(10);
    expect(Math.max(...health)).toBeLessThan(2_000);
    expect(await savedIds(backend)).toEqual(["first", ...ids]);
    server.close();
    backend.close();
  }, 40_000);

  it("fails every waiting append at the limit, and saves the next one", async () => {
    const path = newPath();
    const backend = new SQLiteBackend({ path, waitLimitMs: 700 });
    await Effect.runPromise(append(backend, "first"));
    const { released } = await lockFromAnotherProcess(path, 2_500);
    const start = performance.now();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        Effect.runPromise(append(backend, `late-${i}`).pipe(Effect.result))
      )
    );
    expect(performance.now() - start).toBeLessThan(2_000);
    for (const result of results) {
      expect(Result.isFailure(result) && result.failure.reason).toMatch(/database is locked/);
    }
    await released;
    await Effect.runPromise(append(backend, "after"));
    expect(await savedIds(backend)).toEqual(["first", "after"]);
    backend.close();
  }, 20_000);
});
