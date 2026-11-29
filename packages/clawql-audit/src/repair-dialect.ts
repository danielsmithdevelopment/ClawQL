/**
 * Dialect-repair helpers (S1/T1) — chain-index cutoff via `WORM_DIALECT_FIXED`.
 *
 * On first boot with the fixed encoder the server appends `WORM_DIALECT_FIXED`.
 * Assessed mismatches **before** that record are broken-era (Bun CBOR collapse).
 * Any mismatch **at or after** that record is post-fix tampering and must not
 * be excused by a repair marker. Clock-based cutoffs are wrong: deployments keep
 * writing broken-era entries until they pull the fixed image.
 */

import { Effect } from "effect";
import { AuditError } from "./errors.js";
import type { WORMEntry } from "./entry.js";

/** Server-written marker: fixed encoder is live on this chain from this index. */
export const WORM_DIALECT_FIXED = "WORM_DIALECT_FIXED" as const;

export type AssessedMismatchRow = {
  readonly chainIndex: number;
  readonly type: string;
  readonly writtenAt: string;
};

/** All `WORM_DIALECT_FIXED` records in chain order. */
export const findDialectFixedEntries = (entries: readonly WORMEntry[]): WORMEntry[] =>
  [...entries]
    .filter((e) => e.type === WORM_DIALECT_FIXED)
    .sort((a, b) => a.chainIndex - b.chainIndex);

/** chainIndex of the sole dialect-fixed record, or null if none. */
export const findDialectFixedIndex = (entries: readonly WORMEntry[]): number | null => {
  const fixed = findDialectFixedEntries(entries);
  if (fixed.length === 0) return null;
  return fixed[0]!.chainIndex;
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

/**
 * Mismatch rows at or after the `WORM_DIALECT_FIXED` chain index (post-fix tampering).
 * Empty when no dialect-fixed record exists (caller should refuse separately).
 */
export const findPostFixMismatchRows = (
  entries: readonly WORMEntry[],
  assessedIndices: readonly number[]
): AssessedMismatchRow[] => {
  const fixedAt = findDialectFixedIndex(entries);
  if (fixedAt === null) return [];
  return listAssessedMismatchRows(entries, assessedIndices).filter((r) => r.chainIndex >= fixedAt);
};

/**
 * Fail when the chain lacks `WORM_DIALECT_FIXED`, or any assessed mismatch is at/after it.
 */
export const assertNoPostFixMismatches = (
  entries: readonly WORMEntry[],
  assessedIndices: readonly number[]
): Effect.Effect<void, AuditError> =>
  Effect.gen(function* () {
    const fixed = findDialectFixedEntries(entries);
    if (fixed.length === 0) {
      return yield* Effect.fail(
        new AuditError({
          reason:
            "Repair marker requires a WORM_DIALECT_FIXED record on the chain " +
            "(boot the fixed encoder once so the server can write it)",
        })
      );
    }
    if (fixed.length > 1) {
      return yield* Effect.fail(
        new AuditError({
          reason: "Chain has multiple WORM_DIALECT_FIXED records (at most one)",
        })
      );
    }
    const fixedAt = fixed[0]!.chainIndex;
    const post = findPostFixMismatchRows(entries, assessedIndices);
    if (post.length === 0) return;
    const detail = post.map((r) => `${r.chainIndex}:${r.type}@${r.writtenAt}`).join(", ");
    return yield* Effect.fail(
      new AuditError({
        reason:
          `Repair marker refuses mismatches at/after WORM_DIALECT_FIXED (index ${fixedAt}): ${detail}. ` +
          `Investigate tampering; do not excuse with WORM_HASH_DIALECT_REPAIRED.`,
      })
    );
  });
