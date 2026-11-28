import { describe, expect, it } from "vitest";
import { WORM_HASH_DIALECT_REPAIRED } from "./chain-verify.js";
import { MemoryBackend, WORMAuditTrail } from "./index.js";

const trailDefaults = {
  retryMaxAttempts: 2,
  retryBackoffMs: 1,
  reconcileIntervalMs: 0,
  merkleBatchSize: 0,
} as const;

describe("assess-broken-era + repair marker (integration)", () => {
  it("strict verify is valid on a fresh chain; assess reports no mismatches", async () => {
    const worm = await WORMAuditTrail.create({
      local: new MemoryBackend(),
      remote: new MemoryBackend(),
      ...trailDefaults,
    });
    await worm.append({
      type: "SESSION_START",
      timestamp: "2026-11-28T00:00:00.000Z",
      sessionId: "assess",
    });
    await worm.append({
      type: WORM_HASH_DIALECT_REPAIRED,
      timestamp: "2026-11-28T00:00:01.000Z",
      sessionId: "assess",
      metadata: { reason: "bun_cbor_collapse", note: "segment start after upgrade" },
    });
    const rows = await worm.query({ sessionId: "assess" });
    const strict = await worm.verify(rows, { mode: "strict" });
    expect(strict.valid).toBe(true);
    expect(strict.repairSegmentAt).toBe(1);
    expect(strict.verifiedFromIndex).toBe(1);

    const assess = await worm.verify(rows, { mode: "assess-broken-era" });
    expect(assess.valid).toBe(true);
    expect(assess.mismatchedIndices ?? []).toEqual([]);
    await worm.stop();
  });
});
