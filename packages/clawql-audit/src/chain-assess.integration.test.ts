import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_HASH_DIALECT_REPAIRED } from "./chain-verify.js";
import { WORM_GENESIS_PREV_HASH, type WORMEntry } from "./entry.js";
import { MemoryBackend, WORMAuditTrail } from "./index.js";
import { WORM_CBOR_DIALECT_FIXED_AT } from "./repair-dialect.js";

const trailDefaults = {
  retryMaxAttempts: 2,
  retryBackoffMs: 1,
  reconcileIntervalMs: 0,
  merkleBatchSize: 0,
} as const;

async function seedBoth(
  local: MemoryBackend,
  remote: MemoryBackend,
  entry: WORMEntry
): Promise<void> {
  await Effect.runPromise(local.write(entry));
  await Effect.runPromise(remote.write(entry));
}

describe("assess-broken-era + repair marker (integration)", () => {
  it("appendRepairMarker records assessed list + operator; strict verify passes on a fresh chain", async () => {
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
      operator: "ops-alice",
      reason: "bun_cbor_collapse",
      sessionId: "assess",
    });
    expect(marker.type).toBe(WORM_HASH_DIALECT_REPAIRED);
    expect(marker.metadata?.assessedMismatchedIndices).toEqual([]);
    expect(marker.metadata?.repairedBy).toBe("ops-alice");

    const rows = await worm.query({ sessionId: "assess" });
    const strict = await worm.verify(rows, { mode: "strict" });
    expect(strict.valid).toBe(true);
    expect(strict.repairSegmentAt).toBe(1);
    expect(strict.verifiedFromIndex).toBe(1);

    const assess = await worm.verify(rows, { mode: "assess-broken-era" });
    expect(assess.valid).toBe(true);
    expect(assess.mismatchedIndices ?? []).toEqual([]);

    await expect(
      worm.appendRepairMarker({ operator: "ops-alice", sessionId: "assess" })
    ).rejects.toMatchObject({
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

  it("appendRepairMarker requires operator", async () => {
    const worm = await WORMAuditTrail.create({
      local: new MemoryBackend(),
      remote: new MemoryBackend(),
      ...trailDefaults,
    });
    await expect(
      worm.appendRepairMarker({ operator: "  ", sessionId: "x" } as { operator: string })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/requires operator/),
    });
    await worm.stop();
  });

  it("appendRepairMarker refuses post-fix mismatches (S1)", async () => {
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    const postFixBroken: WORMEntry = {
      id: "post-fix-tamper",
      chainIndex: 0,
      hash: "deadbeef".padEnd(64, "0"),
      prevHash: WORM_GENESIS_PREV_HASH,
      writtenAt: "2026-11-29T00:00:00.000Z",
      backendAcks: ["local", "remote"],
      type: "SESSION_START",
      timestamp: "2026-11-29T00:00:00.000Z",
      sessionId: "postfix",
    };
    expect(postFixBroken.writtenAt >= WORM_CBOR_DIALECT_FIXED_AT).toBe(true);
    await seedBoth(local, remote, postFixBroken);

    const worm = await WORMAuditTrail.create({
      local,
      remote,
      ...trailDefaults,
    });
    await expect(
      worm.appendRepairMarker({ operator: "ops-alice", sessionId: "postfix" })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/post-fix mismatches|Investigate tampering/),
    });
    await worm.stop();
  });

  it("appendRepairMarker accepts pre-fix mismatches on the assessed list (S1)", async () => {
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    const preFixBroken: WORMEntry = {
      id: "pre-fix-era",
      chainIndex: 0,
      hash: "deadbeef".padEnd(64, "0"),
      prevHash: WORM_GENESIS_PREV_HASH,
      writtenAt: "2026-11-25T00:00:00.000Z",
      backendAcks: ["local", "remote"],
      type: "SESSION_START",
      timestamp: "2026-11-25T00:00:00.000Z",
      sessionId: "prefix",
    };
    expect(preFixBroken.writtenAt < WORM_CBOR_DIALECT_FIXED_AT).toBe(true);
    await seedBoth(local, remote, preFixBroken);

    const worm = await WORMAuditTrail.create({
      local,
      remote,
      ...trailDefaults,
    });
    const marker = await worm.appendRepairMarker({
      operator: "ops-bob",
      reason: "bun_cbor_collapse",
      sessionId: "prefix",
    });
    expect(marker.metadata?.assessedMismatchedIndices).toEqual([0]);
    expect(marker.metadata?.repairedBy).toBe("ops-bob");

    const rows = await worm.query({ sessionId: "prefix" });
    const strict = await worm.verify(rows, { mode: "strict" });
    expect(strict.valid).toBe(true);
    expect(strict.repairSegmentAt).toBe(1);
    await worm.stop();
  });
});
