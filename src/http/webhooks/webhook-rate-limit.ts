/**
 * Webhook rate limiting — express-rate-limit for CodeQL js/missing-rate-limiting recognition,
 * plus enforceWebhookRateLimit / enforceWebhookRateLimitAsync for handlers analyzed in isolation.
 *
 * When `CLAWQL_STATE_DATABASE_URL` (+ `CLAWQL_STATE_SYSTEM_DATABASE_URL`) is set,
 * buckets are updated atomically per key in Postgres `clawql_rate_limits`
 * (`INSERT ... ON CONFLICT DO UPDATE`, no cross-client row contention) so
 * multiple gateway replicas enforce ONE shared quota.
 *
 * Bucket keys are keyed HMAC digests of the client IP; the address itself is never
 * stored. Hosted mode requires `CLAWQL_RATE_LIMIT_HMAC_SECRET` and has no fallback.
 */

import { isHostedGatewayMode } from "clawql-api";
import {
  consumePostgresRateLimit,
  decrementPostgresRateLimit,
  hashInProcessRateLimitKey,
  hashRateLimitBucketKey,
  resetPostgresRateLimitKey,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
} from "clawql-core";
import type { Request, Response } from "express";
import rateLimit, { type ClientRateLimitInfo, type Options, type Store } from "express-rate-limit";

type Bucket = { count: number; resetAt: number };

const DEFAULT_WINDOW_MS = 60_000;
const WEBHOOK_RATE_LIMIT_SCOPE = "webhook";
export const DEFAULT_MAX_WEBHOOK_RATE_LIMIT_BUCKETS = 10_000;

const buckets = new Map<string, Bucket>();

function webhookRateLimitPerMinute(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN ?? "120", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120;
}

function webhookRateLimitMaxBuckets(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.CLAWQL_WEBHOOK_RATE_LIMIT_MAX_BUCKETS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_WEBHOOK_RATE_LIMIT_BUCKETS;
}

function shouldUseSharedPostgresWebhookRateLimit(env: NodeJS.ProcessEnv): boolean {
  return Boolean(stateDatabaseUrl(env) && stateSystemDatabaseUrl(env));
}

type WebhookBucketKey = {
  readonly key: string;
  readonly shared: boolean;
};

let warnedMissingHmacSecret = false;

/**
 * A self-hosted gateway on Postgres that has no HMAC secret keeps limiting, but
 * per process: without the secret there is nothing safe to share between replicas.
 */
function webhookBucketKey(clientIp: string, env: NodeJS.ProcessEnv): WebhookBucketKey {
  if (!shouldUseSharedPostgresWebhookRateLimit(env)) {
    return { key: hashInProcessRateLimitKey(`ip:${clientIp}`), shared: false };
  }
  try {
    return { key: hashRateLimitBucketKey(`ip:${clientIp}`, env), shared: true };
  } catch (err) {
    if (isHostedGatewayMode(env)) throw err;
    if (!warnedMissingHmacSecret) {
      warnedMissingHmacSecret = true;
      console.warn(
        "[webhook-rate-limit] CLAWQL_RATE_LIMIT_HMAC_SECRET is not set; webhook limits are per process, not shared between replicas."
      );
    }
    return { key: hashInProcessRateLimitKey(`ip:${clientIp}`), shared: false };
  }
}

