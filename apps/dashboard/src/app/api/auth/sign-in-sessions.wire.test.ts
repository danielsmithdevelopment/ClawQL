/**
 * Sign-in, reset and session rows of the launch test plan against a sign-in service that
 * keeps state, so "stopped working" is something the test sees and not something it assumes.
 */
import { NextRequest } from "next/server";
import { resetAbuseProtectionStateForTests } from "clawql-auth";
import { createOrg, resetOrgCreditsForTests } from "clawql-payments";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import { makeClawqlHome } from "@/test-utils/d6b-wire-harness";
import {
  startSupabaseAuthFake,
  type FakeAuthUser,
  type SupabaseAuthFake,
} from "@/test-utils/supabase-auth-fake";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const ORIGIN = "https://cloud.ontologiql.com";
const HOST = "cloud.ontologiql.com";
const ORG = "org_sign_in";
const PASSWORD = "First-password-2026";
const ACCESS = "clawql-supabase-access-token";
const REFRESH = "clawql-supabase-refresh-token";

/** A browser: keeps cookies the way one would, by name and expiry. */
class Browser {
  readonly jar = new Map<string, string>();
  constructor(readonly userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)") {}

  request(path: string, init: { method?: string; body?: unknown } = {}): NextRequest {
    return new NextRequest(new URL(path, ORIGIN), {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        host: HOST,
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": this.userAgent,
        cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }

  keep(res: Response): Response {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const at = pair!.indexOf("=");
      const name = pair!.slice(0, at);
      if (attrs.some((a) => /^\s*max-age=0$/i.test(a))) this.jar.delete(name);
      else this.jar.set(name, pair!.slice(at + 1));
    }
    return res;
  }
}

describe("sign-in, reset and sessions", () => {
  const savedEnv = { ...process.env };
  let auth: SupabaseAuthFake;
  let ana: FakeAuthUser;

  beforeEach(async () => {
    resetManagedRateLimitBucketsForTests();
    resetAbuseProtectionStateForTests();
    auth = await startSupabaseAuthFake();
    const home = await makeClawqlHome("clawql-sign-in-");
    Object.assign(process.env, {
      NODE_ENV: "production",
      CLAWQL_HOME: home,
      CLAWQL_OBSIDIAN_VAULT_PATH: home,
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_CONSOLE_ORIGIN: ORIGIN,
      CLAWQL_PASSKEY_RP_ID: HOST,
      CLAWQL_DASHBOARD_ALLOWED_HOSTS: HOST,
      CLAWQL_RATE_LIMIT_HMAC_SECRET: "sign-in-hmac-secret-0123456789abcdef-0",
      CLAWQL_CONSOLE_RATE_LIMIT_AUTH_LOGIN_PER_MIN: "100",
      CLAWQL_WORM_ENABLED: "1",
      CLAWQL_WORM_LOCAL: "memory",
      CLAWQL_WORM_REMOTE: "memory",
      CLAWQL_WORM_RECONCILE_MS: "0",
      NEXT_PUBLIC_SUPABASE_URL: auth.baseUrl,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: auth.anonKey,
      CLAWQL_SUPABASE_SERVICE_ROLE_KEY: auth.serviceKey,
    });
    for (const k of [
      "CLAWQL_E2E_HARNESS",
      "CLAWQL_MANAGED_AUTH_MOCK",
      "CLAWQL_MANAGED_ORG_ID",
      "CLAWQL_DESKTOP_MODE",
      "CLAWQL_AUTH_COOKIE_SECURE",
    ]) {
      delete process.env[k];
    }
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await resetOrgCreditsForTests(process.env);
    ana = auth.addUser({
      email: "ana@company.test",
      password: PASSWORD,
      app_metadata: { org_id: ORG, org_name: "Company", role: "Billing admin" },
      user_metadata: { full_name: "Ana Admin" },
    });
    await createOrg(
      {
        orgId: ORG,
        billingAdminTenantId: ana.id,
        billingAdminEmail: ana.email,
        planId: "internal",
      },
      process.env
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    await auth.close();
  });

  async function logIn(browser: Browser, password = PASSWORD, next?: string): Promise<Response> {
    const { POST } = await import("./login/route");
    return browser.keep(
      await POST(browser.request("/api/auth/login", { body: { email: ana.email, password, next } }))
    );
  }

  async function openLink(browser: Browser, link: string): Promise<Response> {
    const { GET } = await import("../../auth/callback/route");
    const url = new URL(link);
    expect(url.origin).toBe(ORIGIN);
    return browser.keep(await GET(browser.request(`${url.pathname}${url.search}`)));
  }

  /** An ordinary signed-in request to a real route. */
  async function useConsole(browser: Browser): Promise<number> {
    const { GET } = await import("../managed/team/route");
    return (await GET(browser.request("/api/managed/team"))).status;
  }

  const cookieLine = (res: Response, name: string) =>
    res.headers.getSetCookie().find((line) => line.startsWith(`${name}=`)) ?? "";

  it("AUTH-04: an emailed link signs the person in, lands on the page they asked for, and sets a protected cookie", async () => {
    const browser = new Browser();
    const { POST } = await import("./magic/route");
    const sent = await POST(
      browser.request("/api/auth/magic", {
        body: { email: ana.email, next: "/documents?view=mine" },
      })
    );
    expect(sent.status).toBe(200);
    expect(auth.emails).toHaveLength(1);

    const opened = await openLink(browser, auth.emails[0]!.link);
    expect(opened.status).toBe(307);
    expect(opened.headers.get("location")).toBe(`${ORIGIN}/documents?view=mine`);
    for (const name of [ACCESS, REFRESH]) {
      const line = cookieLine(opened, name);
      expect(line, name).toMatch(/;\s*HttpOnly/i);
      expect(line, name).toMatch(/;\s*Secure/i);
      expect(line, name).toMatch(/;\s*SameSite=lax/i);
    }
    expect(await useConsole(browser)).toBe(200);
  });

  it("AUTH-06: a reset email works once and the old password stops working", async () => {
    const browser = new Browser();
    const { POST: requestReset } = await import("./reset/route");
    const { POST: savePassword } = await import("./password/route");
    const sent = await requestReset(
      browser.request("/api/auth/reset", { body: { email: ana.email } })
    );
    expect(sent.status).toBe(200);
    expect(auth.emails.map((e) => [e.to, e.type])).toEqual([[ana.email, "recovery"]]);
    const link = auth.emails[0]!.link;

    const opened = await openLink(browser, link);
    expect(opened.headers.get("location")).toBe(`${ORIGIN}/auth/reset`);
    const saved = await savePassword(
      browser.request("/api/auth/password", { body: { password: "Second-password-2026" } })
    );
    expect(saved.status).toBe(200);

    const someoneElse = new Browser();
    const again = await openLink(someoneElse, link);
    expect(new URL(again.headers.get("location")!).pathname).toBe("/login");
    expect(again.headers.get("location")).toMatch(/invalid\+or\+has\+expired/);
    expect(someoneElse.jar.get(ACCESS)).toBeUndefined();

    expect((await logIn(new Browser(), PASSWORD)).status).toBe(401);
    expect((await logIn(new Browser(), "Second-password-2026")).status).toBe(200);
  });

  it.each([
    "//evil.com",
    "/\\evil.com",
    "https://evil.com/console",
    "/%5Cevil.com",
    "/\t/evil.com",
    `${ORIGIN}.evil.com/`,
    `https://${HOST}@evil.com/`,
    "javascript:alert(1)",
  ])("AUTH-08: every way of signing in stays on the console with next=%j", async (next) => {
    const landsOnConsole = (address: string | null | undefined) => {
      expect(address).toBeTruthy();
      const url = new URL(address!, ORIGIN);
      expect(url.origin).toBe(ORIGIN);
      expect(url.pathname).toBe("/agent-chat");
    };
    const password = await logIn(new Browser(), PASSWORD, next);
    expect(password.status).toBe(200);
    landsOnConsole(((await password.json()) as { next?: string }).next);

    const browser = new Browser();
    const { POST: magic } = await import("./magic/route");
    await magic(browser.request("/api/auth/magic", { body: { email: ana.email, next } }));
    landsOnConsole((await openLink(browser, auth.emails.at(-1)!.link)).headers.get("location"));

    // A link whose own next was changed on the way.
    await magic(browser.request("/api/auth/magic", { body: { email: ana.email } }));
    const altered = new URL(auth.emails.at(-1)!.link);
    altered.searchParams.set("next", next);
    landsOnConsole((await openLink(browser, altered.href)).headers.get("location"));

    const { POST: persist } = await import("./session/route");
    const { accessToken } = auth.signIn(ana.id);
    const kept = await persist(
      browser.request("/api/auth/session", { body: { accessToken, next } })
    );
    expect(kept.status).toBe(200);
    landsOnConsole(((await kept.json()) as { next?: string }).next);

    process.env.NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS = "google";
    const { GET: sso } = await import("./sso/route");
    const started = await sso(
      browser.request(`/api/auth/sso?provider=google&next=${encodeURIComponent(next)}`)
    );
    const callback = new URL(started.headers.get("location")!).searchParams.get("redirect_to")!;
    expect(new URL(callback).origin).toBe(ORIGIN);
    landsOnConsole(new URL(callback).searchParams.get("next"));
  });

  it("AUTH-10: after signing out, neither the old session nor its refresh token works", async () => {
    const browser = new Browser();
    await logIn(browser);
    expect(await useConsole(browser)).toBe(200);
    const stolen = new Browser();
    for (const [name, value] of browser.jar) stolen.jar.set(name, value);

    const { POST } = await import("./logout/route");
    browser.keep(await POST(browser.request("/api/auth/logout", { body: {} })));
    expect(browser.jar.get(ACCESS)).toBeUndefined();
    expect(browser.jar.get(REFRESH)).toBeUndefined();
    expect(auth.liveSessions(ana.id)).toBe(0);

    expect(await useConsole(stolen)).toBe(401);
    const { middleware } = await import("@/middleware");
    stolen.jar.delete(ACCESS);
    stolen.jar.delete("sb-access-token");
    const page = await middleware(stolen.request("/documents"));
    expect(page.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Fdocuments`);
    expect(page.headers.getSetCookie()).toEqual([]);
  });

  function expireAccess(browser: Browser): void {
    browser.jar.delete(ACCESS);
    browser.jar.delete("sb-access-token");
  }

  /** Middleware first, then the route with whatever the middleware passed on. */
  async function throughMiddleware(
    browser: Browser,
    path: string,
    handler: (req: Request) => Promise<Response>,
    init: { method?: string; body?: unknown } = {}
  ): Promise<Response> {
    const { middleware } = await import("@/middleware");
    const first = browser.keep(await middleware(browser.request(path, init)));
    if (first.headers.get("x-middleware-next") !== "1") return first;
    const passedOn = browser.request(path, init);
    const cookie = first.headers.get("x-middleware-request-cookie");
    if (cookie !== null) passedOn.headers.set("cookie", cookie);
    return browser.keep(await handler(passedOn));
  }

  it("AUTH-12: an expired access token is renewed without the person noticing", async () => {
    const browser = new Browser();
    await logIn(browser);
    const team = await import("../managed/team/route");
    const settings = await import("../managed/settings/route");
    const session = await import("@/app/session/enforce/route");
    const before = browser.jar.get(ACCESS);

    expireAccess(browser);
    expect((await throughMiddleware(browser, "/api/managed/team", team.GET)).status).toBe(200);
    expect(browser.jar.get(ACCESS)).toBeTruthy();
    expect(browser.jar.get(ACCESS)).not.toBe(before);

    expireAccess(browser);
    const save = await throughMiddleware(browser, "/api/managed/settings", settings.POST, {
      body: { name: "Saved after expiry" },
    });
    expect(save.status).toBe(200);
    expireAccess(browser);
    expect(
      (await throughMiddleware(browser, "/session/enforce", session.POST, { body: {} })).status
    ).toBe(200);

    // Several requests notice at the same moment.
    expireAccess(browser);
    const together = await Promise.all(
      [1, 2, 3].map(() => throughMiddleware(browser, "/api/managed/team", team.GET))
    );
    expect(together.map((r) => r.status)).toEqual([200, 200, 200]);

    const { middleware } = await import("@/middleware");
    for (const path of ["/", "/documents", "/audit"]) {
      expireAccess(browser);
      const page = browser.keep(await middleware(browser.request(path)));
      expect(page.headers.get("location"), path).toBeNull();
      expect(browser.jar.get(ACCESS), path).toBeTruthy();
    }
  });

  it("AUTH-12: when the session cannot be renewed, pages go to sign-in and requests get 401", async () => {
    const browser = new Browser();
    await logIn(browser);
    expireAccess(browser);
    browser.jar.set(REFRESH, "no-longer-valid");
    const team = await import("../managed/team/route");
    expect((await throughMiddleware(browser, "/api/managed/team", team.GET)).status).toBe(401);
    const { middleware } = await import("@/middleware");
    const page = await middleware(browser.request("/documents?view=mine"));
    expect(page.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Fdocuments%3Fview%3Dmine`);
  });

  it("AUTH-12: an outage of the sign-in service is not reported as being signed out", async () => {
    const browser = new Browser();
    await logIn(browser);
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9";
    expect(await useConsole(browser)).toBe(503);
  });

  it("AUTH-14: ending another session signs that device out on its next request", async () => {
    const [mac, phone] = [new Browser(), new Browser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)")];
    await logIn(mac);
    await logIn(phone);
    expect([await useConsole(mac), await useConsole(phone)]).toEqual([200, 200]);

    const { GET: list } = await import("@/app/session/route");
    const { POST: end } = await import("@/app/session/end/route");
    const listed = (await (await list(mac.request("/session"))).json()) as {
      sessions: { id: string; device: string; current: boolean; lastActiveAt?: string }[];
    };
    const other = listed.sessions.find((s) => !s.current)!;
    expect(other.device).toBe("iPhone / iPad");
    const ended = await end(mac.request("/session/end", { body: { sessionId: other.id } }));
    expect(ended.status).toBe(200);
    expect([await useConsole(mac), await useConsole(phone)]).toEqual([200, 401]);
  });

  it("AUTH-15: ending all other sessions leaves only the current one working", async () => {
    const browsers = [new Browser(), new Browser(), new Browser()];
    for (const b of browsers) await logIn(b);
    const { POST: endOthers } = await import("@/app/session/end-others/route");
    const res = await endOthers(browsers[1]!.request("/session/end-others", { body: {} }));
    expect(res.status).toBe(200);
    expect(await Promise.all(browsers.map(useConsole))).toEqual([401, 200, 401]);
    expect(auth.liveSessions(ana.id)).toBe(1);
  });
});
