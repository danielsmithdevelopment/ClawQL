import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_VAULT_LOCK_STALE_MS,
  DEFAULT_VAULT_LOCK_TIMEOUT_MS,
  VAULT_WRITE_LOCK_NAME,
  withVaultWriteLock,
} from "./utils.js";

const utilsUrl = pathToFileURL(fileURLToPath(new URL("./utils.ts", import.meta.url))).href;
const ingestUrl = pathToFileURL(
  fileURLToPath(new URL("../ingest/ingest.ts", import.meta.url))
).href;

describe("vault write lock two-process stale takeover (T29 step 10)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function freshVault(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "clawql-vault-takeover-"));
    dirs.push(dir);
    return dir;
  }

  it("default wait timeout is strictly longer than default stale threshold", () => {
    expect(DEFAULT_VAULT_LOCK_TIMEOUT_MS).toBeGreaterThan(DEFAULT_VAULT_LOCK_STALE_MS);
  });

  it("reclaims .clawql-vault-write.lock when Server 1 is SIGKILLed mid-save so Server 2 saves cleanly", async () => {
    const vault = await freshVault();
    const lockPath = join(vault, VAULT_WRITE_LOCK_NAME);

    // Server 1 acquires the vault write lock, starts saving, and gets SIGKILLed before releasing.
    const server1Code = `
      import { withVaultWriteLock } from ${JSON.stringify(utilsUrl)};
      const vault = process.argv[1];
      await withVaultWriteLock(vault, async () => {
        process.stdout.write("LOCK_HELD\\n");
        await new Promise(() => {});
      });
    `;
    const server1 = spawn(process.execPath, ["--import", "tsx", "-e", server1Code, vault], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let server1Stderr = "";
    server1.stderr?.on("data", (chunk: Buffer) => {
      server1Stderr += chunk.toString("utf8");
    });

    await new Promise<void>((resolve, reject) => {
      let buf = "";
      server1.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("LOCK_HELD")) resolve();
      });
      server1.on("error", reject);
      server1.on("exit", (code, signal) => {
        if (!buf.includes("LOCK_HELD")) {
          reject(
            new Error(
              `server1 exited before holding lock (code=${code}, signal=${signal}): ${server1Stderr}`
            )
          );
        }
      });
    });

    const server1Pid = server1.pid!;
    server1.kill("SIGKILL");
    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        server1.on("exit", (code, signal) => resolve({ code, signal }));
      }
    );
    expect(exitResult.signal).toBe("SIGKILL");

    // Lock file was left behind on disk by the killed Server 1 process.
    const leftover = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; host: string };
    expect(leftover.pid).toBe(server1Pid);

    // Server 2 (separate OS process) takes over the stale lock and completes a real memory ingest + memory.db sync.
    const server2Code = `
      import { executeMemoryIngestCore } from ${JSON.stringify(ingestUrl)};
      const vault = process.argv[1];
      const result = await executeMemoryIngestCore(vault, {
        title: "Server 2 Note After Crash",
        description: "Saved cleanly after Server 1 SIGKILL",
      });
      process.stdout.write(JSON.stringify(result) + "\\n");
    `;
    const server2Out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "-e", server2Code, vault], {
        env: {
          ...process.env,
          CLAWQL_OBSIDIAN_VAULT_PATH: vault,
          CLAWQL_VAULT_LOCK_TIMEOUT_MS: "5000",
          CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY: "1",
          CLAWQL_EMBEDDING_PROVIDER: "off",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`server2 exited ${code}: ${err}`));
      });
    });

    const parsed = JSON.parse(server2Out.trim().split("\n").pop() ?? "{}") as {
      ok?: boolean;
      path?: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.path).toBeTruthy();

    // Note content is durably saved, memory.db exists, and the lock file was cleaned up.
    const noteBody = await readFile(join(vault, parsed.path!), "utf8");
    expect(noteBody).toContain("Saved cleanly after Server 1 SIGKILL");
    await expect(stat(join(vault, "memory.db"))).resolves.toBeTruthy();
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("reclaims an old lock with the SAME hostname and SAME live PID (container restart PID-reuse deadlock)", async () => {
    const vault = await freshVault();
    const lockPath = join(vault, VAULT_WRITE_LOCK_NAME);
    const oneHourAgo = Date.now() - 60 * 60 * 1000;

    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: oneHourAgo })}\n`,
      "utf8"
    );
    const oldTime = new Date(oneHourAgo);
    await utimes(lockPath, oldTime, oldTime);

    let entered = false;
    await withVaultWriteLock(
      vault,
      async () => {
        entered = true;
      },
      { staleMs: 200, timeoutMs: 3_000, pollMs: 20 }
    );

    expect(entered).toBe(true);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("concurrent waiters racing to reclaim a stale lock never delete each other's newly acquired lock", async () => {
    const vault = await freshVault();
    const lockPath = join(vault, VAULT_WRITE_LOCK_NAME);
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
      withVaultWriteLock(
        vault,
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
        { staleMs: 200, timeoutMs: 5_000, pollMs: 10 }
      )
    );

    await Promise.all(waiters);
    expect(completed).toBe(6);
    expect(maxActive).toBe(1);
    expect(lockVanishedWhileHeld).toBe(false);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(`${lockPath}.reclaim.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reclaims a stale lock left by a different host on a shared volume once staleMs elapses", async () => {
    const vault = await freshVault();
    const lockPath = join(vault, VAULT_WRITE_LOCK_NAME);

    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 424242, host: "dead-remote-server.internal", acquiredAt: Date.now() - 60_000 })}\n`,
      "utf8"
    );
    const past = new Date(Date.now() - 60_000);
    await utimes(lockPath, past, past);

    let entered = false;
    await withVaultWriteLock(
      vault,
      async () => {
        entered = true;
      },
      { staleMs: 200, timeoutMs: 3_000, pollMs: 20 }
    );

    expect(entered).toBe(true);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries without overlapping when paused between create and write while another process takes over the empty lock", async () => {
    const vault = await freshVault();
    const lockPath = join(vault, VAULT_WRITE_LOCK_NAME);

    let signalCreated!: () => void;
    const emptyLockCreated = new Promise<void>((resolve) => {
      signalCreated = resolve;
    });
    let signalChildInside!: () => void;
    const childInside = new Promise<void>((resolve) => {
      signalChildInside = resolve;
    });

    const events: string[] = [];
    let stalledOnce = false;

    const proc1 = withVaultWriteLock(
      vault,
      async () => {
        events.push("proc1:start");
        await new Promise((r) => setTimeout(r, 30));
        events.push("proc1:end");
      },
      {
        staleMs: 5_000,
        timeoutMs: 10_000,
        pollMs: 20,
        onAfterCreateBeforeWriteForTests: async () => {
          if (stalledOnce) return;
          stalledOnce = true;
          signalCreated();
          // Remain stalled until the second OS process reclaims the empty lock after 500ms and holds it.
          await childInside;
        },
      }
    );

    await emptyLockCreated;

    // Separate OS process takes over the empty lock once the 500ms grace period passes and holds it for 200ms.
    const proc2Code = `
      import { stat } from "node:fs/promises";
      import { join } from "node:path";
      import { VAULT_WRITE_LOCK_NAME, withVaultWriteLock } from ${JSON.stringify(utilsUrl)};
      const vault = process.argv[1];
      const lockPath = join(vault, VAULT_WRITE_LOCK_NAME);
      await withVaultWriteLock(
        vault,
        async () => {
          const before = await stat(lockPath);
          process.stdout.write("PROC2_INSIDE\\n");
          await new Promise((r) => setTimeout(r, 200));
          const after = await stat(lockPath);
          if (before.ino !== after.ino || before.dev !== after.dev) {
            throw new Error("proc2 lock inode changed while held");
          }
          process.stdout.write("PROC2_DONE\\n");
        },
        { staleMs: 5000, timeoutMs: 10000, pollMs: 20 }
      );
    `;

    const proc2Done = new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "-e", proc2Code, vault], {
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        out += text;
        if (text.includes("PROC2_INSIDE")) {
          events.push("proc2:start");
          signalChildInside();
        }
        if (text.includes("PROC2_DONE")) {
          events.push("proc2:end");
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0 && out.includes("PROC2_DONE")) resolve();
        else reject(new Error(`proc2 exited ${code}: ${err}`));
      });
    });

    await Promise.all([proc1, proc2Done]);
    expect(events).toEqual(["proc2:start", "proc2:end", "proc1:start", "proc1:end"]);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);

  it("does not steal a lock held by a live process even across staleMs via heartbeat", async () => {
    const vault = await freshVault();
    const events: string[] = [];

    const first = withVaultWriteLock(
      vault,
      async () => {
        events.push("first:start");
        await new Promise((r) => setTimeout(r, 450));
        events.push("first:end");
      },
      { staleMs: 250, timeoutMs: 5_000, pollMs: 20, crossHost: true }
    );

    await new Promise((r) => setTimeout(r, 40));

    const second = withVaultWriteLock(
      vault,
      async () => {
        events.push("second:start");
        events.push("second:end");
      },
      { staleMs: 250, timeoutMs: 5_000, pollMs: 20, crossHost: true }
    );

    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });
});
