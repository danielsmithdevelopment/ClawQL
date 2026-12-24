/**
 * Google sign-in callback must use CLAWQL_CONSOLE_ORIGIN, not the request URL.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("GET /api/auth/sso origin", () => {
  const keys = [
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_CONSOLE_ORIGIN",
    "NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS",
    "NODE_ENV",
  ] as const;
  const prev: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://console.example.test";
    process.env.NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS = "google";
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("sends the Google sign-in callback from CLAWQL_CONSOLE_ORIGIN when the request host is forged", async () => {
    const { GET } = await import("./route");
    const res = await GET(
      new Request("https://evil.example/api/auth/sso?provider=google&next=/memory", {
        method: "GET",
        headers: { host: "evil.example" },
      })
    );
    expect(res.status).toBe(307);
    const location = res.headers.get("location");
    expect(location).toBeTruthy();
    const authorize = new URL(location!);
    expect(authorize.searchParams.get("provider")).toBe("google");
    expect(authorize.searchParams.get("redirect_to")).toBe(
      "https://console.example.test/auth/callback?next=%2Fmemory"
    );
  });
});
