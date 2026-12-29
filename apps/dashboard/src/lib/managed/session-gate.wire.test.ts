/**
 * Middleware UI session gate — unauthenticated managed pages → /login.
 * Also: strip forgeable x-clawql-auth-public on every request.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_HSTS",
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

  it("SEC-08: sends HSTS on every hosted answer, and CLAWQL_HSTS overrides", async () => {
    const { middleware } = await import("@/middleware");
    const hsts = async (path: string) => {
      const res = await middleware(
        new NextRequest(`https://cloud.ontologiql.com${path}`, {
          headers: { host: "cloud.ontologiql.com" },
        })
      );
      return res.headers.get("strict-transport-security");
    };
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    // A page, a redirect to sign-in, a refused API call and a public API answer.
    for (const path of ["/login", "/profile", "/api/managed/keys", "/api/status"]) {
      expect(await hsts(path), path).toContain("max-age=63072000");
    }
    process.env.CLAWQL_HSTS = "0";
    expect(await hsts("/login")).toBeNull();
    delete process.env.CLAWQL_HSTS;
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    expect(await hsts("/login")).toBeNull();
  });

  describe("SEC-03: a POST from another origin", () => {
    const appRoot = fileURLToPath(new URL("../../app", import.meta.url));
    /** Every handler that changes something, from the files on disk. */
    const changing = readdirSync(appRoot, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith("route.ts") && !file.startsWith("api/e2e/"))
      .flatMap((file) => {
        const source = readFileSync(join(appRoot, file), "utf8");
        const path = `/${file.replace(/\/?route\.ts$/, "").replace(/\[[^\]]+\]/g, "some-id")}`;
        return ["POST", "PUT", "PATCH", "DELETE"]
          .filter((method) =>
            new RegExp(`export (?:async function|const) ${method}\\b`).test(source)
          )
          .map((method) => ({ file, path, method }));
      });

    const send = async (
      route: { file: string; path: string; method: string },
      origin: string | undefined
    ): Promise<Response> => {
      const { middleware } = await import("@/middleware");
      const req = new NextRequest(`https://cloud.ontologiql.com${route.path}`, {
        method: route.method,
        headers: {
          host: "cloud.ontologiql.com",
          "content-type": "application/json",
          cookie: "clawql-supabase-access-token=signed-in",
          ...(origin ? { origin } : {}),
        },
        body: "{}",
      });
      const gate = await middleware(req);
      if (gate.headers.get("x-middleware-next") !== "1") return gate;
      // Auth routes check the origin in the handler.
      if (!route.path.startsWith("/api/auth/")) return gate;
      const handler = (await import(join(appRoot, route.file))) as Record<
        string,
        (req: Request) => Promise<Response>
      >;
      return handler[route.method]!(req);
    };

    it("finds the routes", () => {
      expect(changing.length).toBeGreaterThan(60);
      expect(changing.map((route) => route.path)).toEqual(
        expect.arrayContaining(["/account/delete", "/org/delete", "/api/managed/keys"])
      );
    });

    it.each(changing)("$method $path is refused for a signed-in browser", async (route) => {
      for (const origin of ["https://evil.example", "https://docs.ontologiql.com", undefined]) {
        const res = await send(route, origin);
        expect(res.status, `origin ${origin}`).toBe(403);
      }
      if (!route.path.startsWith("/api/auth/")) {
        const own = await send(route, "https://cloud.ontologiql.com");
        expect(own.headers.get("x-middleware-next")).toBe("1");
      }
    });
  });

  describe("refresh cookie and a foreign Origin", () => {
    const refreshOnly = [
      { path: "/org/delete", method: "POST" },
      { path: "/account/delete", method: "POST" },
      { path: "/org/export", method: "POST" },
      { path: "/session/end", method: "POST" },
      { path: "/session/end-others", method: "POST" },
      { path: "/session/enforce", method: "POST" },
      { path: "/api/agent/chat", method: "POST" },
      { path: "/api/agent/chat/stream", method: "POST" },
      { path: "/api/agent/chats", method: "POST" },
      { path: "/api/agent/chats", method: "PUT" },
      { path: "/api/agent/chats/some-id", method: "PUT" },
      { path: "/api/agent/chats/some-id", method: "PATCH" },
    ] as const;

    it("refuses the listed routes and does not renew the session", async () => {
      const renewals: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("grant_type=refresh_token")) renewals.push(url);
        return originalFetch(input, init);
      }) as typeof fetch;
      try {
        const { middleware } = await import("@/middleware");
        for (const route of refreshOnly) {
          const req = new NextRequest(`https://cloud.ontologiql.com${route.path}`, {
            method: route.method,
            headers: {
              host: "cloud.ontologiql.com",
              "content-type": "application/json",
              cookie: "clawql-supabase-refresh-token=refresh-only",
              origin: "https://evil.example",
            },
            body: "{}",
          });
          const res = await middleware(req);
          expect(res.status, `${route.method} ${route.path}`).toBe(403);
        }
        expect(renewals).toEqual([]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});
