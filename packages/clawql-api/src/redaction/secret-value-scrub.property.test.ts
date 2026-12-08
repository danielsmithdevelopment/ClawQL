/**
 * P8 — redaction properties (C17 / seeds a6e9e8629, 7006995e1).
 *
 * Generated secrets are scrubbed (including JSON/URL encodings);
 * scrub(scrub(x)) === scrub(x). Object keys are intentionally not scrubbed.
 */
import fc from "fast-check";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  VAULT_SECRET_REDACTED,
  expandSecretScrubVariants,
  scrubSecretValuesEffect,
  scrubTextWithEnvSecretsSync,
  scrubUnknownWithEnvSecretsSync,
} from "./secret-value-scrub.js";

const MIN_SECRET_LEN = 12;

const specialCharArb = fc.constantFrom('"', "\\", "/", "\n", "\r", "\t", "\u0001");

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

const textAroundSecretArb = (secret: string) =>
  fc
    .tuple(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), fc.constantFrom(0, 1, 2))
    .map(([pre, post, mode]) => {
      if (mode === 1) return `${pre}Bearer ${secret}${post}`;
      if (mode === 2) return JSON.stringify({ err: `${pre}${secret}${post}` });
      return `${pre}${secret}${post}`;
    });

function scrubWith(text: string, secrets: readonly string[]): string {
  return Effect.runSync(scrubSecretValuesEffect(text, secrets));
}

describe("P8 secret-value-scrub properties (C17 / 7006995e1)", () => {
  it("generated secrets (incl. JSON/URL forms) are scrubbed from surrounding text", () => {
    fc.assert(
      fc.property(
        secretArb.chain((secret) => textAroundSecretArb(secret).map((text) => ({ secret, text }))),
        ({ secret, text }) => {
          expect(secret.length).toBeGreaterThanOrEqual(MIN_SECRET_LEN);
          const out = scrubWith(text, [secret]);
          expect(out).not.toContain(secret);
          for (const needle of expandSecretScrubVariants(secret)) {
            expect(out).not.toContain(needle);
          }
          const hadSecret =
            text.includes(secret) ||
            expandSecretScrubVariants(secret).some((n) => text.includes(n));
          if (hadSecret) {
            expect(out).toContain(VAULT_SECRET_REDACTED);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it("idempotent: scrub(scrub(x)) === scrub(x)", () => {
    fc.assert(
      fc.property(
        secretArb.chain((secret) => textAroundSecretArb(secret).map((text) => ({ secret, text }))),
        ({ secret, text }) => {
          const once = scrubWith(text, [secret]);
          const twice = scrubWith(once, [secret]);
          expect(twice).toBe(once);
        }
      ),
      { numRuns: 100 }
    );
  });

  it("idempotent for scrubUnknown trees", () => {
    fc.assert(
      fc.property(
        secretArb.chain((secret) =>
          fc.tuple(fc.string({ maxLength: 20 }), fc.string({ maxLength: 20 })).map(([a, b]) => ({
            secret,
            value: {
              msg: `${a}${secret}${b}`,
              nested: { token: secret, ok: true },
              list: [secret, a],
            },
          }))
        ),
        ({ secret, value }) => {
          const env = { CLAWQL_GITHUB_TOKEN: secret };
          const once = scrubUnknownWithEnvSecretsSync(value, env);
          const twice = scrubUnknownWithEnvSecretsSync(once, env);
          expect(twice).toEqual(once);
          expect(JSON.stringify(once)).not.toContain(secret);
        }
      ),
      { numRuns: 60 }
    );
  });

  it("object keys are not scrubbed (pinned intentional)", () => {
    const secret = "c17-canary-KEY_AS_SECRET99";
    const env = { CLAWQL_GITHUB_TOKEN: secret };
    const value = { [secret]: "visible-value", other: secret };
    const out = scrubUnknownWithEnvSecretsSync(value, env) as Record<string, unknown>;
    expect(Object.keys(out)).toContain(secret);
    expect(out[secret]).toBe("visible-value");
    expect(out.other).toBe(VAULT_SECRET_REDACTED);
  });

  it("expandSecretScrubVariants adds JSON and URL encodings", () => {
    const secret = 'pa"ss\\word-123456';
    const variants = expandSecretScrubVariants(secret);
    expect(variants).toContain(secret);
    expect(variants).toContain(JSON.stringify(secret).slice(1, -1));
    expect(variants).toContain(encodeURIComponent(secret));
  });

  it("env scrub helper matches expanded secret list", () => {
    const secret = "c17-canary-NEVER_ECHO_propseed99";
    const env = { CLAWQL_GITHUB_TOKEN: secret };
    const text = `leak ${secret} end`;
    expect(scrubTextWithEnvSecretsSync(text, env)).toBe(scrubWith(text, [secret]));
  });

  it("Basic auth username lengths 0–5 scrub the secret at every base64 alignment", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5 }), secretArb, (userLen, secret) => {
        const user = "u".repeat(userLen);
        const token = Buffer.from(`${user}:${secret}`, "utf8").toString("base64");
        const text = `Authorization: Basic ${token}`;
        const out = scrubWith(text, [secret]);
        expect(out).not.toContain(secret);
        expect(out).not.toContain(token);
        expect(out).toContain(VAULT_SECRET_REDACTED);
      }),
      { numRuns: 80 }
    );
  });
});
