import type { Request, Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createWebhookRateLimiter,
  enforceWebhookRateLimit,
  enforceWebhookRateLimitAsync,
  resetWebhookRateLimitBucketsForTests,
  webhookRateLimitBucketCountForTests,
  webhookRateLimitBucketKeysForTests,
} from "./webhook-rate-limit.js";

function mockReq(ip = "203.0.113.10"): Request {
  return {
    ip,
    headers: {},
    socket: { remoteAddress: ip },
    app: { get: () => false },
  } as unknown as Request;
}

function mockRes(): {
  res: Response;
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
} {
  const state = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
  };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      state.body = payload;
      return res;
    },
    setHeader(name: string, value: string) {
      state.headers[name.toLowerCase()] = String(value);
      return res;
    },
    getHeader(name: string) {
      return state.headers[name.toLowerCase()];
    },
    header(name: string, value: string) {
      state.headers[name.toLowerCase()] = String(value);
      return res;
    },
  } as unknown as Response;
  return {
    res,
    get statusCode() {
      return state.statusCode;
    },
    get body() {
      return state.body;
    },
    headers: state.headers,
  };
}

describe("webhook rate limit (file / in-process mode)", () => {
  const savedLimit = process.env.CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN;
  const savedDb = process.env.CLAWQL_STATE_DATABASE_URL;

  afterEach(() => {
    resetWebhookRateLimitBucketsForTests();
    if (savedLimit === undefined) delete process.env.CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN;
    else process.env.CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN = savedLimit;
    if (savedDb === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
    else process.env.CLAWQL_STATE_DATABASE_URL = savedDb;
  });

  it("enforces synchronous fixed-window quota and returns 429 on overflow", () => {
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    process.env.CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN = "3";

    for (let i = 0; i < 3; i += 1) {
      const m = mockRes();
      expect(enforceWebhookRateLimit(mockReq("198.51.100.1"), m.res)).toBe(true);
      expect(m.statusCode).toBe(200);
    }

    const blocked = mockRes();
    expect(enforceWebhookRateLimit(mockReq("198.51.100.1"), blocked.res)).toBe(false);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.body).toEqual({ ok: false, error: "rate limit exceeded" });
  });

  it("enforces async fixed-window quota and resets after the window expires", async () => {
    const env: NodeJS.ProcessEnv = {
      CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN: "3",
    };
    const t0 = 1_700_000_000_000;

    for (let i = 0; i < 3; i += 1) {
      const m = mockRes();
      expect(
        await enforceWebhookRateLimitAsync(mockReq("198.51.100.2"), m.res, { nowMs: t0, env })
      ).toBe(true);
    }

    const denied = mockRes();
    expect(
      await enforceWebhookRateLimitAsync(mockReq("198.51.100.2"), denied.res, { nowMs: t0, env })
    ).toBe(false);
    expect(denied.statusCode).toBe(429);

    const afterReset = mockRes();
    expect(
      await enforceWebhookRateLimitAsync(mockReq("198.51.100.2"), afterReset.res, {
        nowMs: t0 + 60_001,
        env,
      })
    ).toBe(true);
  });

  it("bounds in-process buckets under many distinct client IPs", async () => {
    const env: NodeJS.ProcessEnv = {
      CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN: "10",
      CLAWQL_WEBHOOK_RATE_LIMIT_MAX_BUCKETS: "25",
    };
    const t0 = 1_700_000_100_000;

    for (let i = 0; i < 100; i += 1) {
      const m = mockRes();
      await enforceWebhookRateLimitAsync(mockReq(`203.0.113.${i}`), m.res, { nowMs: t0, env });
    }
    expect(webhookRateLimitBucketCountForTests()).toBeLessThanOrEqual(25);
  });

  it("createWebhookRateLimiter enforces quota through express-rate-limit middleware", async () => {
    const env: NodeJS.ProcessEnv = {
      CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN: "2",
    };
    const limiter = createWebhookRateLimiter(env);

    const invoke = async (ip: string): Promise<{ nextCalled: boolean; statusCode: number }> => {
      const req = mockReq(ip);
      const m = mockRes();
      let nextCalled = false;
      await new Promise<void>((resolve, reject) => {
        void Promise.resolve(
          limiter(req, m.res, (err?: unknown) => {
            if (err) {
              reject(err);
              return;
            }
            nextCalled = true;
            resolve();
          })
        )
          .then(() => {
            if (!nextCalled && m.statusCode === 429) resolve();
          })
          .catch(reject);
      });
      return { nextCalled, statusCode: m.statusCode };
    };

    expect(await invoke("198.51.100.77")).toEqual({ nextCalled: true, statusCode: 200 });
    expect(await invoke("198.51.100.77")).toEqual({ nextCalled: true, statusCode: 200 });
    expect(await invoke("198.51.100.77")).toEqual({ nextCalled: false, statusCode: 429 });
  });

  it("never keeps the client IP in a bucket key", async () => {
    const ip = "198.51.100.91";
    const env: NodeJS.ProcessEnv = { CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN: "5" };
    await enforceWebhookRateLimitAsync(mockReq(ip), mockRes().res, { env });
    enforceWebhookRateLimit(mockReq(ip), mockRes().res);
    const limiter = createWebhookRateLimiter(env);
    await new Promise<void>((resolve) => {
      void limiter(mockReq(ip), mockRes().res, () => resolve());
    });
    const keys = webhookRateLimitBucketKeysForTests();
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.join()).not.toContain(ip);
  });

  describe("on Postgres without CLAWQL_RATE_LIMIT_HMAC_SECRET", () => {
    const postgres: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      CLAWQL_STATE_DATABASE_URL: "postgres://user:pass@127.0.0.1:1/none",
      CLAWQL_STATE_SYSTEM_DATABASE_URL: "postgres://user:pass@127.0.0.1:1/none",
      CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN: "1",
    };

    it("refuses in hosted mode", async () => {
      await expect(
        enforceWebhookRateLimitAsync(mockReq(), mockRes().res, {
          env: { ...postgres, CLAWQL_MANAGED_MULTI_TENANT: "1" },
        })
      ).rejects.toThrow(/CLAWQL_RATE_LIMIT_HMAC_SECRET/);
    });

    it("keeps limiting per process when self-hosted", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const call = () => enforceWebhookRateLimitAsync(mockReq(), mockRes().res, { env: postgres });
      expect(await call()).toBe(true);
      expect(await call()).toBe(false);
      expect(webhookRateLimitBucketKeysForTests().join()).not.toContain("203.0.113.10");
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });
});
