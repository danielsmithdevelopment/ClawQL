import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildSsoAuthorizeUrl,
  listSsoProviders,
  signInWithPasswordEffect,
  signOutAccessTokenEffect,
  ssoProviderLabel,
} from "./supabase-client";

describe("supabase-client", () => {
  const keys = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_SUPABASE_URL",
    "CLAWQL_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("lists SSO providers with azure default", () => {
    expect(listSsoProviders({})).toEqual(["azure"]);
    expect(ssoProviderLabel("azure")).toMatch(/Entra/i);
  });

  it("builds authorize URL with PKCE challenge", () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    const url = buildSsoAuthorizeUrl({
      provider: "azure",
      redirectTo: "https://cloud.clawql.com/auth/callback",
      codeChallenge: "abc",
    });
    expect(url).toContain("https://proj.supabase.co/auth/v1/authorize");
    expect(url).toContain("provider=azure");
    expect(url).toContain("code_challenge=abc");
    expect(url).toContain("code_challenge_method=S256");
  });

  it("signInWithPasswordEffect posts password grant and returns tokens", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    globalThis.fetch = vi.fn(async () =>
      Response.json({
        access_token: "access-1",
        refresh_token: "refresh-1",
        expires_in: 3600,
        user: { id: "usr_1", email: "a@example.com" },
      })
    ) as unknown as typeof fetch;

    const tokens = await Effect.runPromise(
      signInWithPasswordEffect({ email: "a@example.com", password: "password12" })
    );
    expect(tokens.accessToken).toBe("access-1");
    expect(tokens.userId).toBe("usr_1");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/token?grant_type=password",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("signOutAccessTokenEffect POSTs /auth/v1/logout?scope=global with Bearer token", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

    await Effect.runPromise(signOutAccessTokenEffect({ accessToken: "access-xyz" }));

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/logout?scope=global",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer access-xyz",
          apikey: "anon",
        }),
      })
    );
  });
});
