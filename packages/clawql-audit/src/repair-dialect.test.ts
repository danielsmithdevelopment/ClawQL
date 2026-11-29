import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_GENESIS_PREV_HASH, type WORMEntry } from "./entry.js";
import {
  WORM_DIALECT_FIXED,
  assertNoPostFixMismatches,
  findDialectFixedIndex,
  findPostFixMismatchRows,
  listAssessedMismatchRows,
} from "./repair-dialect.js";

const mk = (
  partial: Partial<WORMEntry> & Pick<WORMEntry, "chainIndex" | "type" | "writtenAt">
): WORMEntry => ({
  id: `id-${partial.chainIndex}`,
  hash: "aa".padEnd(64, "0"),
  prevHash: WORM_GENESIS_PREV_HASH,
  backendAcks: ["local"],
  timestamp: partial.writtenAt,
  sessionId: "s",
  ...partial,
});

describe("repair-dialect T1 chain-index cutoff", () => {
  it("lists assessed rows with type and writtenAt", () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" }),
      mk({ chainIndex: 1, type: "TOOL_CALL_ATTEMPT", writtenAt: "2026-11-27T00:00:00.000Z" }),
    ];
    expect(listAssessedMismatchRows(entries, [1, 0])).toEqual([
      { chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" },
      { chainIndex: 1, type: "TOOL_CALL_ATTEMPT", writtenAt: "2026-11-27T00:00:00.000Z" },
    ]);
  });

  it("finds only mismatches at or after WORM_DIALECT_FIXED index", () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-29T00:00:00.000Z" }),
      mk({
        chainIndex: 1,
        type: WORM_DIALECT_FIXED,
        writtenAt: "2026-11-29T01:00:00.000Z",
      }),
      mk({ chainIndex: 2, type: "AGENT_ACTION", writtenAt: "2026-11-29T02:00:00.000Z" }),
    ];
    expect(findDialectFixedIndex(entries)).toBe(1);
    expect(findPostFixMismatchRows(entries, [0, 2])).toEqual([
      { chainIndex: 2, type: "AGENT_ACTION", writtenAt: "2026-11-29T02:00:00.000Z" },
    ]);
  });

  it("assertNoPostFixMismatches passes for pre-fixed indices only", async () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-29T00:00:00.000Z" }),
      mk({
        chainIndex: 1,
        type: WORM_DIALECT_FIXED,
        writtenAt: "2026-11-29T01:00:00.000Z",
      }),
    ];
    await Effect.runPromise(assertNoPostFixMismatches(entries, [0]));
  });

  it("assertNoPostFixMismatches fails without WORM_DIALECT_FIXED", async () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" }),
    ];
    await expect(
      Effect.runPromise(Effect.flip(assertNoPostFixMismatches(entries, [0])))
    ).resolves.toMatchObject({
      reason: expect.stringMatching(/requires a WORM_DIALECT_FIXED/),
    });
  });

  it("assertNoPostFixMismatches fails when any mismatch is at/after fixed index", async () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" }),
      mk({
        chainIndex: 1,
        type: WORM_DIALECT_FIXED,
        writtenAt: "2026-11-29T01:00:00.000Z",
      }),
      mk({ chainIndex: 2, type: "AGENT_ACTION", writtenAt: "2026-11-29T12:00:00.000Z" }),
    ];
    await expect(
      Effect.runPromise(Effect.flip(assertNoPostFixMismatches(entries, [0, 2])))
    ).resolves.toMatchObject({
      reason: expect.stringMatching(/at\/after WORM_DIALECT_FIXED|Investigate tampering/),
    });
  });

  it("U1: duplicate WORM_DIALECT_FIXED records use the earliest as cutoff", async () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" }),
      mk({
        chainIndex: 1,
        type: WORM_DIALECT_FIXED,
        writtenAt: "2026-11-29T01:00:00.000Z",
      }),
      mk({
        chainIndex: 2,
        type: WORM_DIALECT_FIXED,
        writtenAt: "2026-11-29T01:00:01.000Z",
      }),
      mk({ chainIndex: 3, type: "AGENT_ACTION", writtenAt: "2026-11-29T02:00:00.000Z" }),
    ];
    expect(findDialectFixedIndex(entries)).toBe(1);
    expect(findPostFixMismatchRows(entries, [0, 3])).toEqual([
      { chainIndex: 3, type: "AGENT_ACTION", writtenAt: "2026-11-29T02:00:00.000Z" },
    ]);
    await Effect.runPromise(assertNoPostFixMismatches(entries, [0]));
    await expect(
      Effect.runPromise(Effect.flip(assertNoPostFixMismatches(entries, [0, 2])))
    ).resolves.toMatchObject({
      reason: expect.stringMatching(/at\/after WORM_DIALECT_FIXED|Investigate tampering/),
    });
  });
});
