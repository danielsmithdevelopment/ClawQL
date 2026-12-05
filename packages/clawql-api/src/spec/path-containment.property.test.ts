/**
 * P6 — Path containment for custom-source cache paths.
 * `cachePath` must stay under `sources/<id>/` (not merely under CLAWQL_HOME).
 */
import { join, resolve, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { NAMED_BAD_PATHS, hostilePathArb } from "../../../../src/testing/hostile-path-arb.js";
import { resolveSafePathUnder, resolveSafeSourceCachePath } from "./custom-sources-security.js";

function isUnder(root: string, abs: string): boolean {
  const r = resolve(root);
  const a = resolve(abs);
  return a === r || a.startsWith(r + sep);
}

describe("P6 resolveSafePathUnder / source cache containment", () => {
  it("hostile paths: resolveSafePathUnder rejects or stays under base", () => {
    const base = "/tmp/clawql-home-p6";
    fc.assert(
      fc.property(hostilePathArb, (path) => {
        try {
          const abs = resolveSafePathUnder(base, path);
          expect(isUnder(base, abs)).toBe(true);
        } catch {
          // rejected
        }
      }),
      { numRuns: 200 }
    );
    for (const bad of NAMED_BAD_PATHS) {
      try {
        expect(isUnder(base, resolveSafePathUnder(base, bad))).toBe(true);
      } catch {
        // rejected
      }
    }
  });

  it("cachePath under sources/<id> only — sources/../vault refused", () => {
    const home = "/tmp/clawql-home-p6";
    const id = "my-api";
    expect(resolveSafeSourceCachePath(home, id, "sources/my-api/openapi.json")).toBe(
      join(home, "sources", "my-api", "openapi.json")
    );
    expect(() => resolveSafeSourceCachePath(home, id, "sources/../vault/x")).toThrow();
    expect(() => resolveSafeSourceCachePath(home, id, "sources/my-api/../vault/x")).toThrow();
    expect(() => resolveSafeSourceCachePath(home, id, "vault/providers.json")).toThrow();
    expect(() => resolveSafeSourceCachePath(home, id, "sources/other/openapi.json")).toThrow();
  });
});
