/** Appends stay fast with a slow, broken or shared remote store, and with a long log. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WORMEntry } from "./entry.js";
import { MemoryBackend } from "./storage/memory.js";
import { SQLiteBackend } from "./storage/sqlite.js";
import { S3Backend } from "./storage/s3.js";
import { ObjectLockS3Simulator } from "./storage/s3-object-lock-sim.js";
import { createWORMAuditTrailEffect } from "./trail.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const newPath = () => join(mkdtempSync(join(tmpdir(), "worm-load-")), "worm.sqlite");

/** A bucket whose every request goes through `gate` first. */
function newBucket(gate: (key: string) => Promise<void> = async () => undefined) {
  const sim = new ObjectLockS3Simulator();
  sim.ensureBucket("worm", { objectLockEnabled: true });
  return {
    keys: () => [...sim.ensureBucket("worm").objects.keys()],
    versions: () => [...sim.ensureBucket("worm").objects.values()].map((v) => v.length),
    remote: new S3Backend({
      bucket: "worm",
      objectLock: { mode: "COMPLIANCE", retainDays: 1 },
      client: {
        send: async (command) => {
          await gate((command as { input: { Key?: string } }).input.Key ?? "");
          return sim.send(command);
        },
      },
    }),
  };
}

async function newTrail(
  path: string,
  remote: S3Backend,
  merkleBatchSize = 0,
  all?: SQLiteBackend["all"]
) {
  const local = new SQLiteBackend({ path });
  if (all) local.all = all;
  const trail = await Effect.runPromise(
    createWORMAuditTrailEffect({
      local,
      remote,
      merkleBatchSize,
      reconcileIntervalMs: 50,
      retryBackoffMs: 1,
      writeDialectFixedOnBoot: false,
    })
  );
  cleanups.push(() => Effect.runPromise(trail.stop()));
  const append = (id: string) =>
    Effect.runPromise(
      trail.append({
        type: "TOOL_CALL_ATTEMPT",
        timestamp: "2026-12-30T00:00:00.000Z",
        sessionId: "s",
        metadata: { toolName: id },
      })
    );
  const undelivered = async () => (await Effect.runPromise(local.outboxList())).length;
  return { local, trail, append, undelivered };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("WORM with a remote store", () => {
  it("does not wait for a slow store, and delivers every entry", async () => {
    const bucket = newBucket(() => sleep(100));
    const { append, undelivered } = await newTrail(newPath(), bucket.remote);
    const start = performance.now();
    for (let i = 0; i < 30; i += 1) await append(`t${i}`);
    expect(performance.now() - start).toBeLessThan(1_500);
    await vi.waitFor(async () => expect(await undelivered()).toBe(0), 10_000);
    expect(bucket.keys()).toHaveLength(30);
  }, 20_000);

  it("keeps saving while the store is down, and delivers when it is back", async () => {
    const store = { down: true };
    const bucket = newBucket(async () => {
      if (store.down) throw new Error("connect ECONNREFUSED");
    });
    const { append, undelivered } = await newTrail(newPath(), bucket.remote);
    for (let i = 0; i < 20; i += 1) await append(`t${i}`);
    expect(await undelivered()).toBe(20);
    expect(bucket.keys()).toEqual([]);
    store.down = false;
    await vi.waitFor(async () => expect(await undelivered()).toBe(0), 10_000);
    expect(bucket.keys()).toHaveLength(20);
  }, 20_000);

  it("delivers the rest when one entry cannot be delivered", async () => {
    const bucket = newBucket(async (key) => {
      if (key.includes("000000000003/")) throw new Error("refused");
    });
    const { append, undelivered } = await newTrail(newPath(), bucket.remote);
    for (let i = 0; i < 20; i += 1) await append(`t${i}`);
    await vi.waitFor(() => expect(bucket.keys()).toHaveLength(19), 10_000);
    expect(await undelivered()).toBe(1);
  }, 20_000);

  it("lets two processes share one log: each entry is stored once and none is stuck", async () => {
    const bucket = newBucket(() => sleep(Math.random() * 20));
    const path = newPath();
    const [a, b] = [await newTrail(path, bucket.remote), await newTrail(path, bucket.remote)];
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).append(`t${i}`)));
    await vi.waitFor(async () => expect(await a.undelivered()).toBe(0), 10_000);
    expect(bucket.keys()).toHaveLength(40);
    expect(new Set(bucket.versions())).toEqual(new Set([1]));
    expect((await Effect.runPromise(a.trail.verify())).valid).toBe(true);
  }, 30_000);

  it("still refuses a different object at the key of an entry", async () => {
    const { remote } = newBucket();
    const entry = { id: "e", chainIndex: 0, hash: "h", type: "T" } as WORMEntry;
    await Effect.runPromise(remote.write(entry));
    await Effect.runPromise(remote.write(entry));
    await expect(Effect.runPromise(remote.write({ ...entry, hash: "other" }))).rejects.toThrow();
  });
});

describe("WORM with a long log", () => {
  it("does not read the whole log to start, to append, or to build a Merkle root", async () => {
    const path = newPath();
    const { remote } = newBucket();
    const first = await newTrail(path, remote, 5);
    for (let i = 0; i < 12; i += 1) await first.append(`t${i}`);
    const wholeLog = () => Effect.die(new Error("read the whole log"));
    const second = await newTrail(path, remote, 5, wholeLog);
    for (let i = 0; i < 12; i += 1) await second.append(`u${i}`);
    const roots = await Effect.runPromise(second.local.listMerkleRoots());
    expect(roots.at(-1)!.toChainIndex).toBeGreaterThanOrEqual(21);
    expect(roots.at(-1)!.entryCount).toBeLessThan(12);
  });
});

describe("WORM in memory", () => {
  it("still starts without waiting, as synchronous hosts need", () => {
    const start = createWORMAuditTrailEffect({
      local: new MemoryBackend(),
      remote: new MemoryBackend(),
      reconcileIntervalMs: 0,
    });
    expect(() => Effect.runSync(start)).not.toThrow();
  });
});
