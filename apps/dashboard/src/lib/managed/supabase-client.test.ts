import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildSsoAuthorizeUrl,
  isSupabaseInvalidCredentialsResponse,
  listSsoProviders,
  requestMagicLinkEffect,
  signInWithPasswordEffect,
  signOutAccessTokenEffect,
  updatePasswordEffect,
  signOutSessionEffect,
  ssoProviderLabel,
} from "./supabase-client";

function mintJwt(claims: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${hdr}.${payload}.sig`;
}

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
      redirectTo: "https://cloud.ontologiql.com/auth/callback",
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

  it("requestMagicLinkEffect posts /otp with redirect", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    globalThis.fetch = vi.fn(async () => Response.json({})) as unknown as typeof fetch;
    await Effect.runPromise(
      requestMagicLinkEffect({
        email: "a@example.com",
        redirectTo: "https://cloud.example/auth/callback",
      })
    );
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/otp?redirect_to=https%3A%2F%2Fcloud.example%2Fauth%2Fcallback",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("updatePasswordEffect PUTs /auth/v1/user with the session token", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    globalThis.fetch = vi.fn(async () => Response.json({ id: "usr_1" })) as unknown as typeof fetch;
    await Effect.runPromise(
      updatePasswordEffect({ accessToken: "access-xyz", password: "new-password" })
    );
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/user",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({ Authorization: "Bearer access-xyz" }),
      })
    );
  });

  it("signOutAccessTokenEffect POSTs /auth/v1/logout?scope=global with Bearer token", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 204 })
    ) as unknown as typeof fetch;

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

  it("signOutAccessTokenEffect supports scope=others for Profile end-others", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 204 })
    ) as unknown as typeof fetch;

    await Effect.runPromise(
      signOutAccessTokenEffect({ accessToken: "access-xyz", scope: "others" })
    );

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/logout?scope=others",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("signOutSessionEffect refreshes expired access then logout?scope=global", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    const expired = mintJwt({ exp: Math.floor(Date.now() / 1000) - 10, sub: "u1" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("refresh_token")) {
        return Response.json({
          access_token: "new-access",
          refresh_token: "new-rt",
          expires_in: 3600,
          user: { id: "usr_1" },
        });
      }
      return new Response(null, { status: 204 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await Effect.runPromise(
      signOutSessionEffect({ accessToken: expired, refreshToken: "rt-cookie" })
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      "/auth/v1/token?grant_type=refresh_token"
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/logout?scope=global",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer new-access",
        }),
      })
    );
  });

  it("signOutSessionEffect skips refresh when access JWT is still valid", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
    const valid = mintJwt({ exp: Math.floor(Date.now() / 1000) + 600, sub: "u1" });
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await Effect.runPromise(
      signOutSessionEffect({ accessToken: valid, refreshToken: "rt-cookie" })
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/auth/v1/logout?scope=global");
  });

  it("classifies ONLY explicit invalid-credentials 400/401 responses as wrong password (never 503/500/429)", () => {
    expect(
      isSupabaseInvalidCredentialsResponse(400, {
        error: "invalid_grant",
        error_code: "invalid_credentials",
        error_description: "Invalid login credentials",
      })
    ).toBe(true);
    expect(
      isSupabaseInvalidCredentialsResponse(400, {
        error_description: "Invalid login credentials",
      })
    ).toBe(true);
    expect(
      isSupabaseInvalidCredentialsResponse(503, {
        msg: "Service unavailable",
      })
    ).toBe(false);
    expect(
      isSupabaseInvalidCredentialsResponse(500, {
        error_description: "Internal server error",
      })
    ).toBe(false);
    expect(
      isSupabaseInvalidCredentialsResponse(429, {
        error_description: "Rate limit exceeded",
      })
    ).toBe(false);
  });
});
