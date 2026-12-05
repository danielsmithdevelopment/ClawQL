/**
 * P8 — scrubDetailJsonSlice properties (seeds a6e9e8629 / 55a4f8eb8 / #1618).
 *
 * Output is always Unicode-well-formed; scrub-before-cut so no secret fragment
 * that straddles `max` survives. Secrets with JSON-special chars must not leak
 * in escaped form.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VAULT_SECRET_REDACTED, expandSecretScrubVariants } from "clawql-api";
import { scrubDetailJsonSlice } from "./scrub-detail-json-slice.js";

const MIN_SECRET_LEN = 12;

const specialCharArb = fc.constantFrom('"', "\\", "/", "\n", "\r", "\t", "\u0001");

/** Includes `"`, `\`, `/`, and controls so JSON/URL escapes are exercised. */
const secretArb = fc
  .tuple(
    fc.string({ minLength: 6, maxLength: 20 }),
    specialCharArb,
    fc.string({ minLength: 6, maxLength: 20 })
  )
  .map(([a, mid, b]) => `${a}${mid}${b}`)
  .filter(
    (s) =>
      s.length >= MIN_SECRET_LEN &&
      !s.toLowerCase().includes("vault") &&
      !s.toLowerCase().includes("redacted")
  );

function isUnicodeWellFormed(s: string): boolean {
  return typeof (s as string & { isWellFormed?: () => boolean }).isWellFormed === "function"
    ? (s as string & { isWellFormed: () => boolean }).isWellFormed()
    : true;
}

function assertNoSecretLeak(out: string, secret: string): void {
  expect(out).not.toContain(secret);
  for (const needle of expandSecretScrubVariants(secret)) {
    expect(out).not.toContain(needle);
  }
  // Leading raw fragment (cut-first failure mode for unescaped secrets).
  // Skip when the prefix itself needs JSON escaping (would not appear raw).
  const prefix = secret.slice(0, MIN_SECRET_LEN);
  const prefixNeedsJsonEscape = [...prefix].some((ch) => {
    const c = ch.charCodeAt(0);
    return ch === '"' || ch === "\\" || c < 0x20;
  });
  if (secret.length >= MIN_SECRET_LEN && !prefixNeedsJsonEscape) {
    expect(out).not.toContain(prefix);
  }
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

  it("scrub-before-cut: no raw or JSON-escaped secret across the cut", () => {
    fc.assert(
      fc.property(
        secretArb,
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 80, max: 500 }),
        (secret, prefixLen, max) => {
          const env = { CLAWQL_GITHUB_TOKEN: secret };
          const prefix = "x".repeat(prefixLen);
          const value = { err: `${prefix}${secret}` };
          const out = scrubDetailJsonSlice(value, max, env);
          expect(out.length).toBeLessThanOrEqual(max);
          expect(isUnicodeWellFormed(out)).toBe(true);
          assertNoSecretLeak(out, secret);
        }
      ),
      { numRuns: 100 }
    );
  });

  it("JSON-escaped password-shaped secrets do not leak (review counterexample)", () => {
    const secret = 'pa"ss\\word-123456';
    const env = { DATABASE_PASSWORD: secret };
    const out = scrubDetailJsonSlice({ err: `x ${secret}` }, 500, env);
    expect(out).toContain(VAULT_SECRET_REDACTED);
    assertNoSecretLeak(out, secret);
    expect(out).not.toContain('pa\\"ss');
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
