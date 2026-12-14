import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import {
  clientIpFromRequest,
  enforceManagedRateLimit,
  enforceManagedRateLimitEffect,
  managedRateLimitBudgets,
  resetManagedRateLimitBucketsForTests,
  takeTokenBucket,
} from "./rate-limit";

describe("managed rate-limit token bucket", () => {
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

  it("reads client IP from X-Forwarded-For first hop", () => {
    const req = new Request("http://127.0.0.1/org/delete", {
      headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
    });
    expect(clientIpFromRequest(req)).toBe("203.0.113.9");
  });

  it("enforces per-IP then per-user budgets with 429 JSON", async () => {
    const env = {
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_PER_MIN: "2",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_DELETE_IP_PER_MIN: "2",
    };
    const budgets = managedRateLimitBudgets("org-delete", env);
    expect(budgets.userPerMin).toBe(2);
    expect(budgets.ipPerMin).toBe(2);

    const mk = () =>
      new Request("http://127.0.0.1/org/delete", {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.4" },
      });

    expect(enforceManagedRateLimit({ req: mk(), route: "org-delete", userId: "u1", env })).toBeNull();
    expect(enforceManagedRateLimit({ req: mk(), route: "org-delete", userId: "u1", env })).toBeNull();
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
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_EXPORT_PER_MIN: "1",
      CLAWQL_CONSOLE_RATE_LIMIT_ORG_EXPORT_IP_PER_MIN: "1",
    };
    const req = new Request("http://127.0.0.1/org/export", {
      headers: { "x-forwarded-for": "192.0.2.10" },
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

  it("applies CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER to defaults", () => {
    const base = managedRateLimitBudgets("team-invite", {});
    const scaled = managedRateLimitBudgets("team-invite", {
      CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER: "2",
    });
    expect(scaled.userPerMin).toBe(base.userPerMin * 2);
    expect(scaled.ipPerMin).toBe(base.ipPerMin * 2);
  });
});
