/**
 * P1 — WORM concurrent append properties (fast-check).
 *
 * N concurrent appenders across K trail instances on one SQLite file → contiguous
 * indices, linked prevHash, unique ids, verify passes. Repair marker / FIXED boot
 * stay idempotent under races (rejectIfExistsOfType / returnExistingOfType under
 * BEGIN IMMEDIATE).
 *
 * Merkle batching: these properties use merkleBatchSize: 0. Production defaults
 * to 100; with multiple instances each tracking its own lastRootToIndex, overlapping
 * root ranges are possible. Only one instance should seal Merkle batches for a
 * shared SQLite file until that is designed.
 *
 * Named regression seeds: Q2 (multi-process trail append), U1 (FIXED boot).
 * Seed is logged by fast-check on failure; shrinking stays on (default).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
const mpWorker = join(here, "..", "testdata", "sqlite-mp-trail-append-worker.mjs");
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
  it("N concurrent appenders across K trails yield a contiguous, linked, unique, verifiable chain", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 4, max: 20 }),
        fc.integer({ min: 2, max: 4 }),
        fc.array(fc.integer({ min: 0, max: 8 }), { minLength: 4, maxLength: 20 }),
        async (n, kRaw, delays) => {
          const dir = mkdtempSync(join(tmpdir(), "worm-p1-"));
          const dbPath = join(dir, "w.sqlite");
          const k = Math.min(kRaw, n);
          const trails: WORMAuditTrail[] = [];
          let verifier: WORMAuditTrail | null = null;
          try {
            for (let i = 0; i < k; i++) {
              trails.push(
                await WORMAuditTrail.create({
                  writeDialectFixedOnBoot: false,
                  local: new SQLiteBackend({ path: dbPath }),
                  remote: new MemoryBackend(),
                  ...trailDefaults,
                })
              );
            }
            const ts = "2026-12-04T12:00:00.000Z";
            const jitter = delays.length ? delays : [0];
            const tasks = Array.from({ length: n }, (_, i) => {
              const delayMs = jitter[i % jitter.length] ?? 0;
              const t = trails[i % trails.length]!;
              return (async () => {
                if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
                await t.append({
                  type: "SESSION_START",
                  timestamp: ts,
                  sessionId: `p1-${i}`,
                  metadata: { worker: i },
                });
              })();
            });
            await Promise.all(tasks);
            const all = await trails[0]!.query({});
            assertLinkedChain(all);
            expect(all).toHaveLength(n);
            // Verify from a fresh instance (separate in-process lock).
            verifier = await WORMAuditTrail.create({
              writeDialectFixedOnBoot: false,
              local: new SQLiteBackend({ path: dbPath }),
              remote: new MemoryBackend(),
              ...trailDefaults,
            });
            const v = await verifier.verify();
            expect(v.valid).toBe(true);
            return true;
          } finally {
            await Promise.all(trails.map((t) => t.stop()));
            if (verifier) await verifier.stop();
            rmSync(dir, { recursive: true, force: true });
          }
        }
      ),
      { numRuns: 40, verbose: true }
    );
  }, 120_000);

  it("concurrent FIXED boots leave exactly one WORM_DIALECT_FIXED (U1)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (n) => {
        const dir = mkdtempSync(join(tmpdir(), "worm-p1-u1-"));
        const trails: WORMAuditTrail[] = [];
        try {
          const path = join(dir, "w.sqlite");
          new SQLiteBackend({ path }).close();
          trails.push(
            ...(await Promise.all(
              Array.from({ length: n }, () =>
                WORMAuditTrail.create({
                  local: new SQLiteBackend({ path }),
                  remote: new MemoryBackend(),
                  ...trailDefaults,
                })
              )
            ))
          );
          const all = await trails[0]!.query({});
          expect(all.filter((e) => e.type === WORM_DIALECT_FIXED)).toHaveLength(1);
          const v = await trails[0]!.verify();
          expect(v.valid).toBe(true);
          return true;
        } finally {
          await Promise.all(trails.map((t) => t.stop()));
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 25, verbose: true }
    );
  }, 120_000);

  it("racing appendRepairMarker across K trails leaves at most one REPAIRED marker", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 8 }),
        fc.integer({ min: 2, max: 4 }),
        async (n, kRaw) => {
          const dir = mkdtempSync(join(tmpdir(), "worm-p1-repair-"));
          const dbPath = join(dir, "w.sqlite");
          const trails: WORMAuditTrail[] = [];
          try {
            const k = Math.min(kRaw, n);
            for (let i = 0; i < k; i++) {
              trails.push(
                await WORMAuditTrail.create({
                  local: new SQLiteBackend({ path: dbPath }),
                  remote: new MemoryBackend(),
                  ...trailDefaults,
                })
              );
            }
            await trails[0]!.append({
              type: "SESSION_START",
              timestamp: "2026-12-04T12:00:00.000Z",
              sessionId: "p1-repair",
            });
            const results = await Promise.allSettled(
              Array.from({ length: n }, (_, i) =>
                trails[i % trails.length]!.appendRepairMarker({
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
                _tag: "AuditError",
              });
            }
            const all = await trails[0]!.query({});
            expect(findRepairMarkers(all)).toHaveLength(1);
            expect(all.filter((e) => e.type === WORM_HASH_DIALECT_REPAIRED)).toHaveLength(1);
            const v = await trails[0]!.verify();
            expect(v.valid).toBe(true);
            return true;
          } finally {
            await Promise.all(trails.map((t) => t.stop()));
            rmSync(dir, { recursive: true, force: true });
          }
        }
      ),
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

  it("Q2: two processes append via WORMAuditTrail without chain_index collisions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "worm-p1-q2-"));
    const dbPath = join(dir, "w.sqlite");
    try {
      new SQLiteBackend({ path: dbPath }).close();
      const startAtMs = Date.now() + 300;
      const run = (label: string, count: number) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(
            process.execPath,
            [mpWorker, dbPath, String(count), label, String(startAtMs)],
            {
              stdio: ["ignore", "pipe", "pipe"],
            }
          );
          let stderr = "";
          child.stderr?.on("data", (d) => {
            stderr += String(d);
          });
          child.on("close", (code) => resolve({ code, stderr }));
        });
      const [ra, rb] = await Promise.all([run("a", 20), run("b", 20)]);
      expect(ra.code, ra.stderr).toBe(0);
      expect(rb.code, rb.stderr).toBe(0);
      const verifier = await WORMAuditTrail.create({
        writeDialectFixedOnBoot: false,
        local: new SQLiteBackend({ path: dbPath }),
        remote: new MemoryBackend(),
        ...trailDefaults,
      });
      const all = await verifier.query({});
      assertLinkedChain(all);
      expect(all).toHaveLength(40);
      const v = await verifier.verify();
      expect(v.valid).toBe(true);
      await verifier.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
