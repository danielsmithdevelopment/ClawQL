/**
 * P6 — Path containment for custom-source cache paths (`resolveSafePathUnder`).
 * Seed class shared with 776c9220c (file-root / vault escapes).
 *
 * `path.resolve` collapses `..`; the guard is that the final absolute path stays
 * under `base` (unlike sync, which refuses `..` segments before resolve).
 */
import { resolve, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveSafePathUnder } from "./custom-sources-security.js";

const SAFE_SEG = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/);

function isUnder(root: string, abs: string): boolean {
  const r = resolve(root);
  const a = resolve(abs);
  return a === r || a.startsWith(r + sep);
}

describe("P6 resolveSafePathUnder containment", () => {
  it("final resolved path always stays under base (including collapsed ..)", () => {
    const base = "/tmp/clawql-home-p6";
    fc.assert(
      fc.property(
        fc.array(SAFE_SEG, { minLength: 1, maxLength: 4 }),
        fc.constantFrom("openapi.json", "schema.graphql", "x.json"),
        (segs, file) => {
          const rel = [...segs, file].join("/");
          const abs = resolveSafePathUnder(base, rel);
          expect(isUnder(base, abs)).toBe(true);
        }
      ),
      { numRuns: 80 }
    );

    // Collapsed under-base `..` is allowed by resolve — still contained.
    expect(isUnder(base, resolveSafePathUnder(base, "sources/../vault/x"))).toBe(true);

    // Escapes past base refuse.
    fc.assert(
      fc.property(
        fc.constantFrom("../etc/passwd", "../../x", "/etc/passwd", "a/../../outside"),
        (bad) => {
          expect(() => resolveSafePathUnder(base, bad)).toThrow();
        }
      ),
      { numRuns: 20 }
    );
  });

  it("POSIX: backslash is not a separator — escape via \\ does not leave base", () => {
    const base = "/tmp/clawql-home-p6";
    // On Linux, `..\\..\\etc\\passwd` is a single relative name under base.
    const weird = resolveSafePathUnder(base, "..\\..\\etc\\passwd");
    expect(isUnder(base, weird)).toBe(true);
    const ok = resolveSafePathUnder(base, "sources/my-api/openapi.json");
    expect(isUnder(base, ok)).toBe(true);
  });
});
