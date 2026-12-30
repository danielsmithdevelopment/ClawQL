/** Who waits for the remote copy, what a kill leaves behind, and what an operator can see. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Result } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWormTrailConfigFromEnvEffect } from "./env-config.js";
import { AuditError } from "./errors.js";
import { S3Backend } from "./storage/s3.js";
import { ObjectLockS3Simulator } from "./storage/s3-object-lock-sim.js";
import { SQLiteBackend } from "./storage/sqlite.js";
import { createWORMAuditTrailEffect } from "./trail.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function newTrail(options: { waitForRemote: boolean; gate: () => Promise<void> }) {
  const sim = new ObjectLockS3Simulator();
  sim.ensureBucket("worm", { objectLockEnabled: true });
  const local = new SQLiteBackend({
    path: join(mkdtempSync(join(tmpdir(), "worm-status-")), "worm.sqlite"),
  });
  const trail = await Effect.runPromise(
    createWORMAuditTrailEffect({
      local,
      remote: new S3Backend({
        bucket: "worm",
        objectLock: { mode: "COMPLIANCE", retainDays: 1 },
        client: {
          send: async (command) => {
            await options.gate();
            return sim.send(command);
          },
        },
      }),
      waitForRemote: options.waitForRemote,
      merkleBatchSize: 0,
      reconcileIntervalMs: 50,
      retryMaxAttempts: 2,
      retryBackoffMs: 1,
      writeDialectFixedOnBoot: false,
    })
  );
  cleanups.push(() => Effect.runPromise(trail.stop()));
  return {
    delivered: () => sim.ensureBucket("worm").objects.size,
    status: () => Effect.runPromise(trail.uploadStatus()),
    append: () =>
      Effect.runPromise(
        trail.append({
          type: "TOOL_CALL_ATTEMPT",
          timestamp: "2026-12-30T00:00:00.000Z",
          sessionId: "s",
          metadata: {},
        })
      ),
  };
}

describe("waiting for the remote copy", () => {
  it("has the copy before the append returns when the trail waits, and not otherwise", async () => {
    for (const waitForRemote of [true, false]) {
      const { append, delivered } = await newTrail({ waitForRemote, gate: () => sleep(150) });
      const entry = await append();
      expect(delivered()).toBe(waitForRemote ? 1 : 0);
      expect(entry.backendAcks).toEqual(waitForRemote ? ["local", "remote"] : ["local"]);
    }
  });

  it("does not claim a remote copy that failed", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { append } = await newTrail({
      waitForRemote: true,
      gate: () => Promise.reject(new Error("down")),
    });
    expect((await append()).backendAcks).toEqual(["local"]);
  });

  it("always waits in the regulated profile, and is a setting elsewhere", async () => {
    const env = (extra: Record<string, string>) => ({
      CLAWQL_HOME: mkdtempSync(join(tmpdir(), "worm-env-")),
      CLAWQL_WORM_REMOTE: "s3",
      CLAWQL_WORM_S3_BUCKET: "worm",
      ...extra,
    });
    const waits = async (extra: Record<string, string>) =>
      (await Effect.runPromise(createWormTrailConfigFromEnvEffect(env(extra))))?.waitForRemote;
    expect(await waits({})).toBe(false);
    expect(await waits({ CLAWQL_WORM_REMOTE_WAIT: "1" })).toBe(true);
    expect(await waits({ CLAWQL_TIER: "regulated" })).toBe(true);
    const refused = await Effect.runPromise(
      createWormTrailConfigFromEnvEffect(
        env({ CLAWQL_TIER: "regulated", CLAWQL_WORM_REMOTE_WAIT: "0" })
      ).pipe(Effect.result)
    );
    expect(Result.isFailure(refused) && refused.failure).toBeInstanceOf(AuditError);
  });
});

describe("remote copy that is behind", () => {
  it("shows how much waits, since when and why, prints it once, and clears it afterwards", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((line) => lines.push(String(line)) > 0);
    const store = { down: true };
    const { append, status } = await newTrail({
      waitForRemote: false,
      gate: async () => {
        if (store.down) throw new Error("connection refused");
      },
    });
    for (let i = 0; i < 5; i += 1) await append();
    await vi.waitFor(async () => {
      expect(await status()).toMatchObject({
        waiting: 5,
        oldestAt: expect.stringMatching(/^2\d{3}-/),
        lastFailure: { reason: expect.stringContaining("connection refused") },
      });
    });
    await sleep(300);
    expect(lines.filter((line) => line.includes("upload to the remote store failed"))).toHaveLength(
      1
    );
    store.down = false;
    await vi.waitFor(async () =>
      expect(await status()).toEqual({ waiting: 0, oldestAt: null, lastFailure: null })
    );
    expect(lines.join("")).toContain("work again");
  });
});

describe("process killed before the upload", () => {
  it("delivers every saved entry after a restart", async () => {
    const stored = new Set<string>();
    const bucket = { stuck: true };
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (bucket.stuck) return;
        stored.add(req.url!.split("?")[0]!);
        res.end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const env = {
      ...process.env,
      CLAWQL_HOME: mkdtempSync(join(tmpdir(), "worm-kill-")),
      CLAWQL_WORM_ENABLED: "1",
      CLAWQL_WORM_LOCAL: "sqlite",
      CLAWQL_WORM_REMOTE: "s3",
      CLAWQL_WORM_S3_BUCKET: "worm",
      CLAWQL_WORM_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      CLAWQL_WORM_S3_FORCE_PATH_STYLE: "1",
      CLAWQL_WORM_S3_ACCESS_KEY_ID: "test",
      CLAWQL_WORM_S3_SECRET_ACCESS_KEY: "test",
      CLAWQL_TIER: "",
    };
    const start = async (count: number) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("../testdata/worm-append-worker.ts", import.meta.url)),
        ],
        { env: { ...env, COUNT: String(count) }, stdio: ["ignore", "pipe", "ignore"] }
      );
      cleanups.push(() => child.kill("SIGKILL"));
      await once(child.stdout, "data");
      return child;
    };
    const first = await start(20);
    first.kill("SIGKILL");
    await once(first, "exit");
    expect(stored.size).toBe(0);

    bucket.stuck = false;
    await start(0);
    // The 20 entries and the marker the trail writes at its first start.
    await vi.waitFor(() => expect(stored.size).toBe(21), 15_000);
  }, 40_000);
});
