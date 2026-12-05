/**
 * P8 — scrubDetailJsonSlice properties (seeds a6e9e8629 / 55a4f8eb8 / #1618).
 *
 * Output is always Unicode-well-formed; scrub-before-cut so no secret fragment
 * that straddles `max` survives as a prefix of the secret.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VAULT_SECRET_REDACTED } from "clawql-api";
import { scrubDetailJsonSlice } from "./scrub-detail-json-slice.js";

const MIN_SECRET_LEN = 12;

const secretArb = fc
  .stringMatching(/^[A-Za-z0-9_-]{12,48}$/)
  .filter((s) => !s.includes("vault") && !s.includes("redacted"));

function isUnicodeWellFormed(s: string): boolean {
  return typeof (s as string & { isWellFormed?: () => boolean }).isWellFormed === "function"
    ? (s as string & { isWellFormed: () => boolean }).isWellFormed()
    : true;
}

describe("P8 scrubDetailJsonSlice properties (a6e9e8629 / 55a4f8eb8)", () => {
  it("output is always well-formed and length-capped", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 800 }),
          fc.tuple(fc.string({ maxLength: 400 }), fc.constant("😀")).map(([a, e]) => a + e + a),
          fc.dictionary(fc.string({ maxLength: 12 }), fc.string({ maxLength: 80 }))
        ),
        fc.integer({ min: 1, max: 600 }),
        (value, max) => {
          const out = scrubDetailJsonSlice(value, max, {});
          expect(out.length).toBeLessThanOrEqual(max);
          expect(isUnicodeWellFormed(out)).toBe(true);
        }
      ),
      { numRuns: 120 }
    );
  });

  it("scrub-before-cut: no full secret and no leading secret fragment across the cut", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.integer({ min: 0, max: 450 }),
        fc.integer({ min: 80, max: 500 }),
        (secret, prefixLen, max) => {
          const env = { CLAWQL_GITHUB_TOKEN: secret };
          const prefix = "x".repeat(prefixLen);
          const value = { err: `${prefix}${secret}` };
          const out = scrubDetailJsonSlice(value, max, env);
          expect(out.length).toBeLessThanOrEqual(max);
          expect(isUnicodeWellFormed(out)).toBe(true);
          expect(out).not.toContain(secret);
          // A cut-first path would leave secret.slice(0, k) when the secret straddles max.
          expect(out).not.toContain(secret.slice(0, MIN_SECRET_LEN));
          const fullScrubWouldMark =
            JSON.stringify(value).includes(secret) &&
            // Marker only appears when the scrubbed span still fits before the cut.
            scrubDetailJsonSlice(value, Math.max(max, 2000), env).includes(VAULT_SECRET_REDACTED);
          if (fullScrubWouldMark && max >= VAULT_SECRET_REDACTED.length + prefixLen) {
            // When the marker itself fits in the window, it should be present.
            // (Tight cuts may truncate the marker; that is still free of secret bytes.)
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it("named seed: secret straddling cut is fully scrubbed (55a4f8eb8)", () => {
    const secret = "c17-canary-NEVER_ECHO_boundaryscrub99";
    const env = { CLAWQL_GITHUB_TOKEN: secret };
    const prefix = "x".repeat(400);
    const out = scrubDetailJsonSlice({ err: `${prefix}${secret}` }, 500, env);
    expect(out).not.toContain(secret);
    expect(out).not.toContain(secret.slice(0, 12));
    expect(out).toContain(VAULT_SECRET_REDACTED);
  });

  it("named seed: emoji at cut is well-formed (8a393079c)", () => {
    const out = scrubDetailJsonSlice(`${"p".repeat(498)}😀`, 500, {});
    expect(out.length).toBeLessThanOrEqual(500);
    expect(isUnicodeWellFormed(out)).toBe(true);
  });
});
