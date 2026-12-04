/**
 * P2 seal properties (fast-check) + C3/C4 rejection gates.
 * Seed is logged by fast-check on failure; shrinking stays on (default).
 */
import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assertWormSealPlainJson, WormSealValueError } from "./seal-plain-json.js";
import { encodeCanonicalCbor } from "./serialization.js";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Well-formed Unicode code points (no lone surrogates). */
const arbWellFormedString = fc.string({ unit: "grapheme", minLength: 0, maxLength: 64 });

const arbJsonPrimitive = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  // Finite only — NaN/±Infinity are rejected by the gate (JSON null divergence).
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  arbWellFormedString
);

/** Accepted seal values: plain JSON only (post C3/C4). */
const arbAccepted: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    arbJsonPrimitive,
    fc.array(tie("value"), { maxLength: 6 }),
    fc.dictionary(
      arbWellFormedString.filter((s) => s.length > 0),
      tie("value"),
      {
        maxKeys: 6,
      }
    )
  ),
})).value;

const LENGTH_BOUNDARIES = [23, 24, 255, 256, 65535, 65536] as const;

describe("P2 encodeCanonicalCbor properties (fast-check)", () => {
  it("same accepted value always seals to the same bytes", () => {
    fc.assert(
      fc.property(arbAccepted, (value) => {
        assertWormSealPlainJson(value);
        const a = Buffer.from(encodeCanonicalCbor(value));
        const b = Buffer.from(encodeCanonicalCbor(value));
        return a.equals(b);
      }),
      { numRuns: 200, verbose: true }
    );
  });

  it("seal(x) equals seal(JSON.parse(JSON.stringify(x))) for accepted values", () => {
    fc.assert(
      fc.property(arbAccepted, (value) => {
        // Gate first: rejected values never reach a real append (pass).
        try {
          assertWormSealPlainJson(value);
        } catch (e) {
          return e instanceof WormSealValueError;
        }
        let json: string;
        try {
          json = JSON.stringify(value);
        } catch {
          return true;
        }
        if (json === undefined) return true;
        const round = JSON.parse(json) as unknown;
        const a = Buffer.from(encodeCanonicalCbor(value));
        const b = Buffer.from(encodeCanonicalCbor(round));
        return a.equals(b);
      }),
      { numRuns: 200, verbose: true }
    );
  });

  it("distinct JSON-serialized accepted values produce distinct seal bytes", () => {
    fc.assert(
      fc.property(arbAccepted, arbAccepted, (a, b) => {
        assertWormSealPlainJson(a);
        assertWormSealPlainJson(b);
        let ja: string;
        let jb: string;
        try {
          ja = JSON.stringify(a);
          jb = JSON.stringify(b);
        } catch {
          return true;
        }
        if (ja === undefined || jb === undefined || ja === jb) return true;
        const ea = Buffer.from(encodeCanonicalCbor(a));
        const eb = Buffer.from(encodeCanonicalCbor(b));
        return !ea.equals(eb);
      }),
      { numRuns: 200, verbose: true }
    );
  });

  it("key insertion order does not change map encoding", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          arbWellFormedString.filter((s) => s.length > 0),
          { maxLength: 8 }
        ),
        fc.array(fc.integer(), { minLength: 0, maxLength: 8 }),
        (keys, values) => {
          const forward: Record<string, number> = {};
          const reverse: Record<string, number> = {};
          for (let i = 0; i < keys.length; i++) {
            forward[keys[i]!] = values[i % Math.max(values.length, 1)] ?? i;
          }
          for (let i = keys.length - 1; i >= 0; i--) {
            reverse[keys[i]!] = forward[keys[i]!]!;
          }
          const a = Buffer.from(encodeCanonicalCbor(forward));
          const b = Buffer.from(encodeCanonicalCbor(reverse));
          return a.equals(b);
        }
      ),
      { numRuns: 100, verbose: true }
    );
  });

  it("distinct ids under equal envelopes yield distinct hashes", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 5000 }), (i, j) => {
        if (i === j) return true;
        const envelope = (id: string) => ({
          id,
          prevHash: "0".repeat(64),
          chainIndex: 0,
          writtenAt: "2026-01-01T00:00:00.000Z",
          type: "SESSION_START",
          timestamp: "2026-01-01T00:00:00.000Z",
          sessionId: "s1",
          metadata: { n: 1 },
        });
        const a = sha256Hex(
          encodeCanonicalCbor(envelope(`00000000-0000-7000-8000-${String(i).padStart(12, "0")}`))
        );
        const b = sha256Hex(
          encodeCanonicalCbor(envelope(`00000000-0000-7000-8000-${String(j).padStart(12, "0")}`))
        );
        return a !== b;
      }),
      { numRuns: 100, verbose: true }
    );
  });

  it("string and array length boundaries encode (23/24/255/256/65535/65536)", () => {
    for (const n of LENGTH_BOUNDARIES) {
      const s = "a".repeat(n);
      expect(() => encodeCanonicalCbor(s)).not.toThrow();
      expect(encodeCanonicalCbor(s).length).toBeGreaterThan(0);
      // Arrays at 65536 are heavy; still required once for the integer-width gates.
      const arr = Array.from({ length: n }, (_, i) => i % 7);
      expect(() => encodeCanonicalCbor(arr)).not.toThrow();
    }
  }, 120_000);
});

