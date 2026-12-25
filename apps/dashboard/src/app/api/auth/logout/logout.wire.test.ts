/**
 * Logout routes — POST revokes at Supabase then clears cookies; GET never clears.
 * CSRF required on POST /logout and /api/auth/logout; expired access → refresh then revoke.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function mintJwt(claims: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${hdr}.${payload}.sig`;
}

describe("logout wire", () => {
  const keys = [
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "NODE_ENV",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.ontologiql.com";
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function cookieCleared(setCookie: string[]): boolean {
    const joined = setCookie.join("\n");
    return (
      /clawql-supabase-access-token=.*Max-Age=0/i.test(joined) ||
      /clawql-supabase-access-token=;/i.test(joined)
    );
  }

  const csrfHeaders = {
    host: "cloud.ontologiql.com",
    origin: "https://cloud.ontologiql.com",
    "content-type": "application/json",
  } as const;

  it("GET /logout does not clear session cookies", async () => {
    const { GET } = await import("@/app/logout/route");
    const res = await GET(
      new Request("https://cloud.ontologiql.com/logout", {
        headers: {
          host: "cloud.ontologiql.com",
          cookie: "clawql-supabase-access-token=tok; clawql-supabase-refresh-token=rt",
        },
      })
    );
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(cookieCleared(setCookie)).toBe(false);
    expect(globalThis.fetch).toBe(originalFetch);
  });

  it("GET /api/auth/logout returns 405 and does not clear cookies", async () => {
    const { GET } = await import("./route");
    const res = await GET();
    expect(res.status).toBe(405);
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(setCookie).toEqual([]);
  });

  it("POST /logout without CSRF Origin is rejected and does not clear cookies", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { POST } = await import("@/app/logout/route");
    const res = await POST(
      new Request("https://cloud.ontologiql.com/logout", {
        method: "POST",
        headers: {
          host: "cloud.ontologiql.com",
          "content-type": "application/json",
          cookie: "clawql-supabase-access-token=access-tok; clawql-supabase-refresh-token=rt",
        },
        body: "{}",
      })
    );
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(cookieCleared(setCookie)).toBe(false);
  });

  it("POST /api/auth/logout calls Supabase /auth/v1/logout then clears cookies", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).toContain("/auth/v1/logout");
      expect(url).toContain("scope=global");
      return new Response("{}", { status: 204 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { POST } = await import("./route");
    const res = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/logout", {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: "clawql-supabase-access-token=access-tok; clawql-supabase-refresh-token=rt",
        },
        body: "{}",
      })
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init).toEqual(
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer access-tok",
          apikey: "anon-key",
        }),
      })
    );
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(cookieCleared(setCookie)).toBe(true);
    expect(setCookie.join("\n")).toMatch(/clawql-supabase-refresh-token=/);
  });

  it("POST /logout calls Supabase logout then clears cookies", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { POST } = await import("@/app/logout/route");
    const res = await POST(
      new Request("https://cloud.ontologiql.com/logout", {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: "clawql-supabase-access-token=access-tok",
        },
        body: "{}",
      })
    );
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://proj.supabase.co/auth/v1/logout?scope=global",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer access-tok",
        }),
      })
    );
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(cookieCleared(setCookie)).toBe(true);
  });

  it("POST /api/auth/logout refreshes then revokes when access JWT is expired", async () => {
    const expired = mintJwt({ exp: Math.floor(Date.now() / 1000) - 60, sub: "u1" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/token?grant_type=refresh_token")) {
        return Response.json({
          access_token: "fresh-access",
          refresh_token: "fresh-rt",
          expires_in: 3600,
          user: { id: "usr_1", email: "a@example.com" },
        });
      }
      if (url.includes("/auth/v1/logout")) {
        expect(url).toContain("scope=global");
        return new Response("{}", { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { POST } = await import("./route");
    const res = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/logout", {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: `clawql-supabase-access-token=${expired}; clawql-supabase-refresh-token=rt-old`,
        },
        body: "{}",
      })
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("grant_type=refresh_token");
    expect(String(fetchMock.mock.calls[1]![0])).toContain("/auth/v1/logout?scope=global");
    const [, logoutInit] = fetchMock.mock.calls[1]!;
    expect(logoutInit).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer fresh-access",
        }),
      })
    );
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(cookieCleared(setCookie)).toBe(true);
  });

  it("POST /logout refreshes then revokes when access JWT is expired", async () => {
    const expired = mintJwt({ exp: Math.floor(Date.now() / 1000) - 120, sub: "u1" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("refresh_token")) {
        return Response.json({
          access_token: "fresh-from-refresh",
          refresh_token: "rt2",
          expires_in: 3600,
          user: { id: "usr_2" },
        });
      }
      return new Response("{}", { status: 204 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { POST } = await import("@/app/logout/route");
    const res = await POST(
      new Request("https://cloud.ontologiql.com/logout", {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: `clawql-supabase-access-token=${expired}; clawql-supabase-refresh-token=rt-old`,
        },
        body: "{}",
      })
    );
    expect(res.status).toBe(307);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("grant_type=refresh_token");
    expect(fetchMock.mock.calls[1]![1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer fresh-from-refresh",
        }),
      })
    );
  });

  it("POST /api/auth/logout still clears cookies when Supabase logout fails", async () => {
    globalThis.fetch = vi.fn(async () =>
      Response.json({ msg: "upstream down" }, { status: 503 })
    ) as unknown as typeof fetch;

    const { POST } = await import("./route");
    const res = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/logout", {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: "clawql-supabase-access-token=access-tok",
        },
        body: "{}",
      })
    );
    expect(res.status).toBe(200);
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(cookieCleared(setCookie)).toBe(true);
  });
});
