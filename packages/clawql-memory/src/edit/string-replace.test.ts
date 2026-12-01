import { describe, expect, it } from "vitest";
import { applyExactStringReplace, countExactOccurrencesEffect } from "./string-replace.js";
import { Effect } from "effect";

describe("applyExactStringReplace", () => {
  it("replaces a unique match", async () => {
    const r = await applyExactStringReplace("alpha beta gamma", "beta", "BETA");
    expect(r).toEqual({ ok: true, next: "alpha BETA gamma", matchCount: 1 });
  });

  it("errors on no match", async () => {
    const r = await applyExactStringReplace("alpha", "zzz", "y");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("no_match");
  });

  it("errors on multiple matches", async () => {
    const r = await applyExactStringReplace("aa aa aa", "aa", "b");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("multiple_matches");
      expect(r.matchCount).toBe(3);
    }
  });

  it("errors on empty old_string", async () => {
    const r = await applyExactStringReplace("x", "", "y");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("old_string_empty");
  });

  it("counts non-overlapping occurrences", () => {
    expect(Effect.runSync(countExactOccurrencesEffect("aaaa", "aa"))).toBe(2);
  });
});
