/**
 * Chain verification helpers — strict segment verify + assess-broken-era scan.
 *
 * R1: a `WORM_HASH_DIALECT_REPAIRED` marker records `assessedMismatchedIndices`.
 * Strict verify tolerates only those pre-marker mismatches — not every hash
 * failure before the marker. At most one marker per chain.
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

export type RepairMarkerMetadata = {
  readonly reason: string;
  readonly assessedMismatchedIndices: readonly number[];
  readonly assessedAt?: string;
  /** Operator id that ran `clawql worm repair-dialect` (S1). */
  readonly repairedBy?: string;
};

/** Parse assessed mismatch list from a repair marker; null if missing/invalid. */
export const parseAssessedMismatchedIndices = (marker: WORMEntry): number[] | null => {
  const raw = marker.metadata?.assessedMismatchedIndices;
  if (!Array.isArray(raw)) return null;
  const out: number[] = [];
  for (const x of raw) {
    if (typeof x !== "number" || !Number.isInteger(x) || x < 0) return null;
    out.push(x);
  }
  return out;
};

/** All repair markers in chain order. */
export const findRepairMarkers = (sorted: readonly WORMEntry[]): WORMEntry[] =>
  sorted.filter((e) => e.type === WORM_HASH_DIALECT_REPAIRED);

/** Sole repair-marker chainIndex, or null if none. */
export const findRepairSegmentAt = (sorted: readonly WORMEntry[]): number | null => {
  const markers = findRepairMarkers(sorted);
  if (markers.length === 0) return null;
  return markers[0]!.chainIndex;
};

export const verifyHashChain = (
  entries: readonly WORMEntry[],
  metadata: ChainMetadata,
  options: ChainVerifyOptions = {}
): Effect.Effect<ChainVerifyResult> =>
  Effect.gen(function* () {
    const mode: ChainVerifyMode = options.mode ?? "strict";
    const sorted = [...entries].sort((a, b) => a.chainIndex - b.chainIndex);
    const markers = findRepairMarkers(sorted);

    if (markers.length > 1) {
      return {
        valid: false,
        invalidAt: markers[1]!.chainIndex,
        reason: `Multiple WORM_HASH_DIALECT_REPAIRED markers (at most one per chain)`,
        mode,
        mismatchedIndices: mode === "assess-broken-era" ? [] : undefined,
      };
    }

    const marker = markers[0];
    const repairSegmentAt = marker?.chainIndex ?? null;
    let assessedSet: Set<number> | null = null;
    if (marker) {
      const assessed = parseAssessedMismatchedIndices(marker);
      if (assessed === null) {
        return {
          valid: false,
          invalidAt: marker.chainIndex,
          reason: `Repair marker at ${marker.chainIndex} missing valid metadata.assessedMismatchedIndices`,
          mode,
          repairSegmentAt: marker.chainIndex,
          verifiedFromIndex: marker.chainIndex,
        };
      }
      assessedSet = new Set(assessed);
    }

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

      const version = formatAtIndex(metadata, entry.chainIndex);
      const recomputed = yield* recomputeEntryHash(entry, version);
      if (recomputed !== entry.hash) {
        mismatchedIndices.push(entry.chainIndex);
        if (mode === "strict") {
          const tolerated =
            assessedSet !== null &&
            repairSegmentAt !== null &&
            entry.chainIndex < repairSegmentAt &&
            assessedSet.has(entry.chainIndex);
          if (!tolerated) {
            return {
              valid: false,
              invalidAt: entry.chainIndex,
              reason: assessedSet
                ? `Hash mismatch at index ${entry.chainIndex} not on repair marker assessed list (stored ${entry.hash}, computed ${recomputed})`
                : `Hash mismatch at index ${entry.chainIndex}: stored ${entry.hash}, computed ${recomputed}`,
              mode,
              verifiedFromIndex: repairSegmentAt ?? undefined,
              repairSegmentAt: repairSegmentAt ?? undefined,
              mismatchedIndices,
            };
          }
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
      mismatchedIndices: assessedSet ? [...assessedSet].sort((a, b) => a - b) : undefined,
    };
  });
