/**
 * Logout routes — POST revokes at Supabase then clears cookies; GET never clears.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.clawql.com";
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

  it("GET /logout does not clear session cookies", async () => {
    const { GET } = await import("@/app/logout/route");
    const res = await GET(
      new Request("https://cloud.clawql.com/logout", {
        headers: {
          host: "cloud.clawql.com",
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
      new Request("https://cloud.clawql.com/api/auth/logout", {
        method: "POST",
        headers: {
          host: "cloud.clawql.com",
          origin: "https://cloud.clawql.com",
          "content-type": "application/json",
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
      new Request("https://cloud.clawql.com/logout", {
        method: "POST",
        headers: {
          host: "cloud.clawql.com",
          cookie: "clawql-supabase-access-token=access-tok",
        },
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

  it("POST /api/auth/logout still clears cookies when Supabase logout fails", async () => {
    globalThis.fetch = vi.fn(async () =>
      Response.json({ msg: "upstream down" }, { status: 503 })
    ) as unknown as typeof fetch;

    const { POST } = await import("./route");
    const res = await POST(
      new Request("https://cloud.clawql.com/api/auth/logout", {
        method: "POST",
        headers: {
          host: "cloud.clawql.com",
          origin: "https://cloud.clawql.com",
          "content-type": "application/json",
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
