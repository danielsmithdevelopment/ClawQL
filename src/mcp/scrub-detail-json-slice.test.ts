import { afterEach, describe, expect, it } from "vitest";
import { scrubDetailJsonSlice } from "./scrub-detail-json-slice.js";

const VAULT_SECRET_REDACTED = "[vault-secret-redacted]";

describe("scrubDetailJsonSlice", () => {
  const savedToken = process.env.CLAWQL_GITHUB_TOKEN;

  afterEach(() => {
    if (savedToken === undefined) delete process.env.CLAWQL_GITHUB_TOKEN;
    else process.env.CLAWQL_GITHUB_TOKEN = savedToken;
  });

  it("well-forms when an emoji straddles the 500-char cut", () => {
    // JSON.stringify wraps in quotes: " + 498 chars + emoji(2) + " → cut at 500 splits emoji.
    const out = scrubDetailJsonSlice(`${"p".repeat(498)}😀`, 500);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(
      typeof (out as string & { isWellFormed?: () => boolean }).isWellFormed === "function"
        ? (out as string & { isWellFormed: () => boolean }).isWellFormed()
        : true
    ).toBe(true);
  });

  it("scrubs secrets on the full JSON before cutting", () => {
    const secret = "c17-canary-NEVER_ECHO_boundaryscrub99";
    process.env.CLAWQL_GITHUB_TOKEN = secret;
    // Secret starts near the cut so a cut-first path would leave a token prefix unredacted.
    const prefix = "x".repeat(470);
    const out = scrubDetailJsonSlice({ err: `${prefix}${secret}` }, 500);
    expect(out).not.toContain(secret);
    expect(out).not.toContain(secret.slice(0, 12));
    expect(out).toContain(VAULT_SECRET_REDACTED);
  });
});
