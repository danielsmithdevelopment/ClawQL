/**
 * P13 — Resource caps (MCP audit ring buffer).
 *
 * Seeds: `55bc9d868` (RSS caps family) / audit ring trim behavior.
 *
 * Appends never leave the buffer longer than `max`; dropped count equals
 * overflow; remaining entries are the newest N.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createAuditRingBuffer } from "./ring-buffer.js";

describe("P13 audit ring buffer resource cap", () => {
  it("buffer length ≤ max under random appends; newest N retained", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), fc.integer({ min: 1, max: 150 }),         (max, n) => {
          const ring = createAuditRingBuffer(() => max);
          const ids: string[] = [];
          let totalDropped = 0;
          for (let i = 0; i < n; i++) {
            const r = ring.append({
              ts: new Date(i * 1000).toISOString(),
              category: "test",
              action: `a${i}`,
              summary: `s${i}`,
            });
            ids.push(r.entry.hash);
            totalDropped += r.dropped;
            expect(r.total).toBeLessThanOrEqual(max);
          }
          const listed = ring.list(max + 10);
          expect(listed.entries.length).toBeLessThanOrEqual(max);
          expect(listed.total).toBe(Math.min(n, max));
          expect(listed.maxEntries).toBe(max);
          // Newest N hashes match the last N appends.
          const expected = ids.slice(-Math.min(n, max));
          expect(listed.entries.map((e) => e.hash)).toEqual(expected);
          expect(totalDropped).toBe(Math.max(0, n - max));
        }),
      { numRuns: 50 }
    );
  });
});
