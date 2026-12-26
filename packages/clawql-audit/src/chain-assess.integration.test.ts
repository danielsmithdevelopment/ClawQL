import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_HASH_DIALECT_REPAIRED } from "./chain-verify.js";
import { WORM_GENESIS_PREV_HASH, type WORMEntry } from "./entry.js";
import { MemoryBackend, WORMAuditTrail, WORM_DIALECT_FIXED } from "./index.js";
import { recomputeEntryHash } from "./seal.js";
import { DEFAULT_CBOR_CHAIN_METADATA } from "./serialization.js";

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

async function sealDialectFixed(prev: WORMEntry | null, chainIndex: number): Promise<WORMEntry> {
  const body: WORMEntry = {
    id: "dialect-fixed",
    hash: "",
    prevHash: prev?.hash ?? WORM_GENESIS_PREV_HASH,
    chainIndex,
    writtenAt: "2026-11-29T01:00:00.000Z",
    backendAcks: ["local", "remote"],
    type: WORM_DIALECT_FIXED,
    timestamp: "2026-11-29T01:00:00.000Z",
    sessionId: "prefix",
    metadata: { reason: "encodeCanonicalCbor_boot", appendedVia: "process" },
  };
  const hash = await Effect.runPromise(
    recomputeEntryHash(body, DEFAULT_CBOR_CHAIN_METADATA.serializationVersion)
  );
  return { ...body, hash };
}

describe("assess-broken-era + repair marker (integration)", () => {
  it("boot writes WORM_DIALECT_FIXED; repair records assessed list + operator", async () => {
    const worm = await WORMAuditTrail.create({
      local: new MemoryBackend(),
      remote: new MemoryBackend(),
      ...trailDefaults,
    });
    const bootRows = await worm.query({});
    expect(bootRows.some((e) => e.type === WORM_DIALECT_FIXED)).toBe(true);
    expect(bootRows[0]?.metadata?.appendedVia).toBe("process");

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
    expect(marker.metadata?.appendedVia).toBe("process");

    const rows = await worm.query({ sessionId: "assess" });
    const all = await worm.query({});
    const strict = await worm.verify(all, { mode: "strict" });
    expect(strict.valid).toBe(true);
    expect(strict.repairSegmentAt).toBe(marker.chainIndex);
    expect(strict.verifiedFromIndex).toBe(marker.chainIndex);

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
    await expect(
      worm.append({
        type: WORM_DIALECT_FIXED,
        timestamp: new Date().toISOString(),
        sessionId: "assess",
      })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/trail boot|WORM_DIALECT_FIXED/),
    });
    void rows;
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

  it("appendRepairMarker refuses mismatches at/after WORM_DIALECT_FIXED (T1)", async () => {
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    const fixed = await sealDialectFixed(null, 0);
    await seedBoth(local, remote, fixed);
    const postTamper: WORMEntry = {
      id: "post-fix-tamper",
      chainIndex: 1,
      hash: "deadbeef".padEnd(64, "0"),
      prevHash: fixed.hash,
      writtenAt: "2026-11-29T02:00:00.000Z",
      backendAcks: ["local", "remote"],
      type: "SESSION_START",
      timestamp: "2026-11-29T02:00:00.000Z",
      sessionId: "postfix",
    };
    await seedBoth(local, remote, postTamper);

    const worm = await WORMAuditTrail.create({
      local,
      remote,
      ...trailDefaults,
    });
    // Boot must not add a second WORM_DIALECT_FIXED
    const all = await worm.query({});
    expect(all.filter((e) => e.type === WORM_DIALECT_FIXED)).toHaveLength(1);

    await expect(
      worm.appendRepairMarker({ operator: "ops-alice", sessionId: "postfix" })
    ).rejects.toMatchObject({
      reason: expect.stringMatching(/at\/after WORM_DIALECT_FIXED|Investigate tampering/),
    });
    await worm.stop();
  });

  it("appendRepairMarker accepts pre-fixed mismatches even with late writtenAt (T1)", async () => {
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    // Broken-era entry written AFTER the fix commit clock — still before FIXED index.
    const preFixedBroken: WORMEntry = {
      id: "pre-fix-era",
      chainIndex: 0,
      hash: "deadbeef".padEnd(64, "0"),
      prevHash: WORM_GENESIS_PREV_HASH,
      writtenAt: "2026-11-29T00:00:00.000Z",
      backendAcks: ["local", "remote"],
      type: "SESSION_START",
      timestamp: "2026-11-29T00:00:00.000Z",
      sessionId: "prefix",
    };
    await seedBoth(local, remote, preFixedBroken);

    const worm = await WORMAuditTrail.create({
      local,
      remote,
      ...trailDefaults,
    });
    // Boot appends WORM_DIALECT_FIXED at index 1
    const all = await worm.query({});
    expect(all.some((e) => e.type === WORM_DIALECT_FIXED && e.chainIndex === 1)).toBe(true);

    const marker = await worm.appendRepairMarker({
      operator: "ops-bob",
      reason: "bun_cbor_collapse",
      sessionId: "prefix",
    });
    expect(marker.metadata?.assessedMismatchedIndices).toEqual([0]);
    expect(marker.metadata?.repairedBy).toBe("ops-bob");

    const strict = await worm.verify(undefined, { mode: "strict" });
    expect(strict.valid).toBe(true);
    expect(strict.repairSegmentAt).toBe(marker.chainIndex);
    await worm.stop();
  });
});
