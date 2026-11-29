import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { WORM_GENESIS_PREV_HASH, type WORMEntry } from "./entry.js";
import {
  WORM_CBOR_DIALECT_FIXED_AT,
  assertNoPostFixMismatches,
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

describe("repair-dialect S1 post-fix refuse", () => {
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

  it("finds only mismatches at or after dialect fix", () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" }),
      mk({
        chainIndex: 1,
        type: "SESSION_END",
        writtenAt: WORM_CBOR_DIALECT_FIXED_AT,
      }),
      mk({ chainIndex: 2, type: "AGENT_ACTION", writtenAt: "2026-11-29T00:00:00.000Z" }),
    ];
    expect(findPostFixMismatchRows(entries, [0, 1, 2])).toEqual([
      { chainIndex: 1, type: "SESSION_END", writtenAt: WORM_CBOR_DIALECT_FIXED_AT },
      { chainIndex: 2, type: "AGENT_ACTION", writtenAt: "2026-11-29T00:00:00.000Z" },
    ]);
  });

  it("assertNoPostFixMismatches passes for pre-fix only", async () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" }),
    ];
    await Effect.runPromise(assertNoPostFixMismatches(entries, [0]));
  });

  it("assertNoPostFixMismatches fails when any mismatch is post-fix", async () => {
    const entries = [
      mk({ chainIndex: 0, type: "SESSION_START", writtenAt: "2026-11-20T00:00:00.000Z" }),
      mk({ chainIndex: 1, type: "AGENT_ACTION", writtenAt: "2026-11-29T12:00:00.000Z" }),
    ];
    await expect(
      Effect.runPromise(Effect.flip(assertNoPostFixMismatches(entries, [0, 1])))
    ).resolves.toMatchObject({
      reason: expect.stringMatching(/post-fix mismatches|Investigate tampering/),
    });
  });
});
