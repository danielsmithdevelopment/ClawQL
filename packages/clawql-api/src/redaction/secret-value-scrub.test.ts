import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  VAULT_SECRET_REDACTED,
  collectSecretValuesFromEnvEffect,
  scrubTextWithEnvSecretsEffect,
  scrubTextWithEnvSecretsSync,
} from "./secret-value-scrub.js";

describe("secret-value-scrub (C17)", () => {
  it("collects long token-like env values", () => {
    const secrets = Effect.runSync(
      collectSecretValuesFromEnvEffect({
        CLAWQL_GITHUB_TOKEN: "c17-canary-ghp_abcdefghijklmnopqrstuvwxyz012345",
        PATH: "/usr/bin",
        SHORT: "tiny",
      })
    );
    expect(secrets).toContain("c17-canary-ghp_abcdefghijklmnopqrstuvwxyz012345");
    expect(secrets).not.toContain("tiny");
  });

  it("scrubs secret substrings from agent text", () => {
    const secret = "c17-canary-NEVER_ECHO_deadbeefcafe";
    const env = { CLAWQL_GITHUB_TOKEN: secret };
    const out = scrubTextWithEnvSecretsSync(
      `Authorization: Bearer ${secret} and again ${secret}`,
      env
    );
    expect(out).not.toContain(secret);
    expect(out).toContain(VAULT_SECRET_REDACTED);
  });

  it("no-ops when CLAWQL_DISABLE_SECRET_SCRUB=1 (fault)", () => {
    const secret = "c17-canary-NEVER_ECHO_faultproof99";
    const env = {
      CLAWQL_GITHUB_TOKEN: secret,
      CLAWQL_DISABLE_SECRET_SCRUB: "1",
    };
    const out = Effect.runSync(scrubTextWithEnvSecretsEffect(`leaked ${secret}`, env));
    expect(out).toContain(secret);
  });
});
