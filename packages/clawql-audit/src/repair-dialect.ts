/**
 * Dialect-repair helpers (S1) — post-fix mismatch refuse for repair markers.
 *
 * A mismatched entry with `writtenAt` at or after {@link WORM_CBOR_DIALECT_FIXED_AT}
 * cannot be excused by a repair marker (post-fix tampering, not Bun CBOR collapse).
 * Since Q2, the server mints `writtenAt` inside the seal, so this check is trustworthy.
 */

import { Effect } from "effect";
import { AuditError } from "./errors.js";
import type { WORMEntry } from "./entry.js";

/**
 * Commit time of `9c7988c0f` (`encodeCanonicalCbor` Bun-safe fix), UTC.
 * Assessed mismatches with `writtenAt >=` this are refused for repair.
 */
export const WORM_CBOR_DIALECT_FIXED_AT = "2026-11-28T19:48:55.000Z";

export type AssessedMismatchRow = {
  readonly chainIndex: number;
  readonly type: string;
  readonly writtenAt: string;
};

/** Rows for assessed mismatch indices (sorted by chainIndex). Missing indices omitted. */
export const listAssessedMismatchRows = (
  entries: readonly WORMEntry[],
  assessedIndices: readonly number[]
): AssessedMismatchRow[] => {
  const byIndex = new Map(entries.map((e) => [e.chainIndex, e] as const));
  const rows: AssessedMismatchRow[] = [];
  for (const idx of [...assessedIndices].sort((a, b) => a - b)) {
    const e = byIndex.get(idx);
    if (!e) continue;
    rows.push({ chainIndex: e.chainIndex, type: e.type, writtenAt: e.writtenAt });
  }
  return rows;
};

/** Mismatch rows whose `writtenAt` is at or after the dialect fix. */
export const findPostFixMismatchRows = (
  entries: readonly WORMEntry[],
  assessedIndices: readonly number[],
  fixedAt: string = WORM_CBOR_DIALECT_FIXED_AT
): AssessedMismatchRow[] =>
  listAssessedMismatchRows(entries, assessedIndices).filter((r) => r.writtenAt >= fixedAt);

/**
 * Fail when any assessed mismatch was written at/after the dialect fix —
 * those cannot be blamed on Bun CBOR collapse.
 */
export const assertNoPostFixMismatches = (
  entries: readonly WORMEntry[],
  assessedIndices: readonly number[],
  fixedAt: string = WORM_CBOR_DIALECT_FIXED_AT
): Effect.Effect<void, AuditError> =>
  Effect.gen(function* () {
    const post = findPostFixMismatchRows(entries, assessedIndices, fixedAt);
    if (post.length === 0) return;
    const detail = post.map((r) => `${r.chainIndex}:${r.type}@${r.writtenAt}`).join(", ");
    return yield* Effect.fail(
      new AuditError({
        reason:
          `Repair marker refuses post-fix mismatches (writtenAt >= ${fixedAt}): ${detail}. ` +
          `Investigate tampering; do not excuse with WORM_HASH_DIALECT_REPAIRED.`,
      })
    );
  });