describe("C3 / C4 rejection at seal validation", () => {
  it("C3: Date / Error / Map / class instances are rejected with field path", () => {
    class Foo {
      x = 1;
    }
    const cases: Array<{ value: unknown; path: string }> = [
      { value: { when: new Date() }, path: "$.when" },
      { value: { err: new Error("x") }, path: "$.err" },
      { value: { m: new Map([["a", 1]]) }, path: "$.m" },
      { value: { f: new Foo() }, path: "$.f" },
    ];
    for (const c of cases) {
      expect(() => assertWormSealPlainJson(c.value)).toThrow(WormSealValueError);
      try {
        assertWormSealPlainJson(c.value);
      } catch (e) {
        expect(e).toBeInstanceOf(WormSealValueError);
        expect((e as WormSealValueError).fieldPath).toBe(c.path);
        expect((e as WormSealValueError).message).toMatch(/non-plain object/);
      }
    }
  });

  it("C3: without rejection, Date seals collapse to the same empty-map bytes", () => {
    // Documents the latent bug the gate closes (encodeCanonicalCbor alone).
    const a = Buffer.from(encodeCanonicalCbor(new Date("2020-01-01T00:00:00.000Z")));
    const b = Buffer.from(encodeCanonicalCbor(new Date("2024-06-15T12:00:00.000Z")));
    expect(a.equals(b)).toBe(true);
    expect([...a]).toEqual([0xa0]); // empty map
  });

  it("C4: lone surrogates are rejected", () => {
    const lone = "\uD800";
    expect(lone.isWellFormed()).toBe(false);
    expect(() => assertWormSealPlainJson({ s: lone })).toThrow(WormSealValueError);
    try {
      assertWormSealPlainJson({ s: lone });
    } catch (e) {
      expect((e as WormSealValueError).fieldPath).toBe("$.s");
      expect((e as WormSealValueError).message).toMatch(/ill-formed Unicode/);
    }
  });

  it("C4: without rejection, lone surrogate and U+FFFD can collide after UTF-8", () => {
    const lone = "\uD800";
    const fffd = "\uFFFD";
    // Buffer.from replaces lone surrogates with U+FFFD in UTF-8 encoding.
    const a = Buffer.from(encodeCanonicalCbor(lone));
    const b = Buffer.from(encodeCanonicalCbor(fffd));
    expect(a.equals(b)).toBe(true);
  });

  it("non-finite numbers are rejected with field path", () => {
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => assertWormSealPlainJson({ x: n })).toThrow(WormSealValueError);
      try {
        assertWormSealPlainJson({ x: n });
      } catch (e) {
        expect(e).toBeInstanceOf(WormSealValueError);
        expect((e as WormSealValueError).fieldPath).toBe("$.x");
        expect((e as WormSealValueError).message).toMatch(/non-finite number/);
      }
    }
  });

  it("bigint is rejected with field path", () => {
    expect(() => assertWormSealPlainJson({ n: 1n })).toThrow(WormSealValueError);
    try {
      assertWormSealPlainJson({ n: 1n });
    } catch (e) {
      expect((e as WormSealValueError).fieldPath).toBe("$.n");
      expect((e as WormSealValueError).message).toMatch(/bigint rejected/);
    }
  });

  it("without rejection, Infinity seals differently from its JSON null form", () => {
    // Documents the latent divergence the gate closes.
    const sealed = Buffer.from(encodeCanonicalCbor({ x: Number.POSITIVE_INFINITY }));
    const viaJson = Buffer.from(encodeCanonicalCbor(JSON.parse(JSON.stringify({ x: Infinity }))));
    expect(JSON.stringify({ x: Infinity })).toBe('{"x":null}');
    expect(sealed.equals(viaJson)).toBe(false);
  });

  it("null-prototype plain objects are accepted", () => {
    const o = Object.create(null) as Record<string, unknown>;
    o.a = 1;
    expect(() => assertWormSealPlainJson(o)).not.toThrow();
    expect(encodeCanonicalCbor(o).length).toBeGreaterThan(0);
  });
});
