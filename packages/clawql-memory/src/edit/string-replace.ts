/**
 * Claude-trained string-replace contract for vault notes:
 * `old_string` must match exactly once.
 */

import { Effect } from "effect";

export type StringReplaceErrorCode =
  "old_string_empty" | "no_match" | "multiple_matches" | "expected_hash_mismatch";

export type StringReplaceOk = {
  readonly ok: true;
  readonly next: string;
  readonly matchCount: 1;
};

export type StringReplaceErr = {
  readonly ok: false;
  readonly code: StringReplaceErrorCode;
  readonly matchCount: number;
  readonly error: string;
};

export type StringReplaceResult = StringReplaceOk | StringReplaceErr;

/** Count non-overlapping occurrences of `needle` in `haystack`. */
export function countExactOccurrencesEffect(
  haystack: string,
  needle: string
): Effect.Effect<number> {
  return Effect.sync(() => {
    if (!needle) return 0;
    let count = 0;
    let from = 0;
    while (from <= haystack.length) {
      const i = haystack.indexOf(needle, from);
      if (i === -1) break;
      count++;
      from = i + needle.length;
    }
    return count;
  });
}

/**
 * Apply Claude-style string replace. Exact single match required.
 */
export function applyExactStringReplaceEffect(
  content: string,
  oldString: string,
  newString: string
): Effect.Effect<StringReplaceResult> {
  return Effect.gen(function* () {
    if (!oldString) {
      return {
        ok: false as const,
        code: "old_string_empty" as const,
        matchCount: 0,
        error: "old_string must be non-empty",
      };
    }
    const matchCount = yield* countExactOccurrencesEffect(content, oldString);
    if (matchCount === 0) {
      return {
        ok: false as const,
        code: "no_match" as const,
        matchCount: 0,
        error: "old_string matched 0 times (exact match required)",
      };
    }
    if (matchCount > 1) {
      return {
        ok: false as const,
        code: "multiple_matches" as const,
        matchCount,
        error: `old_string matched ${matchCount} times (exact match required once)`,
      };
    }
    const idx = content.indexOf(oldString);
    const next = content.slice(0, idx) + newString + content.slice(idx + oldString.length);
    return { ok: true as const, next, matchCount: 1 as const };
  });
}

/** Promise façade. */
export async function applyExactStringReplace(
  content: string,
  oldString: string,
  newString: string
): Promise<StringReplaceResult> {
  return Effect.runPromise(applyExactStringReplaceEffect(content, oldString, newString));
}
