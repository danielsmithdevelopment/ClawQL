/**
 * P9 — ctime cache (seed #1605).
 *
 * Local hash cache reuses sha256 only when inode+size+mtimeNs+ctimeMs all match.
 * A file edited without size/mtime change (touch -r / same-size rewrite) still
 * bumps ctime, so the cache must miss and the new content still syncs.
 */
import { describe, expect, it } from "vitest";
import {
  reuseSha256FromLocalCache,
  reuseSha256IfUnchanged,
  type LocalHashCacheEntry,
  type StatFingerprint,
} from "./collect.js";

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function hex64(rnd: () => number): string {
  let s = "";
  for (let i = 0; i < 64; i++) s += Math.floor(rnd() * 16).toString(16);
  return s;
}

function entry(rnd: () => number): LocalHashCacheEntry {
  return {
    inode: Math.floor(rnd() * 1e9) + 1,
    size: Math.floor(rnd() * 1_000_000),
    mtimeNs: String(BigInt(Math.floor(rnd() * 1e15))),
    ctimeMs: Math.floor(rnd() * 1e13),
    sha256: hex64(rnd),
  };
}

describe("P9 reuseSha256FromLocalCache property (#1605)", () => {
  it("reuses only on exact inode+size+mtimeNs+ctimeMs; ctime bump alone must re-hash", () => {
    const rnd = mulberry32(0xc011ec7);
    for (let i = 0; i < 300; i++) {
      const prior = entry(rnd);
      const match: StatFingerprint = {
        inode: prior.inode,
        size: prior.size,
        mtimeNs: prior.mtimeNs,
        ctimeMs: prior.ctimeMs,
      };
      expect(reuseSha256FromLocalCache(match, prior, false)).toBe(prior.sha256);
      expect(reuseSha256FromLocalCache(match, prior, true)).toBeUndefined();
      expect(reuseSha256FromLocalCache(match, undefined, false)).toBeUndefined();

      expect(
        reuseSha256FromLocalCache({ ...match, inode: prior.inode + 1 }, prior, false)
      ).toBeUndefined();
      expect(
        reuseSha256FromLocalCache({ ...match, size: prior.size + 1 }, prior, false)
      ).toBeUndefined();
      expect(
        reuseSha256FromLocalCache(
          { ...match, mtimeNs: `${BigInt(prior.mtimeNs) + 1n}` },
          prior,
          false
        )
      ).toBeUndefined();
      // touch -r / utimes: size+mtime restored, ctime bumped → must re-hash
      expect(
        reuseSha256FromLocalCache({ ...match, ctimeMs: prior.ctimeMs + 1 }, prior, false)
      ).toBeUndefined();
    }
  });

  it("deprecated SyncFileEntry helper never reuses (remote manifest is not a cache)", () => {
    const rnd = mulberry32(0xdead);
    for (let i = 0; i < 50; i++) {
      const st = { size: Math.floor(rnd() * 1000), mtimeMs: Math.floor(rnd() * 1e12) };
      const prior = { sha256: hex64(rnd), size: st.size, mtimeMs: st.mtimeMs };
      expect(reuseSha256IfUnchanged(st, prior, false)).toBeUndefined();
    }
  });
});
