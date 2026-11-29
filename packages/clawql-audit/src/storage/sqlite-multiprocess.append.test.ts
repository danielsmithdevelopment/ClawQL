/**
 * Q2: two OS processes append to one SQLite file under BEGIN IMMEDIATE tip+insert.
 * U1: two OS processes boot trails on one CLAWQL_HOME — at most one WORM_DIALECT_FIXED.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { MemoryBackend, WORM_DIALECT_FIXED, WORMAuditTrail } from "../index.js";
import { SQLiteBackend } from "./sqlite.js";

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, "..", "..", "testdata", "sqlite-mp-append-worker.mjs");
const bootWorker = join(here, "..", "..", "testdata", "sqlite-mp-dialect-boot-worker.mjs");
const distIndex = join(here, "..", "..", "dist", "index.js");

function runWorker(
  dbPath: string,
  count: number,
  label: string
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [worker, dbPath, String(count), label], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function runBootWorker(
  home: string
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bootWorker, home], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.on("close", (code) => resolve({ code, stderr, stdout }));
  });
}

describe("SQLite multi-process append (BEGIN IMMEDIATE)", () => {
  beforeAll(() => {
    if (!existsSync(distIndex)) {
      throw new Error(
        `U1 boot worker needs built dist at ${distIndex}. Run: npm run build -w clawql-audit`
      );
    }
  });

  it("two processes append without chain_index collisions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "worm-mp-"));
    const dbPath = join(dir, "w.sqlite");
    try {
      const seed = new SQLiteBackend({ path: dbPath });
      seed.close();

      const [ra, rb] = await Promise.all([runWorker(dbPath, 30, "a"), runWorker(dbPath, 30, "b")]);
      expect(ra.code, ra.stderr).toBe(0);
      expect(rb.code, rb.stderr).toBe(0);

      const backend = new SQLiteBackend({ path: dbPath });
      const all = await Effect.runPromise(backend.all());
      expect(all).toHaveLength(60);
      const indices = all.map((e) => e.chainIndex).sort((x, y) => x - y);
      expect(indices).toEqual(Array.from({ length: 60 }, (_, i) => i));
      backend.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("WORMAuditTrail appendSealedFromTip path keeps a valid chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "worm-trail-mp-"));
    try {
      const worm = await WORMAuditTrail.create({
        writeDialectFixedOnBoot: false,
        local: new SQLiteBackend({ path: join(dir, "t.sqlite") }),
        remote: new MemoryBackend(),
        retryMaxAttempts: 2,
        retryBackoffMs: 1,
        reconcileIntervalMs: 0,
        merkleBatchSize: 0,
      });
      for (let i = 0; i < 5; i++) {
        await worm.append({
          type: "SESSION_START",
          timestamp: new Date().toISOString(),
          sessionId: "q2",
        });
      }
      const v = await worm.verify();
      expect(v.valid).toBe(true);
      await worm.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("U1: two processes boot on a fresh CLAWQL_HOME write at most one WORM_DIALECT_FIXED", async () => {
    const home = mkdtempSync(join(tmpdir(), "worm-u1-home-"));
    try {
      const [ra, rb] = await Promise.all([runBootWorker(home), runBootWorker(home)]);
      expect(ra.code, ra.stderr).toBe(0);
      expect(rb.code, rb.stderr).toBe(0);
      expect(ra.stdout.trim()).toBe("ok");
      expect(rb.stdout.trim()).toBe("ok");

      const backend = new SQLiteBackend({
        path: join(home, "worm", "clawql-worm.sqlite"),
      });
      const all = await Effect.runPromise(backend.all());
      const fixed = all.filter((e) => e.type === WORM_DIALECT_FIXED);
      expect(fixed).toHaveLength(1);
      expect(fixed[0]!.chainIndex).toBe(0);
      backend.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);
});
