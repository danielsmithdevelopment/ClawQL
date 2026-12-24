import { describe, expect, it } from "vitest";

import { connectionOAuthRedirectUri } from "./connection-oauth";

describe("connection OAuth redirect", () => {
  it("builds the callback URL from CLAWQL_CONSOLE_ORIGIN", () => {
    expect(
      connectionOAuthRedirectUri({
        CLAWQL_CONSOLE_ORIGIN: "https://console.example.test",
        NODE_ENV: "production",
      })
    ).toBe("https://console.example.test/api/managed/connections/oauth/callback");
  });
});
