import { access, mkdir, mkdtemp, open, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_WX_LOCK_STALE_MS,
  DEFAULT_WX_LOCK_TIMEOUT_MS,
  withWxFileLock,
} from "./wx-file-lock.js";

describe("withWxFileLock", () => {
  it("default wait timeout is strictly longer than default stale threshold", () => {
    expect(DEFAULT_WX_LOCK_TIMEOUT_MS).toBeGreaterThan(DEFAULT_WX_LOCK_STALE_MS);
  });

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

  it("reclaims an old lock with the SAME hostname and SAME live PID when heartbeat is stale", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-pid-reuse-"));
    const path = join(dir, "data.json");
    const lockPath = `${path}.lock`;
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: oneHourAgo })}\n`,
      "utf8"
    );
    const oldTime = new Date(oneHourAgo);
    await utimes(lockPath, oldTime, oldTime);

    let ran = false;
    await withWxFileLock(
      path,
      async () => {
        ran = true;
      },
      { staleMs: 200, timeoutMs: 3_000 }
    );
    expect(ran).toBe(true);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a live holder's lock alive past staleMs via active heartbeat", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-heartbeat-"));
    const path = join(dir, "data.json");
    const events: string[] = [];

    const first = withWxFileLock(
      path,
      async () => {
        events.push("first:start");
        await new Promise((r) => setTimeout(r, 450));
        events.push("first:end");
      },
      { staleMs: 200, timeoutMs: 4_000 }
    );

    await new Promise((r) => setTimeout(r, 30));

    const second = withWxFileLock(
      path,
      async () => {
        events.push("second:start");
        events.push("second:end");
      },
      { staleMs: 200, timeoutMs: 4_000 }
    );

    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });

  it("concurrent waiters racing to reclaim a stale lock never delete each other's new lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-race-reclaim-"));
    const path = join(dir, "data.json");
    const lockPath = `${path}.lock`;
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: oneHourAgo })}\n`,
      "utf8"
    );
    const oldTime = new Date(oneHourAgo);
    await utimes(lockPath, oldTime, oldTime);

    let active = 0;
    let maxActive = 0;
    let completed = 0;
    let lockVanishedWhileHeld = false;

    const waiters = Array.from({ length: 6 }, () =>
      withWxFileLock(
        path,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          const before = await stat(lockPath).catch(() => null);
          await new Promise((r) => setTimeout(r, 40));
          const after = await stat(lockPath).catch(() => null);
          if (!before || !after || before.ino !== after.ino) {
            lockVanishedWhileHeld = true;
          }
          completed += 1;
          active -= 1;
        },
        { staleMs: 200, timeoutMs: 5_000 }
      )
    );

    await Promise.all(waiters);
    expect(completed).toBe(6);
    expect(maxActive).toBe(1);
    expect(lockVanishedWhileHeld).toBe(false);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(`${lockPath}.reclaim.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries without overlapping when paused between create and write while another waiter takes over the empty lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-wx-empty-stall-"));
    const path = join(dir, "data.json");
    const lockPath = `${path}.lock`;

    let signalCreated!: () => void;
    const emptyLockCreated = new Promise<void>((resolve) => {
      signalCreated = resolve;
    });
    let signalWinnerInside!: () => void;
    const winnerInside = new Promise<void>((resolve) => {
      signalWinnerInside = resolve;
    });

    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    let stalledOnce = false;
    let winnerLockUnchanged = false;

    const waiter1 = withWxFileLock(
      path,
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push("waiter1:start");
        await new Promise((r) => setTimeout(r, 30));
        events.push("waiter1:end");
        active -= 1;
      },
      {
        staleMs: 5_000,
        timeoutMs: 10_000,
        onAfterCreateBeforeWriteForTests: async () => {
          if (stalledOnce) return;
          stalledOnce = true;
          signalCreated();
          // Remain stalled until waiter2 reclaims the empty lock after 500ms and enters its critical section.
          await winnerInside;
        },
      }
    );

    await emptyLockCreated;

    const waiter2 = withWxFileLock(
      path,
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push("waiter2:start");
        const before = await stat(lockPath);
        // Release waiter1 RIGHT WHILE waiter2 holds the lock to prove waiter1 detects inode mismatch and backs off.
        signalWinnerInside();
        await new Promise((r) => setTimeout(r, 150));
        const after = await stat(lockPath);
        winnerLockUnchanged = before.ino === after.ino && before.dev === after.dev;
        events.push("waiter2:end");
        active -= 1;
      },
      { staleMs: 5_000, timeoutMs: 10_000 }
    );

    await Promise.all([waiter1, waiter2]);
    expect(maxActive).toBe(1);
    expect(winnerLockUnchanged).toBe(true);
    expect(events).toEqual(["waiter2:start", "waiter2:end", "waiter1:start", "waiter1:end"]);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  }, 15_000);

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
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(staleTmp, old, old);
    await withWxFileLock(path, async () => {
      /* hold */
    });
    await expect(open(staleTmp, "r")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
