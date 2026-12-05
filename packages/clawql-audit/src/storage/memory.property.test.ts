/**
 * P13 — Resource caps (WORM in-memory backend).
 *
 * Seeds: `55bc9d868` / `c5f46c36c` (RSS: WORM memory cap).
 *
 * When `maxEntries > 0`, retained entries are the newest N (by chainIndex
 * after sort); the store never exceeds the cap under random appends.
 */
import { Effect } from "effect";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { WORMEntry } from "../entry.js";
import { MemoryBackend, memoryBackendMaxEntriesFromEnv } from "./memory.js";

function entry(i: number): WORMEntry {
  return {
    id: `e-${i}`,
    hash: `h-${i}`,
    prevHash: i === 0 ? "genesis" : `h-${i - 1}`,
    chainIndex: i,
    writtenAt: new Date(i * 1000).toISOString(),
    backendAcks: ["local"],
    type: "TOOL_CALL_ATTEMPT",
    timestamp: new Date(i * 1000).toISOString(),
    sessionId: "sess",
    metadata: { i },
  };
}

describe("P13 MemoryBackend resource cap", () => {
  it("retains at most maxEntries under random append sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: 1, max: 120 }),
        async (max, n) => {
          const backend = new MemoryBackend({ maxEntries: max });
          for (let i = 0; i < n; i++) {
            await Effect.runPromise(backend.write(entry(i)));
          }
          const all = await Effect.runPromise(backend.all());
          expect(all.length).toBeLessThanOrEqual(max);
          const expectedStart = Math.max(0, n - max);
          expect(all.map((e) => e.chainIndex)).toEqual(
            Array.from({ length: all.length }, (_, j) => expectedStart + j)
          );
        }
      ),
      { numRuns: 40 }
    );
  });

  it("env parser: invalid → 10000; 0 → unbounded; positive → that value", () => {
    expect(memoryBackendMaxEntriesFromEnv({})).toBe(10_000);
    expect(memoryBackendMaxEntriesFromEnv({ CLAWQL_WORM_MEMORY_MAX_ENTRIES: "0" })).toBe(0);
    expect(memoryBackendMaxEntriesFromEnv({ CLAWQL_WORM_MEMORY_MAX_ENTRIES: "42" })).toBe(42);
    expect(memoryBackendMaxEntriesFromEnv({ CLAWQL_WORM_MEMORY_MAX_ENTRIES: "-1" })).toBe(10_000);
    expect(memoryBackendMaxEntriesFromEnv({ CLAWQL_WORM_MEMORY_MAX_ENTRIES: "nope" })).toBe(10_000);
  });
});
