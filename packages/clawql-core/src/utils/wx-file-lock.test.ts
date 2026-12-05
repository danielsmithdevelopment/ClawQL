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
    // PID 1 is almost never our process; after making the lock old, reclaim by age+dead check.
    // Use a definitely-dead pid (max uint31-ish that isn't us).
    const deadPid = process.pid === 2_147_483_646 ? 2_147_483_645 : 2_147_483_646;
    const fh = await open(lockPath, "wx");
    await fh.writeFile(`${deadPid}\n`);
    await fh.close();
    // Backdate mtime via writing then relying on staleMs: 0 threshold.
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
});
