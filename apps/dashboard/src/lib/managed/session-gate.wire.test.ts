/**
 * Middleware UI session gate — unauthenticated managed pages → /login.
 * Also: strip forgeable x-clawql-auth-public on every request.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";

describe("managed UI session gate wire", () => {
  const keys = [
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_E2E_HARNESS",
    "NODE_ENV",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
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
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.ontologiql.com";
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("redirects /profile to /login when no session cookie", async () => {
    const { middleware } = await import("@/middleware");
    const req = new NextRequest("https://cloud.ontologiql.com/profile", {
      headers: { host: "cloud.ontologiql.com" },
    });
    const res = await middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.headers.get("location")).toContain("next=");
  });

  it("allows /login without a cookie", async () => {
    const { middleware } = await import("@/middleware");
    const req = new NextRequest("https://cloud.ontologiql.com/login", {
      headers: { host: "cloud.ontologiql.com" },
    });
    const res = await middleware(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.get("x-clawql-auth-public")).toBe("1");
  });

  it("allows /api/auth/login without a prior credential", async () => {
    const { middleware } = await import("@/middleware");
    const req = new NextRequest("https://cloud.ontologiql.com/api/auth/login", {
      method: "POST",
      headers: { host: "cloud.ontologiql.com" },
    });
    const res = await middleware(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("strips inbound x-clawql-auth-public on protected paths", async () => {
    const { middleware } = await import("@/middleware");
    const req = new NextRequest("https://cloud.ontologiql.com/settings", {
      headers: {
        host: "cloud.ontologiql.com",
        "x-clawql-auth-public": "1",
        cookie: "clawql-supabase-access-token=tok",
      },
    });
    const res = await middleware(req);
    expect(res.status).toBe(200);
    // Response must not advertise public; request override must carry pathname, not forged public.
    expect(res.headers.get("x-clawql-auth-public")).toBeNull();
    const override = res.headers.get("x-middleware-override-headers") ?? "";
    expect(override.toLowerCase()).toContain("x-clawql-pathname");
    // Client-forged public value must not remain on the request headers passed downstream.
    const requestPublic = res.headers.get("x-middleware-request-x-clawql-auth-public");
    expect(requestPublic).toBeNull();
    expect(res.headers.get("x-middleware-request-x-clawql-pathname")).toBe("/settings");
  });

  it("GET /logout does not clear session cookies (no CSRF logout)", async () => {
    const { GET } = await import("@/app/logout/route");
    const res = await GET(
      new Request("https://cloud.ontologiql.com/logout", {
        headers: {
          host: "cloud.ontologiql.com",
          cookie: "clawql-supabase-access-token=tok",
        },
      })
    );
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(setCookie.join("")).not.toMatch(/clawql-supabase-access-token=;/);
    expect(setCookie.join("")).not.toMatch(/Max-Age=0/i);
  });
});
