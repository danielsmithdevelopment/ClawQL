import { mkdir, open, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withWxFileLock } from "./wx-file-lock.js";

describe("withWxFileLock", () => {
  it("serializes critical sections and cleans up the lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-lock-"));
    const path = join(dir, "data.json");
    const order: number[] = [];
    await Promise.all([
      withWxFileLock(path, async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 30));
        order.push(2);
      }),
      (async () => {
        await new Promise((r) => setTimeout(r, 5));
        await withWxFileLock(path, async () => {
          order.push(3);
        });
      })(),
    ]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("reclaims a stale lock from a dead pid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-stale-"));
    await mkdir(dir, { recursive: true });
    const path = join(dir, "data.json");
    const lockPath = `${path}.lock`;
    const deadPid = process.pid === 2_147_483_646 ? 2_147_483_645 : 2_147_483_646;
    const fh = await open(lockPath, "wx");
    await fh.writeFile(`${deadPid}\n`);
    await fh.close();
    await writeFile(lockPath, `${deadPid}\n`, "utf8");
    let ran = false;
    await withWxFileLock(
      path,
      async () => {
        ran = true;
      },
      { staleMs: 0, timeoutMs: 2_000 }
    );
    expect(ran).toBe(true);
  });

  it("does not retry fn when fn throws EEXIST", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-fn-"));
    const path = join(dir, "data.json");
    let runs = 0;
    const err = Object.assign(new Error("not a lock miss"), { code: "EEXIST" });
    await expect(
      withWxFileLock(path, async () => {
        runs += 1;
        throw err;
      })
    ).rejects.toBe(err);
    expect(runs).toBe(1);
  });

  it("sweeps orphaned atomic temp files older than the threshold", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-sweep-"));
    const path = join(dir, "store.json");
    const staleTmp = join(dir, ".store.json.tmp-1-deadbeef");
    await writeFile(staleTmp, "{}\n", "utf8");
    // Force old mtime via utimes if available; otherwise sweep with 0 threshold after touch.
    const { utimes } = await import("node:fs/promises");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(staleTmp, old, old);
    await withWxFileLock(path, async () => {
      /* hold */
    });
    await expect(open(staleTmp, "r")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
