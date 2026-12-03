/**
 * Property tests locking the Bun CBOR WORM hash-collapse fix
 * (advisory 2026-11-28 / encodeCanonicalCbor).
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encodeCanonicalCbor } from "./serialization.js";

function mulberry32(seed: number): () => number {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function randomPlainJson(rnd: () => number, depth = 0): unknown {
  const roll = rnd();
  if (depth > 2 || roll < 0.25) {
    const pick = Math.floor(rnd() * 5);
    if (pick === 0) return null;
    if (pick === 1) return rnd() < 0.5;
    if (pick === 2) return Math.floor(rnd() * 1000);
    if (pick === 3) return rnd() * 10;
    return `s${Math.floor(rnd() * 1e6)}`;
  }
  if (roll < 0.5) {
    const n = Math.floor(rnd() * 4);
    return Array.from({ length: n }, () => randomPlainJson(rnd, depth + 1));
  }
  const keys = ["id", "type", "chainIndex", "metadata", "a", "z", "sessionId"];
  const obj: Record<string, unknown> = {};
  const n = 1 + Math.floor(rnd() * 4);
  for (let i = 0; i < n; i++) {
    const k = keys[Math.floor(rnd() * keys.length)]!;
    obj[k] = randomPlainJson(rnd, depth + 1);
  }
  return obj;
}

describe("encodeCanonicalCbor properties (Bun collapse regression)", () => {
  it("non-empty objects never encode to map-header-only (≤2 bytes)", () => {
    const rnd = mulberry32(0xcb0b);
    for (let i = 0; i < 300; i++) {
      const value = randomPlainJson(rnd);
      // Bun collapse was specifically on maps: header-only (~1 byte). Skip empties
      // and nested empties whose legal encoding can be tiny (e.g. `[[]]` → 2 bytes).
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const keys = Object.keys(value as object);
      if (keys.length === 0) continue;
      const bytes = encodeCanonicalCbor(value);
      expect(bytes.length, JSON.stringify(value)).toBeGreaterThan(2);
    }
  });

  it("key insertion order does not change map encoding", () => {
    const rnd = mulberry32(0x0fd1);
    for (let i = 0; i < 100; i++) {
      const keys = ["z", "a", "m", "id", "type"];
      const values = keys.map(() => Math.floor(rnd() * 100));
      const forward: Record<string, number> = {};
      const reverse: Record<string, number> = {};
      for (let k = 0; k < keys.length; k++) forward[keys[k]!] = values[k]!;
      for (let k = keys.length - 1; k >= 0; k--) reverse[keys[k]!] = values[k]!;
      const a = Buffer.from(encodeCanonicalCbor(forward));
      const b = Buffer.from(encodeCanonicalCbor(reverse));
      expect(a.equals(b)).toBe(true);
    }
  });

  it("distinct ids under otherwise-equal envelopes yield distinct hashes", () => {
    const rnd = mulberry32(0xd15a);
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const payload = {
        id: `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`,
        prevHash: "0".repeat(64),
        chainIndex: i,
        writtenAt: "2026-01-01T00:00:00.000Z",
        type: "SESSION_START",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: `s${Math.floor(rnd() * 10)}`,
        metadata: { n: i % 7 },
      };
      const hash = sha256Hex(encodeCanonicalCbor(payload));
      expect(seen.has(hash)).toBe(false);
      seen.add(hash);
    }
  });

  it("encoding is deterministic across repeated calls", () => {
    const rnd = mulberry32(0xde7);
    for (let i = 0; i < 50; i++) {
      const value = randomPlainJson(rnd);
      const a = Buffer.from(encodeCanonicalCbor(value));
      const b = Buffer.from(encodeCanonicalCbor(value));
      expect(a.equals(b)).toBe(true);
    }
  });
});
