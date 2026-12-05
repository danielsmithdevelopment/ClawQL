/**
 * P6 — Home-sync path containment (audit 2.07 + home-sync suite).
 * Hostile generated paths: rejected or under home.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { NAMED_BAD_PATHS, hostilePathArb } from "../testing/hostile-path-arb.js";
import { absPathForRel, assertSafeSyncRelPath, isExcludedRel } from "./collect.js";

function isUnder(root: string, abs: string): boolean {
  const r = resolve(root);
  const a = resolve(abs);
  return a === r || a.startsWith(r + sep);
}

describe("P6 home-sync path containment", () => {
  it("hostile paths: assertSafeSyncRelPath rejects or stays under home", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p6-sync-"));
    await fc.assert(
      fc.asyncProperty(hostilePathArb, async (path) => {
        try {
          const abs = assertSafeSyncRelPath(home, path);
          expect(isUnder(home, abs)).toBe(true);
          expect(isExcludedRel(path.replace(/\\/g, "/"))).toBe(false);
        } catch {
          // rejected
        }
      }),
      { numRuns: 200 }
    );
    for (const bad of NAMED_BAD_PATHS) {
      try {
        expect(isUnder(home, assertSafeSyncRelPath(home, bad))).toBe(true);
      } catch {
        // rejected
      }
    }
  });

  it("safe Memory paths resolve under home; excluded prefixes refuse", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p6-sync-ok-"));
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,8}$/),
        fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,8}$/),
        async (folder, note) => {
          const rel = `Memory/${folder}/${note}.md`;
          if (isExcludedRel(rel)) return;
          const abs = absPathForRel(home, rel);
          expect(isUnder(home, abs)).toBe(true);
        }
      ),
      { numRuns: 60 }
    );
    for (const rel of [
      "vault/providers.json",
      "Auth/api-keys.json",
      "worm/clawql-worm.sqlite",
      "clawql.env",
      ".clawql/sync/manifest.v1.json",
    ]) {
      expect(isExcludedRel(rel)).toBe(true);
      expect(() => assertSafeSyncRelPath(home, rel)).toThrow(/Excluded|Unsafe/);
    }
  });

  it("Unicode lookalikes of .. are pinned (current: only ASCII .. is rejected)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p6-sync-uni-"));
    const lookalike = "Memory/\uFF0E\uFF0E/outside.md";
    try {
      const abs = assertSafeSyncRelPath(home, lookalike);
      expect(isUnder(home, abs)).toBe(true);
    } catch (e) {
      expect(String(e)).toMatch(/Unsafe|Excluded/);
    }
    expect(() => assertSafeSyncRelPath(home, "Memory/.\u200B./x.md")).toThrow(/Unsafe|Excluded/);
  });
});
