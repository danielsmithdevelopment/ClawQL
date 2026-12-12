/**
 * Middleware UI session gate — unauthenticated managed pages → /login.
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
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.clawql.com";
  });

  afterEach(() => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("redirects /profile to /login when no session cookie", async () => {
    const { middleware } = await import("@/middleware");
    const req = new NextRequest("https://cloud.clawql.com/profile", {
      headers: { host: "cloud.clawql.com" },
    });
    const res = middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.headers.get("location")).toContain("next=");
  });

  it("allows /login without a cookie", async () => {
    const { middleware } = await import("@/middleware");
    const req = new NextRequest("https://cloud.clawql.com/login", {
      headers: { host: "cloud.clawql.com" },
    });
    const res = middleware(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.get("x-clawql-auth-public")).toBe("1");
  });

  it("allows /api/auth/login without a prior credential", async () => {
    const { middleware } = await import("@/middleware");
    const req = new NextRequest("https://cloud.clawql.com/api/auth/login", {
      method: "POST",
      headers: { host: "cloud.clawql.com" },
    });
    const res = middleware(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
