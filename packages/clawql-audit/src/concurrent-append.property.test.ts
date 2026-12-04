/**
 * P1 — WORM concurrent append properties (fast-check).
 *
 * N concurrent appenders → contiguous indices, linked prevHash, unique ids,
 * verify passes. Repair marker / FIXED boot stay idempotent under races.
 *
 * Named regression seeds: Q2 (multi-process indices), U1 (FIXED boot).
 * Seed is logged by fast-check on failure; shrinking stays on (default).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { findRepairMarkers, WORM_HASH_DIALECT_REPAIRED } from "./chain-verify.js";
import { WORM_GENESIS_PREV_HASH } from "./entry.js";
import { MemoryBackend, SQLiteBackend, WORM_DIALECT_FIXED, WORMAuditTrail } from "./index.js";

const trailDefaults = {
  retryMaxAttempts: 2,
  retryBackoffMs: 1,
  reconcileIntervalMs: 0,
  merkleBatchSize: 0,
} as const;

const here = dirname(fileURLToPath(import.meta.url));
const mpWorker = join(here, "..", "testdata", "sqlite-mp-append-worker.mjs");
const distIndex = join(here, "..", "dist", "index.js");

function assertLinkedChain(
  entries: { chainIndex: number; id: string; hash: string; prevHash: string }[]
): void {
  const sorted = [...entries].sort((a, b) => a.chainIndex - b.chainIndex);
  expect(sorted.map((e) => e.chainIndex)).toEqual(
    Array.from({ length: sorted.length }, (_, i) => i)
  );
  expect(new Set(sorted.map((e) => e.id)).size).toBe(sorted.length);
  expect(new Set(sorted.map((e) => e.hash)).size).toBe(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    const prev = i === 0 ? WORM_GENESIS_PREV_HASH : sorted[i - 1]!.hash;
    expect(sorted[i]!.prevHash).toBe(prev);
  }
}

describe("P1 WORM concurrent append properties (fast-check)", () => {
  it("N concurrent appenders yield a contiguous, linked, unique, verifiable chain", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 12 }), async (n) => {
        const dir = mkdtempSync(join(tmpdir(), "worm-p1-"));
        try {
          const worm = await WORMAuditTrail.create({
            writeDialectFixedOnBoot: false,
            local: new SQLiteBackend({ path: join(dir, "w.sqlite") }),
            remote: new MemoryBackend(),
            ...trailDefaults,
          });
          const ts = "2026-12-04T12:00:00.000Z";
          await Promise.all(
            Array.from({ length: n }, (_, i) =>
              worm.append({
                type: "SESSION_START",
                timestamp: ts,
                sessionId: `p1-${i}`,
                metadata: { worker: i },
              })
            )
          );
          const all = await worm.query({});
          assertLinkedChain(all);
          expect(all).toHaveLength(n);
          const v = await worm.verify();
          expect(v.valid).toBe(true);
          await worm.stop();
          return true;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 40, verbose: true }
    );
  }, 120_000);

  it("concurrent FIXED boots leave exactly one WORM_DIALECT_FIXED (U1)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (n) => {
        const dir = mkdtempSync(join(tmpdir(), "worm-p1-u1-"));
        try {
          const path = join(dir, "w.sqlite");
          new SQLiteBackend({ path }).close();
          const trails = await Promise.all(
            Array.from({ length: n }, () =>
              WORMAuditTrail.create({
                local: new SQLiteBackend({ path }),
                remote: new MemoryBackend(),
                ...trailDefaults,
              })
            )
          );
          const all = await trails[0]!.query({});
          expect(all.filter((e) => e.type === WORM_DIALECT_FIXED)).toHaveLength(1);
          const v = await trails[0]!.verify();
          expect(v.valid).toBe(true);
          for (const t of trails) await t.stop();
          return true;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 25, verbose: true }
    );
  }, 120_000);

  it("racing appendRepairMarker leaves at most one REPAIRED marker", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 8 }), async (n) => {
        const dir = mkdtempSync(join(tmpdir(), "worm-p1-repair-"));
        try {
          const worm = await WORMAuditTrail.create({
            local: new SQLiteBackend({ path: join(dir, "w.sqlite") }),
            remote: new MemoryBackend(),
            ...trailDefaults,
          });
          await worm.append({
            type: "SESSION_START",
            timestamp: "2026-12-04T12:00:00.000Z",
            sessionId: "p1-repair",
          });
          const results = await Promise.allSettled(
            Array.from({ length: n }, (_, i) =>
              worm.appendRepairMarker({
                operator: `ops-${i}`,
                reason: "p1_race",
                sessionId: "p1-repair",
              })
            )
          );
          const ok = results.filter((r) => r.status === "fulfilled");
          const failed = results.filter((r) => r.status === "rejected");
          // Idempotent under races: exactly one marker lands; losers reject.
          expect(ok).toHaveLength(1);
          expect(failed).toHaveLength(n - 1);
          for (const f of failed) {
            expect(f.status).toBe("rejected");
            expect((f as PromiseRejectedResult).reason).toMatchObject({
              reason: expect.stringMatching(/already has a WORM_HASH_DIALECT_REPAIRED/),
            });
          }
          const all = await worm.query({});
          expect(findRepairMarkers(all)).toHaveLength(1);
          expect(all.filter((e) => e.type === WORM_HASH_DIALECT_REPAIRED)).toHaveLength(1);
          const v = await worm.verify();
          expect(v.valid).toBe(true);
          await worm.stop();
          return true;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 30, verbose: true }
    );
  }, 120_000);
});

describe("P1 regression seeds (Q2 multi-process)", () => {
  beforeAll(() => {
    if (!existsSync(distIndex)) {
      throw new Error(
        `Q2 multi-process seed needs built dist at ${distIndex}. Run: npm run build -w clawql-audit`
      );
    }
  });

  it("Q2: two processes append without chain_index collisions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "worm-p1-q2-"));
    const dbPath = join(dir, "w.sqlite");
    try {
      new SQLiteBackend({ path: dbPath }).close();
      const run = (label: string, count: number) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [mpWorker, dbPath, String(count), label], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          child.stderr?.on("data", (d) => {
            stderr += String(d);
          });
          child.on("close", (code) => resolve({ code, stderr }));
        });
      const [ra, rb] = await Promise.all([run("a", 20), run("b", 20)]);
      expect(ra.code, ra.stderr).toBe(0);
      expect(rb.code, rb.stderr).toBe(0);
      const backend = new SQLiteBackend({ path: dbPath });
      const all = await Effect.runPromise(backend.all());
      assertLinkedChain(all);
      expect(all).toHaveLength(40);
      backend.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
