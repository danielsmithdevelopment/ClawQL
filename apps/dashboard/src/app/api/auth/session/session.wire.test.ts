/**
 * POST /api/auth/session — verify token before cookies; reject CSRF shapes.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mintAccessTokenJwt, startSupabaseStub } from "@/test-utils/d6b-wire-harness";

describe("POST /api/auth/session wire", () => {
  const keys = [
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "NODE_ENV",
  ] as const;
  const prev: Record<string, string | undefined> = {};
  let stub: Awaited<ReturnType<typeof startSupabaseStub>> | undefined;

  beforeEach(async () => {
    for (const k of keys) {
      prev[k] = process.env[k];
      delete process.env[k];
    }
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.NODE_ENV = "production";
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.ontologiql.com";
    stub = await startSupabaseStub();
    process.env.NEXT_PUBLIC_SUPABASE_URL = stub.baseUrl;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = stub.anonKey;
  });

  afterEach(async () => {
    await stub?.close();
    stub = undefined;
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("rejects text/plain without verifying or setting cookies", async () => {
    const { POST } = await import("./route");
    const token = mintAccessTokenJwt({
      sub: "u1",
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    stub!.users.set(token, { id: "u1", email: "a@b.co" });

    const res = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/session", {
        method: "POST",
        headers: {
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ accessToken: token }),
      })
    );
    expect(res.status).toBe(415);
    expect(res.headers.getSetCookie?.() ?? []).toEqual([]);
  });

  it("rejects unverified access tokens", async () => {
    const { POST } = await import("./route");
    const token = mintAccessTokenJwt({
      sub: "u1",
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    // Not registered in stub → /auth/v1/user 401

    const res = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/session", {
        method: "POST",
        headers: {
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ accessToken: token, expiresIn: 99999999 }),
      })
    );
    expect(res.status).toBe(401);
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    expect(setCookie.join("")).not.toContain("clawql-supabase-access-token=");
  });

  it("sets cookies only after Supabase verify and caps maxAge to JWT exp", async () => {
    const { POST } = await import("./route");
    const exp = Math.floor(Date.now() / 1000) + 180;
    const token = mintAccessTokenJwt({ sub: "u1", exp });
    stub!.users.set(token, {
      id: "u1",
      email: "a@b.co",
      app_metadata: { org_id: "org_1" },
    });

    const res = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/session", {
        method: "POST",
        headers: {
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          accessToken: token,
          expiresIn: 99999999,
          next: "/\\evil.com",
        }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { next?: string };
    expect(body.next).toBe("/agent-chat");
    const setCookie =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    const access = setCookie.find((c) => c.startsWith("clawql-supabase-access-token="));
    expect(access).toBeTruthy();
    const maxAge = /Max-Age=(\d+)/i.exec(access ?? "")?.[1];
    expect(Number(maxAge)).toBeLessThanOrEqual(180);
    expect(Number(maxAge)).toBeGreaterThan(0);
    expect(Number(maxAge)).toBeLessThan(99999999);
  });

  describe("a link that carries a stranger's sign-in", () => {
    const signedIn = (userId: string) => {
      const token = mintAccessTokenJwt({
        sub: userId,
        jti: Math.random(),
        exp: Math.floor(Date.now() / 1000) + 600,
      });
      stub!.users.set(token, { id: userId, email: `${userId}@b.co` });
      return token;
    };
    const cookiesAfter = (res: Response) =>
      res.headers.getSetCookie().filter((c) => /access-token=[^;]/.test(c));

    async function openLink(link: string, current?: string) {
      const { POST } = await import("./route");
      return POST(
        new Request("https://cloud.ontologiql.com/api/auth/session", {
          method: "POST",
          headers: {
            host: "cloud.ontologiql.com",
            origin: "https://cloud.ontologiql.com",
            "content-type": "application/json",
            ...(current ? { cookie: `clawql-supabase-access-token=${current}` } : {}),
          },
          body: JSON.stringify({ accessToken: link }),
        })
      );
    }

    it("does not replace the person who is signed in", async () => {
      const res = await openLink(signedIn("stranger"), signedIn("me"));
      expect(res.status).toBe(409);
      expect(cookiesAfter(res)).toEqual([]);
    });

    it("still signs in the same person, a signed-out person, and one whose sign-in ended", async () => {
      for (const current of [signedIn("me"), undefined, "ended-token"]) {
        const res = await openLink(signedIn("me"), current);
        expect(res.status).toBe(200);
        expect(cookiesAfter(res)).not.toEqual([]);
      }
    });
  });
});
