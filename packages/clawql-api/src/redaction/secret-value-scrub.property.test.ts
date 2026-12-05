/**
 * P8 — redaction properties (C17 / seeds a6e9e8629, 7006995e1).
 *
 * Generated secrets are scrubbed; scrub(scrub(x)) === scrub(x).
 */
import fc from "fast-check";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  VAULT_SECRET_REDACTED,
  scrubSecretValuesEffect,
  scrubTextWithEnvSecretsSync,
  scrubUnknownWithEnvSecretsSync,
} from "./secret-value-scrub.js";

const MIN_SECRET_LEN = 12;

/** Secrets long enough to scrub; alphabet avoids the redaction marker. */
const secretArb = fc
  .stringMatching(/^[A-Za-z0-9_-]{12,48}$/)
  .filter((s) => !s.includes("vault") && !s.includes("redacted"));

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
  it("generated secrets are scrubbed from surrounding text", () => {
    fc.assert(
      fc.property(
        secretArb.chain((secret) => textAroundSecretArb(secret).map((text) => ({ secret, text }))),
        ({ secret, text }) => {
          expect(secret.length).toBeGreaterThanOrEqual(MIN_SECRET_LEN);
          const out = scrubWith(text, [secret]);
          expect(out).not.toContain(secret);
          if (text.includes(secret)) {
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

  it("env scrub helper matches explicit secret list", () => {
    const secret = "c17-canary-NEVER_ECHO_propseed99";
    const env = { CLAWQL_GITHUB_TOKEN: secret };
    const text = `leak ${secret} end`;
    expect(scrubTextWithEnvSecretsSync(text, env)).toBe(scrubWith(text, [secret]));
  });
});
