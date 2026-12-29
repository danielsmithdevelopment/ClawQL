import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import {
  UNKNOWN_CLIENT_IP,
  clientIpFromForwardedFor,
  clientIpFromRequest,
  enforceManagedRateLimit,
  enforceManagedRateLimitAsync,
  enforceManagedRateLimitEffect,
  managedRateLimitBucketCountForTests,
  MANAGED_RATE_LIMIT_ROUTES,
  managedRateLimitBucketKeysForTests,
  managedRateLimitBudgets,
  managedRateLimitMaxBuckets,
  parseClientIpSource,
  resetManagedRateLimitBucketsForTests,
  takeTokenBucket,
} from "./rate-limit";

describe("managed rate-limit token bucket", () => {
  it("keeps the terminal budget separate from Agent Chat turns", () => {
    expect(managedRateLimitBudgets("agent-chat").userPerMin).toBe(30);
    expect(managedRateLimitBudgets("agent-chat-terminal").userPerMin).toBe(2400);
    const req = new Request("http://127.0.0.1/api/managed/agent-chat", { method: "POST" });
    for (let i = 0; i < 30; i += 1) {
      expect(
        enforceManagedRateLimit({ req, route: "agent-chat", userId: "user_terminal" })
      ).toBeNull();
    }
    expect(
      enforceManagedRateLimit({ req, route: "agent-chat", userId: "user_terminal" })?.status
    ).toBe(429);
    expect(
      enforceManagedRateLimit({
        req,
        route: "agent-chat-terminal",
        userId: "user_terminal",
      })
    ).toBeNull();
  });

  afterEach(() => {
    resetManagedRateLimitBucketsForTests();
  });

  it("allows burst up to capacity then denies", () => {
    const spec = { capacity: 3, refillPerMs: 0 };
    const t0 = 1_000_000;
    expect(takeTokenBucket("k", spec, t0).ok).toBe(true);
    expect(takeTokenBucket("k", spec, t0).ok).toBe(true);
    expect(takeTokenBucket("k", spec, t0).ok).toBe(true);
    const denied = takeTokenBucket("k", spec, t0);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.retryAfterSec).toBeGreaterThanOrEqual(1);
  });

  it("refills tokens over time", () => {
    const spec = { capacity: 2, refillPerMs: 2 / 60_000 };
    const t0 = 2_000_000;
    expect(takeTokenBucket("refill", spec, t0).ok).toBe(true);
    expect(takeTokenBucket("refill", spec, t0).ok).toBe(true);
    expect(takeTokenBucket("refill", spec, t0).ok).toBe(false);
    // After a full minute, capacity restored.
    expect(takeTokenBucket("refill", spec, t0 + 60_000).ok).toBe(true);
  });

  it("defaults CLAWQL_CLIENT_IP_SOURCE to none", () => {
    expect(parseClientIpSource({})).toEqual({ kind: "none" });
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "" })).toEqual({ kind: "none" });
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "bogus" })).toEqual({ kind: "none" });
  });

  it("parses CLAWQL_CLIENT_IP_SOURCE values", () => {
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "cloudflare" })).toEqual({
      kind: "cloudflare",
    });
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "vercel" })).toEqual({ kind: "vercel" });
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "real-ip" })).toEqual({
      kind: "real-ip",
    });
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "xff:1" })).toEqual({
      kind: "xff",
      trustedProxies: 1,
    });
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "xff:2" })).toEqual({
      kind: "xff",
      trustedProxies: 2,
    });
    expect(parseClientIpSource({ CLAWQL_CLIENT_IP_SOURCE: "xff:0" })).toEqual({ kind: "none" });
  });

  it("ignores cf-connecting-ip when source is none", () => {
    const req = new Request("http://127.0.0.1/org/delete", {
      headers: {
        "cf-connecting-ip": "198.51.100.20",
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
        "x-real-ip": "198.51.100.50",
      },
    });
    expect(clientIpFromRequest(req, {})).toBe(UNKNOWN_CLIENT_IP);
    expect(clientIpFromRequest(req, { CLAWQL_CLIENT_IP_SOURCE: "none" })).toBe(UNKNOWN_CLIENT_IP);
  });

  it("reads only cf-connecting-ip when source is cloudflare", () => {
    const req = new Request("http://127.0.0.1/org/delete", {
      headers: {
        "cf-connecting-ip": "198.51.100.20",
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
        "x-vercel-forwarded-for": "198.51.100.30",
      },
    });
    expect(clientIpFromRequest(req, { CLAWQL_CLIENT_IP_SOURCE: "cloudflare" })).toBe(
      "198.51.100.20"
    );
  });

  it("reads only x-vercel-forwarded-for when source is vercel", () => {
    const req = new Request("http://127.0.0.1/org/delete", {
      headers: {
        "cf-connecting-ip": "198.51.100.20",
        "x-vercel-forwarded-for": "198.51.100.30, 10.0.0.2",
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
      },
    });
    expect(clientIpFromRequest(req, { CLAWQL_CLIENT_IP_SOURCE: "vercel" })).toBe("198.51.100.30");
  });

  it("reads only x-real-ip when source is real-ip", () => {
    const req = new Request("http://127.0.0.1/org/delete", {
      headers: {
        "cf-connecting-ip": "198.51.100.20",
        "x-forwarded-for": "203.0.113.9",
        "x-real-ip": "198.51.100.50",
      },
    });
    expect(clientIpFromRequest(req, { CLAWQL_CLIENT_IP_SOURCE: "real-ip" })).toBe("198.51.100.50");
  });

  it("selects real client after single proxy that appends to a spoofed header", () => {
    // Proxy appends connecting peer — does NOT append its own address.
    // Chain: "<client-spoofed>, <real client>" with N=1 → last hop.
    expect(clientIpFromForwardedFor("203.0.113.9, 198.51.100.40", 1)).toBe("198.51.100.40");
    const req = new Request("http://127.0.0.1/org/delete", {
      headers: { "x-forwarded-for": "203.0.113.9, 198.51.100.40" },
    });
    expect(clientIpFromRequest(req, { CLAWQL_CLIENT_IP_SOURCE: "xff:1" })).toBe("198.51.100.40");
  });

  it("returns unknown when fewer XFF hops than trusted proxies", () => {
    expect(clientIpFromForwardedFor("203.0.113.9", 2)).toBeUndefined();
    expect(clientIpFromForwardedFor("203.0.113.9, 198.51.100.40", 3)).toBeUndefined();
    const req = new Request("http://127.0.0.1/org/delete", {
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    // One hop with xff:2 — do not fall back to left-most attacker hop.
    expect(clientIpFromRequest(req, { CLAWQL_CLIENT_IP_SOURCE: "xff:2" })).toBe(UNKNOWN_CLIENT_IP);
  });

  it("uses hops[len - N] for two trusted proxies without treating proxy self-IP as last hop", () => {
    // Two proxies: each appends the peer it saw → "spoofed, real-client, proxy1-as-seen-by-proxy2"
    expect(clientIpFromForwardedFor("203.0.113.9, 198.51.100.40, 192.0.2.10", 2)).toBe(
      "198.51.100.40"
    );
  });

  it("bounds the bucket map under many spoofed IPs", () => {
    const max = 500;
    const env = { CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS: String(max) };
    expect(managedRateLimitMaxBuckets(env)).toBe(max);
    const spec = { capacity: 1, refillPerMs: 0 };
    const t0 = 3_000_000;
    for (let i = 0; i < 100_000; i++) {
      takeTokenBucket(`org-delete:ip:203.0.113.${i % 256}.${Math.floor(i / 256)}`, spec, t0, env);
    }
    expect(managedRateLimitBucketCountForTests()).toBeLessThanOrEqual(max);
    expect(managedRateLimitBucketCountForTests()).toBe(max);
  });

  it("skips IP rate limit when source is none even if cf-connecting-ip is present", () => {
    const env = {
      CLAWQL_CLIENT_IP_SOURCE: "none",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_PER_MIN: "100",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_IP_PER_MIN: "1",
    };
    const mk = () =>
      new Request("http://127.0.0.1/org/delete", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.99" },
      });
    // IP budget is 1 — if IP were used, the second call would 429. With none, IP is skipped.
    expect(
      enforceManagedRateLimit({ req: mk(), route: "org-delete", userId: "u-a", env })
    ).toBeNull();
    expect(
      enforceManagedRateLimit({ req: mk(), route: "org-delete", userId: "u-b", env })
    ).toBeNull();
    expect(managedRateLimitBucketCountForTests()).toBe(2); // only per-user buckets
  });

  it("two users on unknown IP do not block each other via IP bucket", () => {
    const env = {
      CLAWQL_CLIENT_IP_SOURCE: "none",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_PER_MIN: "2",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_IP_PER_MIN: "1",
    };
    const req = new Request("http://127.0.0.1/org/delete", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    // Each user can use their full per-user budget; shared unknown IP must not bind them.
    expect(enforceManagedRateLimit({ req, route: "org-delete", userId: "user-1", env })).toBeNull();
    expect(enforceManagedRateLimit({ req, route: "org-delete", userId: "user-1", env })).toBeNull();
    expect(enforceManagedRateLimit({ req, route: "org-delete", userId: "user-2", env })).toBeNull();
    expect(enforceManagedRateLimit({ req, route: "org-delete", userId: "user-2", env })).toBeNull();
    // user-1 exhausted; user-2 still ok until their own limit
    const limitedU1 = enforceManagedRateLimit({
      req,
      route: "org-delete",
      userId: "user-1",
      env,
    });
    expect(limitedU1).not.toBeNull();
    expect(limitedU1!.status).toBe(429);
  });

  it("still enforces per-user budgets on signed-in routes", async () => {
    const env = {
      CLAWQL_CLIENT_IP_SOURCE: "cloudflare",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_PER_MIN: "2",
      // Generous IP so user bucket is the binding constraint across IPs.
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_IP_PER_MIN: "100",
    };
    const mk = (ip: string) =>
      new Request("http://127.0.0.1/org/delete", {
        method: "POST",
        headers: { "cf-connecting-ip": ip },
      });

    expect(
      enforceManagedRateLimit({ req: mk("198.51.100.1"), route: "org-delete", userId: "u1", env })
    ).toBeNull();
    expect(
      enforceManagedRateLimit({ req: mk("198.51.100.2"), route: "org-delete", userId: "u1", env })
    ).toBeNull();
    const limited = enforceManagedRateLimit({
      req: mk("198.51.100.3"),
      route: "org-delete",
      userId: "u1",
      env,
    });
    expect(limited).not.toBeNull();
    expect(limited!.status).toBe(429);
  });

  it("enforces per-IP then per-user budgets with 429 JSON", async () => {
    const env = {
      CLAWQL_CLIENT_IP_SOURCE: "cloudflare",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_PER_MIN: "2",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_IP_PER_MIN: "2",
    };
    const budgets = managedRateLimitBudgets("org-delete", env);
    expect(budgets.userPerMin).toBe(2);
    expect(budgets.ipPerMin).toBe(2);

    const mk = () =>
      new Request("http://127.0.0.1/org/delete", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.4" },
      });

    expect(
      enforceManagedRateLimit({ req: mk(), route: "org-delete", userId: "u1", env })
    ).toBeNull();
    expect(
      enforceManagedRateLimit({ req: mk(), route: "org-delete", userId: "u1", env })
    ).toBeNull();
    const limited = enforceManagedRateLimit({
      req: mk(),
      route: "org-delete",
      userId: "u1",
      env,
    });
    expect(limited).not.toBeNull();
    expect(limited!.status).toBe(429);
    const body = (await limited!.json()) as {
      error: string;
      code: string;
      route: string;
      retryAfterSec: number;
    };
    expect(body.code).toBe("rate_limited");
    expect(body.route).toBe("org-delete");
    expect(body.error).toMatch(/too many requests/i);
    expect(body.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(limited!.headers.get("retry-after")).toBeTruthy();
  });

  it("Effect form fails with ManagedRateLimitError when limited", async () => {
    const env = {
      CLAWQL_CLIENT_IP_SOURCE: "cloudflare",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_EXPORT_PER_MIN: "1",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_EXPORT_IP_PER_MIN: "1",
    };
    const req = new Request("http://127.0.0.1/org/export", {
      headers: { "cf-connecting-ip": "192.0.2.10" },
    });
    await Effect.runPromise(
      enforceManagedRateLimitEffect({ req, route: "org-export", userId: "u2", env })
    );
    const exit = await Effect.runPromiseExit(
      enforceManagedRateLimitEffect({ req, route: "org-export", userId: "u2", env })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("applies the same tight budget to audit-export", async () => {
    const env = {
      CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_PER_MIN: "1",
      CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_EXPORT_IP_PER_MIN: "1",
    };
    const req = new Request("http://127.0.0.1/org/audit/export", {
      headers: { "x-forwarded-for": "203.0.113.50" },
    });
    await Effect.runPromise(
      enforceManagedRateLimitEffect({ req, route: "audit-export", userId: "u-audit", env })
    );
    const exit = await Effect.runPromiseExit(
      enforceManagedRateLimitEffect({ req, route: "audit-export", userId: "u-audit", env })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("applies a tight budget to audit-verify", async () => {
    const env = {
      CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_VERIFY_PER_MIN: "1",
      CLAWQL_CONSOLE_RATE_LIMIT_AUDIT_VERIFY_IP_PER_MIN: "1",
    };
    const req = new Request("http://127.0.0.1/api/managed/audit", {
      headers: { "x-forwarded-for": "203.0.113.51" },
    });
    await Effect.runPromise(
      enforceManagedRateLimitEffect({ req, route: "audit-verify", userId: "u-verify", env })
    );
    const exit = await Effect.runPromiseExit(
      enforceManagedRateLimitEffect({ req, route: "audit-verify", userId: "u-verify", env })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("applies CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER to defaults", () => {
    const base = managedRateLimitBudgets("team-invite", {});
    const scaled = managedRateLimitBudgets("team-invite", {
      CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER: "2",
    });
    expect(scaled.userPerMin).toBe(base.userPerMin * 2);
    expect(scaled.ipPerMin).toBe(base.ipPerMin * 2);
  });

  it("enforceManagedRateLimitAsync enforces limits in local file mode without Postgres", async () => {
    const env: NodeJS.ProcessEnv = {
      CLAWQL_CLIENT_IP_SOURCE: "cloudflare",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_EXPORT_PER_MIN: "3",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_EXPORT_IP_PER_MIN: "10",
    };
    const mk = () =>
      new Request("http://127.0.0.1/org/export", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.88" },
      });

    expect(
      await enforceManagedRateLimitAsync({ req: mk(), route: "org-export", userId: "u-async", env })
    ).toBeNull();
    expect(
      await enforceManagedRateLimitAsync({ req: mk(), route: "org-export", userId: "u-async", env })
    ).toBeNull();
    expect(
      await enforceManagedRateLimitAsync({ req: mk(), route: "org-export", userId: "u-async", env })
    ).toBeNull();
    const blocked = await enforceManagedRateLimitAsync({
      req: mk(),
      route: "org-export",
      userId: "u-async",
      env,
    });
    expect(blocked?.status).toBe(429);
  });

  describe("bucket keys never hold plaintext", () => {
    const rawIp = "198.51.100.77";
    const rawEmail = "private.alice@acme.example";
    const hostedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CLIENT_IP_SOURCE: "cloudflare",
      CLAWQL_RATE_LIMIT_HMAC_SECRET: "dash-test-hmac-secret-0123456789abcdef",
      CLAWQL_CONSOLE_RATE_LIMIT_ROUTE_ADDED_LATER_PER_MIN: "5",
    };
    const request = () =>
      new Request("https://cloud.ontologiql.com/api/x", {
        method: "POST",
        headers: { "cf-connecting-ip": rawIp },
      });
    // A route added later must be covered without being listed anywhere.
    const routes = [
      ...MANAGED_RATE_LIMIT_ROUTES,
      "route-added-later" as (typeof MANAGED_RATE_LIMIT_ROUTES)[number],
    ];

    it("hashes the IP and caller on every route, including one nobody listed", () => {
      expect(routes.length).toBeGreaterThan(25);
      for (const route of routes) {
        for (const userId of [rawIp, `pair:${rawEmail}|${rawIp}`, "runner-secret-token"]) {
          resetManagedRateLimitBucketsForTests();
          enforceManagedRateLimit({ req: request(), route, userId, env: hostedEnv });
          const stored = managedRateLimitBucketKeysForTests();
          expect(stored).toHaveLength(2);
          for (const key of stored) {
            expect(key).toMatch(/^[a-z-]+:(ip|user):hmac_v1:[0-9a-f]{64}$/);
          }
          expect(stored.join()).not.toContain(rawIp);
        }
      }
    });

    it("fails closed on every route in hosted mode without the dedicated secret", async () => {
      const env = {
        ...hostedEnv,
        CLAWQL_RATE_LIMIT_HMAC_SECRET: undefined,
        CLAWQL_CONNECTION_SECRETS_KEY: "0".repeat(64),
        CLAWQL_SESSION_SECRET: "s".repeat(64),
        CLAWQL_SUPABASE_JWT_SECRET: "j".repeat(64),
      };
      for (const route of routes) {
        expect(() => enforceManagedRateLimit({ req: request(), route, env })).toThrow(
          /CLAWQL_RATE_LIMIT_HMAC_SECRET/
        );
        await expect(enforceManagedRateLimitAsync({ req: request(), route, env })).rejects.toThrow(
          /CLAWQL_RATE_LIMIT_HMAC_SECRET/
        );
      }
      expect(managedRateLimitBucketKeysForTests()).toEqual([]);
    });
  });
});
