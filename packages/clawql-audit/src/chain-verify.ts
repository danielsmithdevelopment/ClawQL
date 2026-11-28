/**
 * Chain verification helpers — strict segment verify + assess-broken-era scan.
 */

import { Effect } from "effect";
import {
  WORM_GENESIS_PREV_HASH,
  type ChainVerifyMode,
  type ChainVerifyOptions,
  type ChainVerifyResult,
  type WORMEntry,
} from "./entry.js";
import { recomputeEntryHash } from "./seal.js";
import { formatAtIndex, type ChainMetadata } from "./serialization.js";

export const WORM_HASH_DIALECT_REPAIRED = "WORM_HASH_DIALECT_REPAIRED" as const;

/** Latest repair-marker chainIndex, or null if none. */
export const findRepairSegmentAt = (sorted: readonly WORMEntry[]): number | null => {
  let at: number | null = null;
  for (const e of sorted) {
    if (e.type === WORM_HASH_DIALECT_REPAIRED) at = e.chainIndex;
  }
  return at;
};

export const verifyHashChain = (
  entries: readonly WORMEntry[],
  metadata: ChainMetadata,
  options: ChainVerifyOptions = {}
): Effect.Effect<ChainVerifyResult> =>
  Effect.gen(function* () {
    const mode: ChainVerifyMode = options.mode ?? "strict";
    const sorted = [...entries].sort((a, b) => a.chainIndex - b.chainIndex);
    const repairSegmentAt = findRepairSegmentAt(sorted);
    const verifiedFromIndex = repairSegmentAt ?? 0;
    const mismatchedIndices: number[] = [];

    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i]!;
      if (i === 0) {
        if (entry.chainIndex === 0 && entry.prevHash !== WORM_GENESIS_PREV_HASH) {
          return {
            valid: false,
            invalidAt: entry.chainIndex,
            reason: `Genesis prevHash mismatch at index 0`,
            mode,
            verifiedFromIndex: repairSegmentAt ?? undefined,
            repairSegmentAt: repairSegmentAt ?? undefined,
            mismatchedIndices: mode === "assess-broken-era" ? mismatchedIndices : undefined,
          };
        }
      } else {
        const prev = sorted[i - 1]!;
        if (entry.chainIndex !== prev.chainIndex + 1) {
          return {
            valid: false,
            invalidAt: entry.chainIndex,
            reason: `Gap in chain: expected ${prev.chainIndex + 1}, found ${entry.chainIndex}`,
            mode,
            verifiedFromIndex: repairSegmentAt ?? undefined,
            repairSegmentAt: repairSegmentAt ?? undefined,
            mismatchedIndices: mode === "assess-broken-era" ? mismatchedIndices : undefined,
          };
        }
        if (entry.prevHash !== prev.hash) {
          return {
            valid: false,
            invalidAt: entry.chainIndex,
            reason: `prevHash mismatch at index ${entry.chainIndex}`,
            mode,
            verifiedFromIndex: repairSegmentAt ?? undefined,
            repairSegmentAt: repairSegmentAt ?? undefined,
            mismatchedIndices: mode === "assess-broken-era" ? mismatchedIndices : undefined,
          };
        }
      }

      const inVerifiedSegment = entry.chainIndex >= verifiedFromIndex;
      const version = formatAtIndex(metadata, entry.chainIndex);
      const recomputed = yield* recomputeEntryHash(entry, version);
      if (recomputed !== entry.hash) {
        mismatchedIndices.push(entry.chainIndex);
        if (mode === "strict" && inVerifiedSegment) {
          return {
            valid: false,
            invalidAt: entry.chainIndex,
            reason: `Hash mismatch at index ${entry.chainIndex}: stored ${entry.hash}, computed ${recomputed}`,
            mode,
            verifiedFromIndex: repairSegmentAt ?? undefined,
            repairSegmentAt: repairSegmentAt ?? undefined,
          };
        }
      }
    }

    if (mode === "assess-broken-era") {
      const brokenInCurrent =
        repairSegmentAt === null
          ? mismatchedIndices
          : mismatchedIndices.filter((i) => i >= repairSegmentAt);
      return {
        valid: brokenInCurrent.length === 0,
        mode,
        verifiedFromIndex: repairSegmentAt ?? undefined,
        repairSegmentAt: repairSegmentAt ?? undefined,
        mismatchedIndices,
        reason:
          mismatchedIndices.length === 0
            ? undefined
            : brokenInCurrent.length === 0
              ? `Broken-era mismatches only before repair marker at ${repairSegmentAt}; current segment OK`
              : `Hash mismatches at indices: ${mismatchedIndices.join(", ")}`,
        invalidAt: brokenInCurrent[0],
      };
    }

    return {
      valid: true,
      mode,
      verifiedFromIndex: repairSegmentAt ?? undefined,
      repairSegmentAt: repairSegmentAt ?? undefined,
    };
  });