function pruneLocalBuckets(now: number, maxBuckets: number, keepKey?: string): void {
  for (const [key, bucket] of buckets) {
    if (key === keepKey) continue;
    if (now >= bucket.resetAt) {
      buckets.delete(key);
    }
  }
  if (buckets.size < maxBuckets) return;
  const entries = [...buckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
  for (const [key] of entries) {
    if (buckets.size < maxBuckets) break;
    if (key === keepKey) continue;
    buckets.delete(key);
  }
}

function incrementLocalBucket(
  key: string,
  windowMs: number,
  now: number,
  env: NodeJS.ProcessEnv
): Bucket {
  const maxBuckets = webhookRateLimitMaxBuckets(env);
  let bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (buckets.size >= maxBuckets) {
      pruneLocalBuckets(now, maxBuckets, key);
    }
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  return { count: bucket.count, resetAt: bucket.resetAt };
}

async function incrementSharedBucket(input: {
  readonly clientIp: string;
  readonly windowMs: number;
  readonly limit: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Bucket> {
  const env = input.env ?? process.env;
  const now = input.nowMs ?? Date.now();
  const { key, shared } = webhookBucketKey(input.clientIp, env);
  if (!shared) {
    return incrementLocalBucket(key, input.windowMs, now, env);
  }
  try {
    const res = await consumePostgresRateLimit({
      scope: WEBHOOK_RATE_LIMIT_SCOPE,
      bucketKey: key,
      windowMs: input.windowMs,
      limit: input.limit,
      nowMs: now,
      env,
    });
    return { count: res.count, resetAt: res.expiresAtMs };
  } catch (err) {
    console.error(
      `[webhook-rate-limit] Postgres bucket update failed; falling back to local bucket: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return incrementLocalBucket(key, input.windowMs, now, env);
  }
}

async function decrementSharedBucket(clientIp: string, env: NodeJS.ProcessEnv): Promise<void> {
  const { key, shared } = webhookBucketKey(clientIp, env);
  if (!shared) {
    const existing = buckets.get(key);
    if (existing && existing.count > 0) existing.count -= 1;
    return;
  }
  try {
    await decrementPostgresRateLimit({
      scope: WEBHOOK_RATE_LIMIT_SCOPE,
      bucketKey: key,
      env,
    });
  } catch {
    const existing = buckets.get(key);
    if (existing && existing.count > 0) existing.count -= 1;
  }
}

async function resetSharedBucketKey(clientIp: string, env: NodeJS.ProcessEnv): Promise<void> {
  const { key, shared } = webhookBucketKey(clientIp, env);
  if (!shared) {
    buckets.delete(key);
    return;
  }
  try {
    await resetPostgresRateLimitKey({
      scope: WEBHOOK_RATE_LIMIT_SCOPE,
      bucketKey: key,
      env,
    });
  } catch {
    buckets.delete(key);
  }
}

function createWebhookRateLimitStore(env?: NodeJS.ProcessEnv): Store {
  let windowMs = DEFAULT_WINDOW_MS;
  return {
    localKeys: false,
    init(options: Options): void {
      windowMs = options.windowMs;
    },
    async increment(clientIp: string): Promise<ClientRateLimitInfo> {
      const activeEnv = env ?? process.env;
      const bucket = await incrementSharedBucket({
        clientIp,
        windowMs,
        limit: webhookRateLimitPerMinute(activeEnv),
        env: activeEnv,
      });
      return {
        totalHits: bucket.count,
        resetTime: new Date(bucket.resetAt),
      };
    },
    async decrement(clientIp: string): Promise<void> {
      await decrementSharedBucket(clientIp, env ?? process.env);
    },
    async resetKey(clientIp: string): Promise<void> {
      await resetSharedBucketKey(clientIp, env ?? process.env);
    },
  };
}

/** Express middleware factory for inbound webhook POST routes. */
export function createWebhookRateLimiter(env?: NodeJS.ProcessEnv) {
  return rateLimit({
    windowMs: DEFAULT_WINDOW_MS,
    max: () => webhookRateLimitPerMinute(env ?? process.env),
    standardHeaders: true,
    legacyHeaders: false,
    store: createWebhookRateLimitStore(env),
    handler: (_req, res) => {
      res.status(429).json({ ok: false, error: "rate limit exceeded" });
    },
  });
}

/**
 * Synchronous per-IP fixed-window quota check (in-process fallback for synchronous callers).
 * Prefer {@link enforceWebhookRateLimitAsync} in async handlers so multi-replica deployments
 * share one Postgres-backed quota.
 */
export function enforceWebhookRateLimit(req: Request, res: Response): boolean {
  const max = webhookRateLimitPerMinute();
  const key = hashInProcessRateLimitKey(`ip:${req.ip ?? "unknown"}`);
  const bucket = incrementLocalBucket(key, DEFAULT_WINDOW_MS, Date.now(), process.env);
  if (bucket.count > max) {
    res.status(429).json({ ok: false, error: "rate limit exceeded" });
    return false;
  }
  return true;
}

/**
 * Shared async webhook rate-limit check. Uses atomic per-key Postgres
 * `clawql_rate_limits` when `CLAWQL_STATE_DATABASE_URL` (+ system URL) is set
 * so multiple gateways enforce ONE shared quota; falls back to in-process
 * buckets otherwise or on DB errors.
 * Returns false after sending 429 when the client IP exceeded the webhook quota.
 */
export async function enforceWebhookRateLimitAsync(
  req: Request,
  res: Response,
  options?: { readonly nowMs?: number; readonly env?: NodeJS.ProcessEnv }
): Promise<boolean> {
  const env = options?.env ?? process.env;
  const max = webhookRateLimitPerMinute(env);
  const bucket = await incrementSharedBucket({
    clientIp: req.ip ?? "unknown",
    windowMs: DEFAULT_WINDOW_MS,
    limit: max,
    nowMs: options?.nowMs,
    env,
  });
  if (bucket.count > max) {
    res.status(429).json({ ok: false, error: "rate limit exceeded" });
    return false;
  }
  return true;
}

/** @internal test helper */
export function resetWebhookRateLimitBucketsForTests(): void {
  buckets.clear();
}

/** @internal test helper */
export function webhookRateLimitBucketCountForTests(): number {
  return buckets.size;
}

/** @internal test helper */
export function webhookRateLimitBucketKeysForTests(): string[] {
  return [...buckets.keys()];
}
