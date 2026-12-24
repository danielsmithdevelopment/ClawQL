import { PRODUCT_CLOUD_ORIGIN } from "clawql-core";
import { describe, expect, it } from "vitest";

import {
  connectionLinkOrigin,
  inviteLinkOrigin,
  resetLinkOrigin,
  resolveConsoleOrigin,
  resolvePublicAppOrigin,
  resolvePublicGatewayUrl,
} from "./console-origin";

describe("console origin", () => {
  it("defaults the public cloud origin when hosted settings are unset", () => {
    expect(resolveConsoleOrigin({})).toBe(PRODUCT_CLOUD_ORIGIN);
  });

  it("requires CLAWQL_CONSOLE_ORIGIN in hosted mode", () => {
    expect(() => resolveConsoleOrigin({ CLAWQL_MANAGED_MULTI_TENANT: "1" })).toThrow(
      /CLAWQL_CONSOLE_ORIGIN/
    );
  });

  it("defaults public app and gateway URLs to CLAWQL_CONSOLE_ORIGIN in hosted mode", () => {
    const env = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.example.test",
    };
    expect(resolvePublicAppOrigin(env)).toBe("https://cloud.example.test");
    expect(resolvePublicGatewayUrl(env)).toBe("https://cloud.example.test");
  });

  it("builds invite, reset, and connection links from CLAWQL_CONSOLE_ORIGIN", () => {
    const env = {
      CLAWQL_CONSOLE_ORIGIN: "https://console.example.test",
    };
    const forged = "https://evil.example";
    expect(inviteLinkOrigin(env, { requestOrigin: forged })).toBe("https://console.example.test");
    expect(resetLinkOrigin(env, { requestOrigin: forged })).toBe("https://console.example.test");
    expect(connectionLinkOrigin(env)).toBe("https://console.example.test");
  });
});
