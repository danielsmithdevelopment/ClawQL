/**
 * P6 — Home-sync path containment (audit 2.07 + home-sync suite).
 *
 * Extends the existing sync-path-safety suite with fast-check generators for
 * `..`, absolute paths, NUL, empty segments, Unicode lookalikes, and mixed
 * separators. Seeds: home-sync suite; pairs with 776c9220c / d835cc624 vault work.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { absPathForRel, assertSafeSyncRelPath, isExcludedRel } from "./collect.js";

const SAFE_SEG = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,10}$/);

function isUnder(root: string, abs: string): boolean {
  const r = resolve(root);
  const a = resolve(abs);
  return a === r || a.startsWith(r + sep);
}

describe("P6 home-sync path containment", () => {
  it(".., absolute, NUL, empty segments always refuse", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p6-sync-"));
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "../.bashrc",
          "../../etc/passwd",
          "Memory/../vault/x",
          "/etc/passwd",
          "Memory/\0evil",
          "Memory//double",
          "",
          "Memory/foo/../bar.md",
          "..\\..\\windows",
          "Memory\\..\\vault\\x"
        ),
        async (bad) => {
          expect(() => assertSafeSyncRelPath(home, bad)).toThrow(/Unsafe|Excluded/);
        }
      ),
      { numRuns: 40 }
    );
  });

  it("safe Memory paths resolve under home; excluded prefixes refuse", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p6-sync-ok-"));
    await fc.assert(
      fc.asyncProperty(SAFE_SEG, SAFE_SEG, async (folder, note) => {
        const rel = `Memory/${folder}/${note}.md`;
        if (isExcludedRel(rel)) return;
        const abs = absPathForRel(home, rel);
        expect(isUnder(home, abs)).toBe(true);
      }),
      { numRuns: 80 }
    );

    for (const rel of [
      "vault/providers.json",
      "Auth/api-keys.json",
      "worm/clawql-worm.sqlite",
      "clawql.env",
      "sources.json",
      ".clawql/sync/manifest.v1.json",
    ]) {
      expect(isExcludedRel(rel)).toBe(true);
      expect(() => assertSafeSyncRelPath(home, rel)).toThrow(/Excluded|Unsafe/);
    }
  });

  it("Unicode lookalikes of .. are pinned (current: only ASCII .. is rejected)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p6-sync-uni-"));
    // Fullwidth full stop U+FF0E — not treated as `..` today; document behavior.
    const lookalike = "Memory/\uFF0E\uFF0E/outside.md";
    // May accept or refuse depending on whether empty/dot segments appear after normalize.
    // Property: if accepted, result must still be under home (lexical resolve).
    try {
      const abs = assertSafeSyncRelPath(home, lookalike);
      expect(isUnder(home, abs)).toBe(true);
    } catch (e) {
      expect(String(e)).toMatch(/Unsafe|Excluded/);
    }

    // Dot-ish segments (ZWJ between dots) hit exclude/hidden or unsafe.
    expect(() => assertSafeSyncRelPath(home, "Memory/.\u200B./x.md")).toThrow(/Unsafe|Excluded/);
  });
});
