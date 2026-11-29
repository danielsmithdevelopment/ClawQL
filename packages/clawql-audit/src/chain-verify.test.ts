import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_HASH_DIALECT_REPAIRED, verifyHashChain } from "./chain-verify.js";
import { WORM_GENESIS_PREV_HASH, type WORMEntry } from "./entry.js";
import { DEFAULT_CBOR_CHAIN_METADATA } from "./serialization.js";

const mk = (
  partial: Partial<WORMEntry> & Pick<WORMEntry, "chainIndex" | "hash" | "id" | "type">
): WORMEntry => ({
  prevHash: partial.prevHash ?? WORM_GENESIS_PREV_HASH,
  writtenAt: "2026-01-01T00:00:00.000Z",
  backendAcks: ["local"],
  timestamp: "2026-01-01T00:00:00.000Z",
  sessionId: "s",
  ...partial,
});

describe("verifyHashChain assess-broken-era + R1 marker", () => {
  it("reports mismatches and never claims a broken prefix verified without a marker", async () => {
    const good = await Effect.runPromise(
      verifyHashChain(
        [
          mk({
            id: "a",
            chainIndex: 0,
            hash: "deadbeef".padEnd(64, "0"),
            type: "SESSION_START",
            prevHash: WORM_GENESIS_PREV_HASH,
          }),
        ],
        DEFAULT_CBOR_CHAIN_METADATA,
        { mode: "assess-broken-era" }
      )
    );
    expect(good.valid).toBe(false);
    expect(good.mismatchedIndices).toEqual([0]);
    expect(good.repairSegmentAt).toBeUndefined();
  });

  it("strict mode rejects undeclared pre-marker mismatches (R1)", async () => {
    const broken = mk({
      id: "old",
      chainIndex: 0,
      hash: "aa".padEnd(64, "0"),
      type: "SESSION_START",
      prevHash: WORM_GENESIS_PREV_HASH,
    });
    const marker = mk({
      id: "repair",
      chainIndex: 1,
      hash: "cafebabe".padEnd(64, "0"),
      prevHash: "aa".padEnd(64, "0"),
      type: WORM_HASH_DIALECT_REPAIRED,
      // Declares empty list — index 0 mismatch is NOT tolerated
      metadata: { reason: "bun_cbor_collapse", assessedMismatchedIndices: [] },
    });
    const strict = await Effect.runPromise(
      verifyHashChain([broken, marker], DEFAULT_CBOR_CHAIN_METADATA, { mode: "strict" })
    );
    expect(strict.valid).toBe(false);
    expect(strict.invalidAt).toBe(0);
    expect(strict.reason).toMatch(/not on repair marker assessed list/i);
  });

  it("strict mode tolerates only assessed pre-marker mismatches", async () => {
    // Use real seals via trail for a green path — here assert assessed list gating only:
    // when assessed includes 0, mismatch at 0 is tolerated; marker itself still must match.
    const broken = mk({
      id: "old",
      chainIndex: 0,
      hash: "aa".padEnd(64, "0"),
      type: "SESSION_START",
      prevHash: WORM_GENESIS_PREV_HASH,
    });
    const marker = mk({
      id: "repair",
      chainIndex: 1,
      hash: "bb".padEnd(64, "0"),
      prevHash: "aa".padEnd(64, "0"),
      type: WORM_HASH_DIALECT_REPAIRED,
      metadata: { reason: "bun_cbor_collapse", assessedMismatchedIndices: [0] },
    });
    const assess = await Effect.runPromise(
      verifyHashChain([broken, marker], DEFAULT_CBOR_CHAIN_METADATA, {
        mode: "assess-broken-era",
      })
    );
    expect(assess.repairSegmentAt).toBe(1);
    expect(assess.mismatchedIndices?.includes(0)).toBe(true);
    // Marker synthetic hash also mismatches
    expect(assess.mismatchedIndices?.includes(1)).toBe(true);

    const strict = await Effect.runPromise(
      verifyHashChain([broken, marker], DEFAULT_CBOR_CHAIN_METADATA, { mode: "strict" })
    );
    // Index 0 tolerated; index 1 (marker) still fails
    expect(strict.valid).toBe(false);
    expect(strict.invalidAt).toBe(1);
  });

  it("rejects multiple repair markers", async () => {
    const m1 = mk({
      id: "r1",
      chainIndex: 0,
      hash: "11".padEnd(64, "0"),
      type: WORM_HASH_DIALECT_REPAIRED,
      metadata: { assessedMismatchedIndices: [] },
    });
    const m2 = mk({
      id: "r2",
      chainIndex: 1,
      hash: "22".padEnd(64, "0"),
      prevHash: "11".padEnd(64, "0"),
      type: WORM_HASH_DIALECT_REPAIRED,
      metadata: { assessedMismatchedIndices: [] },
    });
    const r = await Effect.runPromise(
      verifyHashChain([m1, m2], DEFAULT_CBOR_CHAIN_METADATA, { mode: "strict" })
    );
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/Multiple WORM_HASH_DIALECT_REPAIRED/i);
  });
});
