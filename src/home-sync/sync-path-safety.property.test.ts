/**
 * Property tests for audit 2.07 sync path safety (traversal / secret excludes).
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { absPathForRel, assertSafeSyncRelPath, isExcludedRel } from "./collect.js";

function mulberry32(seed: number): () => number {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SAFE_SEGMENTS = ["Memory", "notes", "alpha", "beta", "runbooks", "ops"];
const BAD_TRAVERSALS = ["../.bashrc", "../../etc/passwd", "Memory/../vault/x", "/etc/passwd"];
const EXCLUDED = [
  "vault/providers.json",
  "Auth/api-keys.json",
  "worm/clawql-worm.sqlite",
  "clawql.env",
  "sources.json",
  "sources/custom/foo.json",
  ".clawql/sync-local-hash-cache.v1.json",
  ".clawql/sync/manifest.v1.json",
];

describe("home-sync path safety properties", () => {
  it("any path containing .. or absolute form is rejected", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-sync-prop-"));
    for (const bad of BAD_TRAVERSALS) {
      expect(() => assertSafeSyncRelPath(home, bad)).toThrow(/Unsafe|Excluded/);
    }
  });

  it("excluded prefixes always refuse", () => {
    for (const rel of EXCLUDED) {
      expect(isExcludedRel(rel)).toBe(true);
    }
  });

  it("random Memory/*.md paths stay under home", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-sync-ok-prop-"));
    const rnd = mulberry32(0x2a07);
    for (let i = 0; i < 100; i++) {
      const segs = [
        "Memory",
        SAFE_SEGMENTS[Math.floor(rnd() * SAFE_SEGMENTS.length)]!,
        `note-${Math.floor(rnd() * 1e6)}.md`,
      ];
      // Avoid hidden segments / empties that isExcludedRel rejects
      const rel = segs.join("/");
      if (isExcludedRel(rel)) continue;
      const abs = absPathForRel(home, rel);
      expect(abs.startsWith(home)).toBe(true);
      expect(abs.includes("..")).toBe(false);
    }
  });

  it("null bytes and empty segments are unsafe", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-sync-null-"));
    expect(() => assertSafeSyncRelPath(home, "Memory/\0evil")).toThrow(/Unsafe/);
    expect(() => assertSafeSyncRelPath(home, "Memory//double")).toThrow(/Unsafe/);
    expect(() => assertSafeSyncRelPath(home, "")).toThrow(/Unsafe/);
  });
});
