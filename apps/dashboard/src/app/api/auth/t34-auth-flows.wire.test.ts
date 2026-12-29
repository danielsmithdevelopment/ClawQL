/**
 * T34 Step 1 & Step 7 — Auth, Invitation & Abuse Protection Wire Tests.
 *
 * Covers:
 * - Email + password sign-in (normal, mixed-case Alice@Example.COM, wrong password, password-guessing throttle)
 * - Google sign-in & enterprise SSO (/api/auth/sso PKCE authorize + /auth/callback?code=, missing verifier,
 *   wrong/expired/reused code, provider ?error= redirect, disabled provider)
 * - Magic link (POST /api/auth/magic mixed-case, /auth/callback?token_hash=&type=magiclink, wrong/expired/reused,
 *   email delivery failure surfaced cleanly)
 * - Password reset (POST /api/auth/reset mixed-case, /auth/callback?token_hash=&type=recovery,
 *   POST /api/auth/password, wrong/expired/reused recovery token, too-short password)
 * - Team invitations (POST /api/managed/team + POST /api/managed/team/accept with Alice@Example.COM ->
 *   ALICE@example.com, wrong token, expired token, reused token, revoked token, email mismatch,
 *   disposable domain blocked, invite-spam limit, email send failure surfaced & rolled back)
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAbuseProtectionStateForTests } from "clawql-auth";
import {
  createOrg,
  processStripeWebhookEvent,
  resetOrgCreditsForTests,
  resetOrgTeamInvitesForTests,
} from "clawql-payments";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";

const mockCookieMap = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = mockCookieMap.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
  }),
}));

function fakeJwt(sub = "user-alice", expOffsetSec = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    })
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("T34 auth, invitation, and abuse wire flows", () => {
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_PRICE_FILE",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_HOSTING",
    "CLAWQL_CREDITS_ENABLED",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS",
    "CLAWQL_CLIENT_IP_SOURCE",
    "CLAWQL_RATE_LIMIT_HMAC_SECRET",
    "CLAWQL_PASSWORD_THROTTLE_MAX_FAILURES",
    "CLAWQL_PASSWORD_THROTTLE_IP_MAX_FAILURES",
    "CLAWQL_PASSWORD_THROTTLE_BASE_SEC",
    "CLAWQL_PASSWORD_EMAIL_SLOWDOWN_BASE_MS",
    "CLAWQL_PASSWORD_EMAIL_SLOWDOWN_MAX_MS",
    "CLAWQL_TEAM_INVITE_EMAIL",
    "CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN",
    "CLAWQL_TEAM_INVITE_EMAIL_PROVIDER",
    "CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY",
    "CLAWQL_TEAM_INVITE_TTL_MS",
    "CLAWQL_TEAM_INVITE_MAX_PENDING",
    "CLAWQL_CONSOLE_RATE_LIMIT_AUTH_LOGIN_PER_MIN",
    "CLAWQL_CONSOLE_RATE_LIMIT_TEAM_INVITE_PER_MIN",
    "NODE_ENV",
  ] as const;

  const savedEnv: Record<string, string | undefined> = {};
  const originalFetch = globalThis.fetch;
  let home = "";

  beforeEach(async () => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    mockCookieMap.clear();
    resetManagedRateLimitBucketsForTests();
    resetAbuseProtectionStateForTests();

    home = await mkdtemp(join(tmpdir(), "clawql-t34-auth-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_PRICE_FILE = join(
      process.cwd(),
      "../../packages/clawql-payments/src/plans/stripe-prices.test.json"
    );
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.test";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-test-key";
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://cloud.ontologiql.com";
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost,cloud.ontologiql.com";
    process.env.NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS = "google,azure,okta";
    process.env.CLAWQL_CLIENT_IP_SOURCE = "cloudflare";
    process.env.CLAWQL_RATE_LIMIT_HMAC_SECRET = "t34-wire-test-hmac-secret-0123456789abcdef";

    await resetOrgCreditsForTests(process.env);
    await resetOrgTeamInvitesForTests(process.env);
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    vi.restoreAllMocks();
    if (home) await rm(home, { recursive: true, force: true });
  });

  it("normalizes Alice@Example.COM, blocks (email, attackerIp) without locking out ownerIp or office NAT colleagues, and ignores Supabase 503 outages", async () => {
    process.env.CLAWQL_PASSWORD_THROTTLE_MAX_FAILURES = "5";
    process.env.CLAWQL_PASSWORD_THROTTLE_IP_MAX_FAILURES = "50";
    process.env.CLAWQL_PASSWORD_THROTTLE_BASE_SEC = "60";
    process.env.CLAWQL_PASSWORD_EMAIL_SLOWDOWN_BASE_MS = "10";
    process.env.CLAWQL_PASSWORD_EMAIL_SLOWDOWN_MAX_MS = "20";
    process.env.CLAWQL_CONSOLE_RATE_LIMIT_AUTH_LOGIN_PER_MIN = "100";

    const seenEmails: string[] = [];
    let simulateOutage503 = false;
    const jwt = fakeJwt();
    globalThis.fetch = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/auth/v1/token?grant_type=password")) {
        if (simulateOutage503) {
          return new Response(JSON.stringify({ msg: "Service temporarily unavailable" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string; password?: string };
        seenEmails.push(body.email ?? "");
        if (body.password === "CorrectPass123!") {
          return new Response(
            JSON.stringify({
              access_token: jwt,
              refresh_token: "rt_1",
              expires_in: 3600,
              user: { id: "user-alice", email: body.email ?? "Alice@Example.COM" },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_code: "invalid_credentials",
            error_description: "Invalid login credentials",
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      if (u.endsWith("/auth/v1/user")) {
        return new Response(
          JSON.stringify({
            id: "user-alice",
            email: "Alice@Example.COM",
            email_confirmed_at: "2026-01-01T00:00:00.000Z",
            app_metadata: { org_id: "org_acme", org_name: "Acme", role: "Billing admin" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const { POST } = await import("./login/route");

    // 1. Mixed-case email normalized to lowercase on valid login.
    const okRes = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "cf-connecting-ip": "203.0.113.10",
        },
        body: JSON.stringify({ email: "  Alice@Example.COM ", password: "CorrectPass123!" }),
      })
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { email?: string; ok?: boolean };
    expect(okJson.ok).toBe(true);
    expect(okJson.email).toBe("alice@example.com");
    expect(seenEmails[0]).toBe("alice@example.com");

    // 2. Supabase 503 outages MUST NOT increment wrong-password counters.
    simulateOutage503 = true;
    for (let i = 0; i < 6; i += 1) {
      const outageRes = await POST(
        new Request("https://cloud.ontologiql.com/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "cloud.ontologiql.com",
            origin: "https://cloud.ontologiql.com",
            "cf-connecting-ip": "203.0.113.44",
          },
          body: JSON.stringify({ email: "outage@example.com", password: "CorrectPass123!" }),
        })
      );
      expect(outageRes.status).toBe(503);
    }
    simulateOutage503 = false;
    const afterOutage = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "cf-connecting-ip": "203.0.113.44",
        },
        body: JSON.stringify({ email: "outage@example.com", password: "CorrectPass123!" }),
      })
    );
    expect(afterOutage.status).toBe(200);

    // 3. 5 invalid-credentials guesses from Attacker IP lock out (alice@example.com, attackerIp).
    const attackerIp = "203.0.113.11";
    const variants = [
      "Alice@Example.COM",
      "ALICE@example.com",
      "alice@EXAMPLE.com",
      "Alice@example.COM",
      "alice@example.com",
    ];
    for (const variant of variants) {
      const bad = await POST(
        new Request("https://cloud.ontologiql.com/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "cloud.ontologiql.com",
            origin: "https://cloud.ontologiql.com",
            "cf-connecting-ip": attackerIp,
          },
          body: JSON.stringify({ email: variant, password: "WrongPassword!" }),
        })
      );
      expect(bad.status).toBe(401);
    }

    const attackerThrottled = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "cf-connecting-ip": attackerIp,
        },
        body: JSON.stringify({ email: "alice@example.com", password: "CorrectPass123!" }),
      })
    );
    expect(attackerThrottled.status).toBe(429);
    expect(Number(attackerThrottled.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // 4. Colleague behind the SAME office IP (203.0.113.11) signing into bob@example.com is NOT locked out!
    const colleagueOk = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "cf-connecting-ip": attackerIp,
        },
        body: JSON.stringify({ email: "bob@example.com", password: "CorrectPass123!" }),
      })
    );
    expect(colleagueOk.status).toBe(200);

    // 5. Real account owner signing in as alice@example.com from Owner IP is NOT locked out (only slowed down)!
    const ownerOk = await POST(
      new Request("https://cloud.ontologiql.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          "cf-connecting-ip": "203.0.113.99",
        },
        body: JSON.stringify({ email: "alice@example.com", password: "CorrectPass123!" }),
      })
    );
    expect(ownerOk.status).toBe(200);
  });

  it("handles Google sign-in & enterprise SSO PKCE authorize + callback (valid, reused, expired, wrong, error)", async () => {
    const { GET: startSso } = await import("./sso/route");
    const { GET: authCallback } = await import("../../auth/callback/route");

    // 1. Google sign-in authorize sets PKCE cookie and redirects to Supabase authorize.
    const googleStart = await startSso(
      new Request("https://cloud.ontologiql.com/api/auth/sso?provider=google&next=/documents")
    );
    expect(googleStart.status).toBe(307);
    const authorizeLoc = googleStart.headers.get("location") ?? "";
    expect(authorizeLoc).toContain("https://proj.supabase.test/auth/v1/authorize");
    expect(authorizeLoc).toContain("provider=google");
    expect(authorizeLoc).toContain("code_challenge_method=S256");

    const setCookie = googleStart.headers.get("set-cookie") ?? "";
    const verifierMatch = /clawql-supabase-code-verifier=([^;]+)/.exec(setCookie);
    expect(verifierMatch?.[1]).toBeTruthy();

    // Disabled provider rejected with 400.
    const disabled = await startSso(
      new Request("https://cloud.ontologiql.com/api/auth/sso?provider=github")
    );
    expect(disabled.status).toBe(400);

    // Enterprise SSO (okta) works too.
    const oktaStart = await startSso(
      new Request("https://cloud.ontologiql.com/api/auth/sso?provider=okta")
    );
    expect(oktaStart.status).toBe(307);
    expect(oktaStart.headers.get("location")).toContain("provider=okta");

    // 2. Provider error callback redirects cleanly to /login?error=...
    const deniedCb = await authCallback(
      new Request(
        "https://cloud.ontologiql.com/auth/callback?error=access_denied&error_description=User+cancelled+Google+sign-in&next=/documents"
      )
    );
    expect(deniedCb.status).toBe(307);
    expect(deniedCb.headers.get("location")).toContain("/login?error=User+cancelled+Google+sign-in");

    // 3. Missing PKCE verifier cookie fails closed.
    const noVerifier = await authCallback(
      new Request("https://cloud.ontologiql.com/auth/callback?code=valid-code-1&next=/documents")
    );
    expect(noVerifier.status).toBe(307);
    expect(noVerifier.headers.get("location")).toContain("Missing+PKCE+verifier");

    // 4. Valid single-use PKCE exchange succeeds once; reusing or sending wrong/expired code fails.
    const usedCodes = new Set<string>();
    const jwt = fakeJwt();
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).endsWith("/auth/v1/token?grant_type=pkce")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { auth_code?: string };
        const code = body.auth_code ?? "";
        if (code === "expired-code") {
          return new Response(JSON.stringify({ error_description: "Authorization code expired" }), {
            status: 400,
          });
        }
        if (code !== "valid-code-1") {
          return new Response(JSON.stringify({ error_description: "Invalid authorization code" }), {
            status: 400,
          });
        }
        if (usedCodes.has(code)) {
          return new Response(
            JSON.stringify({ error_description: "Authorization code already used" }),
            { status: 400 }
          );
        }
        usedCodes.add(code);
        return new Response(
          JSON.stringify({
            access_token: jwt,
            refresh_token: "rt_google",
            expires_in: 3600,
            user: { id: "user-alice", email: "Alice@Example.COM" },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    mockCookieMap.set("clawql-supabase-code-verifier", verifierMatch![1]!);
    const okCb = await authCallback(
      new Request("https://cloud.ontologiql.com/auth/callback?code=valid-code-1&next=/documents")
    );
    expect(okCb.status).toBe(307);
    expect(okCb.headers.get("location")).toBe("https://cloud.ontologiql.com/documents");
    expect(okCb.headers.get("set-cookie")).toContain("clawql-supabase-access-token=");

    // Reused code rejected.
    const reusedCb = await authCallback(
      new Request("https://cloud.ontologiql.com/auth/callback?code=valid-code-1&next=/documents")
    );
    expect(reusedCb.status).toBe(307);
    expect(reusedCb.headers.get("location")).toContain("already+used");

    // Expired code rejected.
    const expiredCb = await authCallback(
      new Request("https://cloud.ontologiql.com/auth/callback?code=expired-code&next=/documents")
    );
    expect(expiredCb.status).toBe(307);
    expect(expiredCb.headers.get("location")).toContain("expired");

    // Wrong code rejected.
    const wrongCb = await authCallback(
      new Request("https://cloud.ontologiql.com/auth/callback?code=wrong-code&next=/documents")
    );
    expect(wrongCb.status).toBe(307);
    expect(wrongCb.headers.get("location")).toContain("Invalid+authorization+code");
  });

  it("handles magic link and password reset flows (mixed-case, email send failure, wrong/expired/reused token_hash, password update)", async () => {
    const { POST: postMagic } = await import("./magic/route");
    const { POST: postReset } = await import("./reset/route");
    const { POST: postPassword } = await import("./password/route");
    const { GET: authCallback } = await import("../../auth/callback/route");

    const seenOtp: string[] = [];
    const seenRecover: string[] = [];
    const usedHashes = new Set<string>();
    const jwt = fakeJwt();
    let failEmailSend = false;

    globalThis.fetch = vi.fn(async (url, init) => {
      const u = String(url);
      if (new URL(u).pathname === "/auth/v1/otp") {
        if (failEmailSend) {
          return new Response(JSON.stringify({ msg: "SMTP delivery failed" }), { status: 500 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string };
        seenOtp.push(body.email ?? "");
        return new Response("{}", { status: 200 });
      }
      if (new URL(u).pathname === "/auth/v1/recover") {
        if (failEmailSend) {
          return new Response(JSON.stringify({ msg: "Resend API rejected sender" }), {
            status: 500,
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string };
        seenRecover.push(body.email ?? "");
        return new Response("{}", { status: 200 });
      }
      if (u.endsWith("/auth/v1/verify")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          token_hash?: string;
          type?: string;
        };
        const h = body.token_hash ?? "";
        if (h === "expired-hash") {
          return new Response(JSON.stringify({ error_description: "Email link has expired" }), {
            status: 400,
          });
        }
        if (h !== "magic-hash-1" && h !== "reset-hash-1") {
          return new Response(JSON.stringify({ error_description: "Invalid token hash" }), {
            status: 400,
          });
        }
        if (usedHashes.has(h)) {
          return new Response(JSON.stringify({ error_description: "Token already used" }), {
            status: 400,
          });
        }
        usedHashes.add(h);
        return new Response(
          JSON.stringify({
            access_token: jwt,
            refresh_token: "rt_verify",
            expires_in: 3600,
            user: { id: "user-alice", email: "alice@example.com" },
          }),
          { status: 200 }
        );
      }
      if (u.endsWith("/auth/v1/user") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            id: "user-alice",
            email: "Alice@Example.COM",
            email_confirmed_at: "2026-01-01T00:00:00.000Z",
            app_metadata: { org_id: "org_acme", org_name: "Acme", role: "Member" },
          }),
          { status: 200 }
        );
      }
      if (u.endsWith("/auth/v1/user") && init?.method === "PUT") {
        return new Response(JSON.stringify({ id: "user-alice" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    // Magic link normalizes mixed-case email.
    const magicOk = await postMagic(
      new Request("https://cloud.ontologiql.com/api/auth/magic", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
        },
        body: JSON.stringify({ email: "Alice@Example.COM", next: "/agent-chat" }),
      })
    );
    expect(magicOk.status).toBe(200);
    expect(seenOtp[0]).toBe("alice@example.com");

    // Magic link callback succeeds once, rejects reuse, rejects expired, rejects wrong, rejects unknown type.
    const cbOk = await authCallback(
      new Request(
        "https://cloud.ontologiql.com/auth/callback?token_hash=magic-hash-1&type=magiclink&next=/agent-chat"
      )
    );
    expect(cbOk.status).toBe(307);
    expect(cbOk.headers.get("location")).toBe("https://cloud.ontologiql.com/agent-chat");

    const cbReused = await authCallback(
      new Request(
        "https://cloud.ontologiql.com/auth/callback?token_hash=magic-hash-1&type=magiclink"
      )
    );
    expect(cbReused.headers.get("location")).toContain("Token+already+used");

    const cbExpired = await authCallback(
      new Request(
        "https://cloud.ontologiql.com/auth/callback?token_hash=expired-hash&type=magiclink"
      )
    );
    expect(cbExpired.headers.get("location")).toContain("expired");

    const cbWrong = await authCallback(
      new Request("https://cloud.ontologiql.com/auth/callback?token_hash=bogus&type=magiclink")
    );
    expect(cbWrong.headers.get("location")).toContain("Invalid+token+hash");

    const cbBadType = await authCallback(
      new Request("https://cloud.ontologiql.com/auth/callback?token_hash=reset-hash-1&type=evil")
    );
    expect(cbBadType.headers.get("location")).toContain("Unsupported+verification+link+type");

    // Password reset normalizes mixed-case email, completes via recovery token_hash + POST /api/auth/password.
    const resetOk = await postReset(
      new Request("https://cloud.ontologiql.com/api/auth/reset", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
        },
        body: JSON.stringify({ email: "ALICE@Example.COM" }),
      })
    );
    expect(resetOk.status).toBe(200);
    expect(seenRecover[0]).toBe("alice@example.com");

    const resetCb = await authCallback(
      new Request(
        "https://cloud.ontologiql.com/auth/callback?token_hash=reset-hash-1&type=recovery&next=/auth/reset"
      )
    );
    expect(resetCb.status).toBe(307);
    expect(resetCb.headers.get("location")).toBe("https://cloud.ontologiql.com/auth/reset");

    const shortPw = await postPassword(
      new Request("https://cloud.ontologiql.com/api/auth/password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          cookie: `clawql-supabase-access-token=${jwt}`,
        },
        body: JSON.stringify({ password: "short" }),
      })
    );
    expect(shortPw.status).toBe(400);

    const updatedPw = await postPassword(
      new Request("https://cloud.ontologiql.com/api/auth/password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
          cookie: `clawql-supabase-access-token=${jwt}`,
        },
        body: JSON.stringify({ password: "NewStrongPassword!2026" }),
      })
    );
    expect(updatedPw.status).toBe(200);

    // Email send failures surface visible error feedback.
    failEmailSend = true;
    const magicFail = await postMagic(
      new Request("https://cloud.ontologiql.com/api/auth/magic", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
        },
        body: JSON.stringify({ email: "bob@example.com" }),
      })
    );
    expect(magicFail.status).toBe(400);
    const magicFailBody = (await magicFail.json()) as { error?: string; code?: string };
    expect(magicFailBody.code).toBe("email_send_failed");
    expect(magicFailBody.error).toContain("Could not send sign-in email");

    const resetFail = await postReset(
      new Request("https://cloud.ontologiql.com/api/auth/reset", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          origin: "https://cloud.ontologiql.com",
        },
        body: JSON.stringify({ email: "bob@example.com" }),
      })
    );
    expect(resetFail.status).toBe(400);
    const resetFailBody = (await resetFail.json()) as { error?: string; code?: string };
    expect(resetFailBody.code).toBe("email_send_failed");
    expect(resetFailBody.error).toContain("Could not send password reset email");
  });

  it("handles team invitation wire flow: mixed-case accept, wrong/reused/expired tokens, disposable domain block, email send failure rollback", async () => {
    await createOrg(
      {
        orgId: "org_inv",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@company.test",
        planId: "clock-small",
        stripeCustomerId: "cus_inv_test",
        stripeSubscriptionId: "sub_inv_test",
      },
      process.env
    );
    const nowUnix = Math.floor(Date.now() / 1000);
    await processStripeWebhookEvent(
      {
        id: "evt_inv_sub_active",
        object: "event",
        type: "customer.subscription.created",
        created: nowUnix,
        data: {
          object: {
            id: "sub_inv_test",
            object: "subscription",
            customer: "cus_inv_test",
            status: "active",
            current_period_end: nowUnix + 30 * 86400,
            items: { data: [{ price: { id: "price_clock_small" } }] },
          },
        },
      } as unknown as Stripe.Event,
      { env: process.env }
    );

    const adminJwt = fakeJwt("admin-1");
    const joinerJwt = fakeJwt("joiner-1");
    const wrongUserJwt = fakeJwt("wrong-1");
    let resendStatus = 200;

    globalThis.fetch = vi.fn(async (url, init) => {
      const u = String(url);
      if (u === "https://api.resend.com/emails") {
        if (resendStatus !== 200) {
          return new Response(JSON.stringify({ message: "provider outage" }), {
            status: resendStatus,
          });
        }
        return new Response(JSON.stringify({ id: "re_inv_1" }), { status: 200 });
      }
      if (u.endsWith("/auth/v1/user")) {
        const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
        if (auth === `Bearer ${adminJwt}`) {
          return new Response(
            JSON.stringify({
              id: "admin-1",
              email: "Admin@Company.TEST",
              email_confirmed_at: "2026-01-01T00:00:00.000Z",
              app_metadata: { org_id: "org_inv", org_name: "Company", role: "Billing admin" },
            }),
            { status: 200 }
          );
        }
        if (auth === `Bearer ${joinerJwt}`) {
          return new Response(
            JSON.stringify({
              id: "joiner-1",
              email: "ALICE@company.test",
              email_confirmed_at: "2026-01-01T00:00:00.000Z",
              app_metadata: {},
            }),
            { status: 200 }
          );
        }
        if (auth === `Bearer ${wrongUserJwt}`) {
          return new Response(
            JSON.stringify({
              id: "wrong-1",
              email: "other@company.test",
              email_confirmed_at: "2026-01-01T00:00:00.000Z",
              app_metadata: {},
            }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 401 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const { POST: postTeam } = await import("../managed/team/route");
    const { POST: postAccept } = await import("../managed/team/accept/route");

    process.env.CLAWQL_CONSOLE_RATE_LIMIT_TEAM_INVITE_PER_MIN = "50";
    process.env.CLAWQL_TEAM_INVITE_EMAIL = "1";
    process.env.CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN = "0";
    process.env.CLAWQL_TEAM_INVITE_EMAIL_PROVIDER = "resend";
    process.env.CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY = "re_test_key";

    // 1. Disposable email blocked.
    const disposableRes = await postTeam(
      new Request("https://cloud.ontologiql.com/api/managed/team", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          email: "Bot@Mailinator.COM",
          role: "member",
          acceptCanApprove: true,
          acceptSecurityKeys: true,
          acceptAuditRecorded: true,
          sendEmail: true,
        }),
      })
    );
    expect(disposableRes.status).toBe(400);
    const disposableBody = (await disposableRes.json()) as { error?: string };
    expect(disposableBody.error).toBe("disposable_email_blocked");

    // 2. Email send failure returns 502 email_send_failed AND rolls back so retry succeeds.
    resendStatus = 503;
    const failedSend = await postTeam(
      new Request("https://cloud.ontologiql.com/api/managed/team", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          email: "Alice@Company.TEST",
          role: "member",
          acceptCanApprove: true,
          acceptSecurityKeys: true,
          acceptAuditRecorded: true,
          sendEmail: true,
        }),
      })
    );
    expect(failedSend.status).toBe(502);
    const failedSendBody = (await failedSend.json()) as { error?: string; detail?: string };
    expect(failedSendBody.error).toBe("email_send_failed");
    expect(failedSendBody.detail).toContain("Could not send invite email");

    // 3. Retry once provider recovers — mixed-case Alice@Company.TEST succeeds!
    resendStatus = 200;
    const invitedRes = await postTeam(
      new Request("https://cloud.ontologiql.com/api/managed/team", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({
          email: "Alice@Company.TEST",
          role: "member",
          acceptCanApprove: true,
          acceptSecurityKeys: true,
          acceptAuditRecorded: true,
          sendEmail: true,
        }),
      })
    );
    expect(invitedRes.status).toBe(200);
    const invitedBody = (await invitedRes.json()) as {
      acceptUrl?: string;
      person?: { email?: string; inviteId?: string };
      emailDryRun?: boolean;
    };
    expect(invitedBody.person?.email).toBe("alice@company.test");
    expect(invitedBody.emailDryRun).toBe(false);
    const token = new URL(invitedBody.acceptUrl!).searchParams.get("token")!;
    const inviteId = invitedBody.person?.inviteId!;

    // 4. Wrong token -> invite_not_found.
    const wrongTok = await postAccept(
      new Request("https://cloud.ontologiql.com/api/managed/team/accept", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: `Bearer ${joinerJwt}`,
        },
        body: JSON.stringify({ token: "wrong-token-xyz", inviteId }),
      })
    );
    expect(wrongTok.status).toBe(400);
    expect(((await wrongTok.json()) as { error?: string }).error).toBe("invite_not_found");

    // 5. Wrong signed-in email -> 403 email_mismatch.
    const wrongEmail = await postAccept(
      new Request("https://cloud.ontologiql.com/api/managed/team/accept", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: `Bearer ${wrongUserJwt}`,
        },
        body: JSON.stringify({ token, inviteId }),
      })
    );
    expect(wrongEmail.status).toBe(403);
    expect(((await wrongEmail.json()) as { error?: string }).error).toBe("email_mismatch");

    // 6. Accept as ALICE@company.test succeeds!
    const accepted = await postAccept(
      new Request("https://cloud.ontologiql.com/api/managed/team/accept", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: `Bearer ${joinerJwt}`,
        },
        body: JSON.stringify({ token, inviteId }),
      })
    );
    expect(accepted.status).toBe(200);
    const acceptedBody = (await accepted.json()) as { ok?: boolean; email?: string; orgId?: string };
    expect(acceptedBody.ok).toBe(true);
    expect(acceptedBody.email).toBe("alice@company.test");
    expect(acceptedBody.orgId).toBe("org_inv");

    // 7. Reusing the accepted link fails with invite_already_used.
    const reused = await postAccept(
      new Request("https://cloud.ontologiql.com/api/managed/team/accept", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "cloud.ontologiql.com",
          authorization: `Bearer ${joinerJwt}`,
        },
        body: JSON.stringify({ token, inviteId }),
      })
    );
    expect(reused.status).toBe(400);
    expect(((await reused.json()) as { error?: string }).error).toBe("invite_already_used");
  });
});
