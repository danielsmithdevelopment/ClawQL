/**
 * Property: size+mtime agreement reuses sha256; any mismatch forces rehash.
 */
import { describe, expect, it } from "vitest";
import { reuseSha256IfUnchanged } from "./collect.js";
import type { SyncFileEntry } from "./types.js";

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe("reuseSha256IfUnchanged property", () => {
  it("reuses only on exact size+mtime+valid sha; alwaysHash never reuses", () => {
    const rnd = mulberry32(0xc011ec7);
    for (let i = 0; i < 300; i++) {
      const prior: SyncFileEntry = {
        sha256: Array.from({ length: 64 }, () => Math.floor(rnd() * 16).toString(16)).join(""),
        size: Math.floor(rnd() * 1_000_000),
        mtimeMs: Math.floor(rnd() * 1e13),
      };
      const match = { size: prior.size, mtimeMs: prior.mtimeMs };
      expect(reuseSha256IfUnchanged(match, prior, false)).toBe(prior.sha256);
      expect(reuseSha256IfUnchanged(match, prior, true)).toBeUndefined();

      const sizeDiff = { size: prior.size + 1, mtimeMs: prior.mtimeMs };
      expect(reuseSha256IfUnchanged(sizeDiff, prior, false)).toBeUndefined();

      const mtimeDiff = { size: prior.size, mtimeMs: prior.mtimeMs + 1 };
      expect(reuseSha256IfUnchanged(mtimeDiff, prior, false)).toBeUndefined();

      expect(reuseSha256IfUnchanged(match, undefined, false)).toBeUndefined();

      const badSha = { ...prior, sha256: "not-a-hash" };
      expect(reuseSha256IfUnchanged(match, badSha, false)).toBeUndefined();
    }
  });
});
