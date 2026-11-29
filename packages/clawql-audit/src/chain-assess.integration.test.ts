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
  it("appendRepairMarker records assessed list; strict verify passes on a fresh chain", async () => {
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
    const marker = await worm.appendRepairMarker({
      reason: "bun_cbor_collapse",
      sessionId: "assess",
    });
    expect(marker.type).toBe(WORM_HASH_DIALECT_REPAIRED);
    expect(marker.metadata?.assessedMismatchedIndices).toEqual([]);

    const rows = await worm.query({ sessionId: "assess" });
    const strict = await worm.verify(rows, { mode: "strict" });
    expect(strict.valid).toBe(true);
    expect(strict.repairSegmentAt).toBe(1);
    expect(strict.verifiedFromIndex).toBe(1);

    const assess = await worm.verify(rows, { mode: "assess-broken-era" });
    expect(assess.valid).toBe(true);
    expect(assess.mismatchedIndices ?? []).toEqual([]);

    await expect(worm.appendRepairMarker({ sessionId: "assess" })).rejects.toMatchObject({
      reason: expect.stringMatching(/already has a WORM_HASH_DIALECT_REPAIRED/),
    });
    await expect(
      worm.append({
        type: WORM_HASH_DIALECT_REPAIRED,
        timestamp: new Date().toISOString(),
        sessionId: "assess",
        metadata: { assessedMismatchedIndices: [] },
      })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/operator CLI|appendRepairMarker/),
    });
    await worm.stop();
  });
});
