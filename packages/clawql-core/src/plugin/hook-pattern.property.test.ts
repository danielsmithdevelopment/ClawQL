/**
 * P12 — Pattern anchoring (optimization review).
 *
 * Seeds: `89a1719db` (validate + full-name anchor for lifecycle toolPattern),
 * `e43fd09eb` (warn unmatched blocking hooks after anchoring).
 *
 * A `toolPattern` matches iff it matches the full tool name — never a
 * substring hit the way unanchored `new RegExp(pattern).test(name)` did.
 */
import { Effect, Exit } from "effect";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { compileToolPattern, toolMatchesPattern } from "./hook-runtime.js";

/** MCP-like tool names: letter start, then alnum / `_` / `.` / `-`. */
const toolNameArb = fc
  .tuple(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split("")),
    fc.array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_.-".split("")), {
      minLength: 0,
      maxLength: 24,
    })
  )
  .map(([h, rest]) => h + rest.join(""));

/** Safe pattern bodies that always compile (no bare quantifier traps). */
const safePatternBodyArb = fc.oneof(
  // Exact literal of a generated tool name (escaped).
  toolNameArb.map((n) => escapeRegExp(n)),
  // Prefix wildcard: name_.*
  toolNameArb.map((n) => `${escapeRegExp(n.split(/[._-]/)[0] ?? "x")}_.*`),
  fc.constant(".*"),
  fc.constant("execute"),
  fc.constant("search"),
  fc.constant("memory_.*"),
  fc.constant("network\\..*")
);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function anchoredOracle(pattern: string, toolName: string): boolean {
  return new RegExp(`^(?:${pattern})$`).test(toolName);
}

function unanchoredLegacy(pattern: string, toolName: string): boolean {
  return new RegExp(pattern).test(toolName);
}

describe("P12 toolPattern full-string anchoring", () => {
  it("regression seeds 89a1719db / e43fd09eb", () => {
    expect(toolMatchesPattern("demo_ping", "demo_.*")).toBe(true);
    expect(toolMatchesPattern("xdemo_ping", "demo_.*")).toBe(false);
    expect(toolMatchesPattern("demo_ping_extra", "demo_ping")).toBe(false);
    expect(toolMatchesPattern("execute", "execute")).toBe(true);
    expect(toolMatchesPattern("execute_typo", "execute")).toBe(false);
    // Legacy unanchored would have matched these substring cases:
    expect(unanchoredLegacy("demo_.*", "xdemo_ping")).toBe(true);
    expect(unanchoredLegacy("demo_ping", "demo_ping_extra")).toBe(true);
  });

  it("alternation stays full-string under ^(?:…)$ (a|b and x|.*_y)", () => {
    // Classic anchoring breakers: without non-capturing group wrap, `^a|b$`
    // would match any name starting with a OR ending with b.
    expect(toolMatchesPattern("a", "a|b")).toBe(true);
    expect(toolMatchesPattern("b", "a|b")).toBe(true);
    expect(toolMatchesPattern("ab", "a|b")).toBe(false);
    expect(toolMatchesPattern("xa", "a|b")).toBe(false);
    expect(toolMatchesPattern("by", "a|b")).toBe(false);

    expect(toolMatchesPattern("x", "x|.*_y")).toBe(true);
    expect(toolMatchesPattern("foo_y", "x|.*_y")).toBe(true);
    expect(toolMatchesPattern("x_extra", "x|.*_y")).toBe(false);
    expect(toolMatchesPattern("pre_x", "x|.*_y")).toBe(false);

    // Property: for random left/right literals, alternation never matches a
    // concatenation or a proper extension of either arm.
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,6}$/),
        fc.stringMatching(/^[a-z]{1,6}$/),
        (left, right) => {
          fc.pre(left !== right);
          const pattern = `${escapeRegExp(left)}|${escapeRegExp(right)}`;
          expect(toolMatchesPattern(left, pattern)).toBe(true);
          expect(toolMatchesPattern(right, pattern)).toBe(true);
          expect(toolMatchesPattern(`${left}${right}`, pattern)).toBe(false);
          expect(toolMatchesPattern(`${left}_x`, pattern)).toBe(false);
          expect(toolMatchesPattern(`x_${right}`, pattern)).toBe(false);
        }
      ),
      { numRuns: 80 }
    );
  });

  it("match iff full-string oracle (compile + string path)", () => {
    fc.assert(
      fc.property(safePatternBodyArb, toolNameArb, (pattern, name) => {
        const viaString = toolMatchesPattern(name, pattern);
        const viaCompiled = toolMatchesPattern(name, Effect.runSync(compileToolPattern(pattern)));
        const oracle = anchoredOracle(pattern, name);
        expect(viaString).toBe(oracle);
        expect(viaCompiled).toBe(oracle);
      }),
      { numRuns: 200 }
    );
  });

  it("rejects proper substring hits that unanchored RegExp would accept", () => {
    fc.assert(
      fc.property(toolNameArb, toolNameArb, (core, junk) => {
        fc.pre(junk.length > 0 && !core.includes(junk) && junk !== core);
        const pattern = escapeRegExp(core);
        const prefixed = `${junk}${core}`;
        const suffixed = `${core}${junk}`;
        // Unanchored legacy: substring hit.
        expect(unanchoredLegacy(pattern, prefixed) || unanchoredLegacy(pattern, suffixed)).toBe(
          true
        );
        // Anchored production: full-string only.
        expect(toolMatchesPattern(prefixed, pattern)).toBe(false);
        expect(toolMatchesPattern(suffixed, pattern)).toBe(false);
        expect(toolMatchesPattern(core, pattern)).toBe(true);
      }),
      { numRuns: 120 }
    );
  });

  it("metacharacters in tool names do not false-positive against unescaped literals", () => {
    const metaNameArb = fc
      .tuple(
        fc.constantFrom("a", "b", "c"),
        fc.constantFrom(".", "+", "*", "?", "|"),
        fc.constantFrom("x", "y", "z")
      )
      .map(([a, m, b]) => `${a}${m}${b}`);

    fc.assert(
      fc.property(metaNameArb, (name) => {
        // Unescaped pattern equal to the raw name is a regex, not a literal —
        // may or may not match; the invariant is: escaped literal matches only
        // the exact name, never a different name with the same metachar shape.
        const literal = escapeRegExp(name);
        expect(toolMatchesPattern(name, literal)).toBe(true);
        expect(toolMatchesPattern(`pre${name}`, literal)).toBe(false);
        expect(toolMatchesPattern(`${name}suf`, literal)).toBe(false);
      }),
      { numRuns: 80 }
    );
  });

  it("empty and invalid patterns fail closed (no silent miss)", async () => {
    const empty = await Effect.runPromiseExit(compileToolPattern("   "));
    expect(Exit.isFailure(empty)).toBe(true);
    const invalid = await Effect.runPromiseExit(compileToolPattern("["));
    expect(Exit.isFailure(invalid)).toBe(true);
    expect(() => toolMatchesPattern("execute", "[")).toThrow();

    fc.assert(
      fc.property(fc.constantFrom("[", "(", "*", "?+", "(?P<", "\\"), toolNameArb, (bad, name) => {
        expect(() => toolMatchesPattern(name, bad)).toThrow();
      }),
      { numRuns: 40 }
    );
  });
});
