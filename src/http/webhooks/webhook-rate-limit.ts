/**
 * Webhook rate limiting — express-rate-limit for CodeQL js/missing-rate-limiting recognition,
 * plus enforceWebhookRateLimit / enforceWebhookRateLimitAsync for handlers analyzed in isolation.
 *
 * When `CLAWQL_STATE_DATABASE_URL` (+ `CLAWQL_STATE_SYSTEM_DATABASE_URL`) is set,
 * buckets are persisted in shared Postgres JSON state (`Web/webhook-rate-limit.json`)
 * with bounded pruning of expired windows so multiple gateway replicas enforce ONE quota.
 */

import { join } from "node:path";

import {
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateSystemDatabaseUrl,
  updateJsonObject,
} from "clawql-core";
import type { Request, Response } from "express";
import rateLimit, { type ClientRateLimitInfo, type Options, type Store } from "express-rate-limit";

type Bucket = { count: number; resetAt: number };
type SerializedWebhookBuckets = Record<string, Bucket>;

const DEFAULT_WINDOW_MS = 60_000;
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

function webhookRateLimitStatePath(env: NodeJS.ProcessEnv): string {
  return join(resolveStateHome(env), "Web", "webhook-rate-limit.json");
}

function shouldUseSharedPostgresWebhookRateLimit(env: NodeJS.ProcessEnv): boolean {
  if (!stateSystemDatabaseUrl(env)) return false;
  return shouldUsePostgresJsonState(webhookRateLimitStatePath(env), env);
}

function parseStoredBuckets(raw: Record<string, unknown> | null): SerializedWebhookBuckets {
  const out: SerializedWebhookBuckets = {};
  const map =
    raw?.buckets && typeof raw.buckets === "object" && !Array.isArray(raw.buckets)
      ? (raw.buckets as Record<string, unknown>)
      : {};
  for (const [key, val] of Object.entries(map)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const row = val as Record<string, unknown>;
    const count =
      typeof row.count === "number" && Number.isFinite(row.count) && row.count >= 0 ? row.count : 0;
    const resetAt =
      typeof row.resetAt === "number" && Number.isFinite(row.resetAt) ? row.resetAt : 0;
    out[key] = { count, resetAt };
  }
  return out;
}

function pruneRecordBuckets(
  record: SerializedWebhookBuckets,
  now: number,
  maxBuckets: number,
  keepKey?: string
): void {
  for (const [key, bucket] of Object.entries(record)) {
    if (key === keepKey) continue;
    if (now >= bucket.resetAt) {
      delete record[key];
    }
  }
  const keys = Object.keys(record);
  if (keys.length <= maxBuckets) return;
  keys.sort((a, b) => (record[a]?.resetAt ?? 0) - (record[b]?.resetAt ?? 0));
  let excess = keys.length - maxBuckets;
  for (const key of keys) {
    if (excess <= 0) break;
    if (key === keepKey) continue;
    delete record[key];
    excess -= 1;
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
  readonly key: string;
  readonly windowMs: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Bucket> {
  const env = input.env ?? process.env;
  const now = input.nowMs ?? Date.now();
  if (!shouldUseSharedPostgresWebhookRateLimit(env)) {
    return incrementLocalBucket(input.key, input.windowMs, now, env);
  }
  const maxBuckets = webhookRateLimitMaxBuckets(env);
  const storePath = webhookRateLimitStatePath(env);
  let updated: Bucket = { count: 1, resetAt: now + input.windowMs };
  try {
    await updateJsonObject(
      storePath,
      (current) => {
        const stored = parseStoredBuckets(current);
        pruneRecordBuckets(stored, now, maxBuckets, input.key);
        const existing = stored[input.key];
        const next: Bucket =
          !existing || now >= existing.resetAt
            ? { count: 1, resetAt: now + input.windowMs }
            : { count: existing.count + 1, resetAt: existing.resetAt };
        stored[input.key] = next;
        updated = next;
        return { buckets: stored };
      },
      env
    );
    return updated;
  } catch (err) {
    console.error(
      `[webhook-rate-limit] Postgres bucket update failed; falling back to local bucket: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return incrementLocalBucket(input.key, input.windowMs, now, env);
  }
}

async function decrementSharedBucket(key: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!shouldUseSharedPostgresWebhookRateLimit(env)) {
    const existing = buckets.get(key);
    if (existing && existing.count > 0) existing.count -= 1;
    return;
  }
  const storePath = webhookRateLimitStatePath(env);
  try {
    await updateJsonObject(
      storePath,
      (current) => {
        const stored = parseStoredBuckets(current);
        const existing = stored[key];
        if (existing && existing.count > 0) {
          stored[key] = { count: existing.count - 1, resetAt: existing.resetAt };
        }
        return { buckets: stored };
      },
      env
    );
  } catch {
    const existing = buckets.get(key);
    if (existing && existing.count > 0) existing.count -= 1;
  }
}

async function resetSharedBucketKey(key: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!shouldUseSharedPostgresWebhookRateLimit(env)) {
    buckets.delete(key);
    return;
  }
  const storePath = webhookRateLimitStatePath(env);
  try {
    await updateJsonObject(
      storePath,
      (current) => {
        const stored = parseStoredBuckets(current);
        delete stored[key];
        return { buckets: stored };
      },
      env
    );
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
    async increment(key: string): Promise<ClientRateLimitInfo> {
      const activeEnv = env ?? process.env;
      const bucket = await incrementSharedBucket({ key, windowMs, env: activeEnv });
      return {
        totalHits: bucket.count,
        resetTime: new Date(bucket.resetAt),
      };
    },
    async decrement(key: string): Promise<void> {
      await decrementSharedBucket(key, env ?? process.env);
    },
    async resetKey(key: string): Promise<void> {
      await resetSharedBucketKey(key, env ?? process.env);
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
  const key = req.ip ?? "unknown";
  const bucket = incrementLocalBucket(key, DEFAULT_WINDOW_MS, Date.now(), process.env);
  if (bucket.count > max) {
    res.status(429).json({ ok: false, error: "rate limit exceeded" });
    return false;
  }
  return true;
}

/**
 * Shared async webhook rate-limit check. Uses Postgres `clawql_state` when
 * `CLAWQL_STATE_DATABASE_URL` (+ system URL) is set so multiple gateways enforce
 * ONE shared quota; falls back to in-process buckets otherwise or on DB errors.
 * Returns false after sending 429 when the client IP exceeded the webhook quota.
 */
export async function enforceWebhookRateLimitAsync(
  req: Request,
  res: Response,
  options?: { readonly nowMs?: number; readonly env?: NodeJS.ProcessEnv }
): Promise<boolean> {
  const env = options?.env ?? process.env;
  const max = webhookRateLimitPerMinute(env);
  const key = req.ip ?? "unknown";
  const bucket = await incrementSharedBucket({
    key,
    windowMs: DEFAULT_WINDOW_MS,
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
