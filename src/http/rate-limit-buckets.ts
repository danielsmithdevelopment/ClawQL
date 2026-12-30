/** What the gateway's own rate limiters share: fixed-window buckets and their keys. */

import { isHostedGatewayMode } from "clawql-api";
import {
  hashInProcessRateLimitKey,
  hashRateLimitBucketKey,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
} from "clawql-core";

export type RateLimitBucket = { count: number; resetAt: number };

/** Buckets of this process. All windows have the same length, so the oldest bucket ends first. */
export class RateLimitBuckets<Bucket extends RateLimitBucket = RateLimitBucket> {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly windowMs: number,
    private readonly create: (resetAt: number) => Bucket
  ) {}

  /** The bucket of the current window. Drops the oldest ones when there are too many. */
  current(key: string, now: number, maxBuckets: number): Bucket {
    const found = this.buckets.get(key);
    if (found && now < found.resetAt) return found;
    this.buckets.delete(key);
    for (const [oldest, bucket] of this.buckets) {
      if (this.buckets.size < maxBuckets && now < bucket.resetAt) break;
      this.buckets.delete(oldest);
    }
    const bucket = this.create(now + this.windowMs);
    this.buckets.set(key, bucket);
    return bucket;
  }

  get(key: string): Bucket | undefined {
    return this.buckets.get(key);
  }

  delete(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }

  get size(): number {
    return this.buckets.size;
  }

  keys(): string[] {
    return [...this.buckets.keys()];
  }

  entries(): IterableIterator<[string, Bucket]> {
    return this.buckets.entries();
  }
}

export type RateLimitBucketKey = {
  readonly key: string;
  /** The bucket lives in Postgres, and every gateway counts into it. */
  readonly shared: boolean;
};

const warnedLimits = new Set<string>();

/**
 * Key for a client address. The address itself is never kept.
 *
 * A self-hosted gateway on Postgres that has no HMAC secret keeps limiting, but
 * per process: without the secret there is nothing safe to share between replicas.
 */
export function rateLimitBucketKey(
  clientIp: string,
  env: NodeJS.ProcessEnv,
  limitName: string
): RateLimitBucketKey {
  if (!stateDatabaseUrl(env) || !stateSystemDatabaseUrl(env)) {
    return { key: hashInProcessRateLimitKey(`ip:${clientIp}`), shared: false };
  }
  try {
    return { key: hashRateLimitBucketKey(`ip:${clientIp}`, env), shared: true };
  } catch (err) {
    if (isHostedGatewayMode(env)) throw err;
    if (!warnedLimits.has(limitName)) {
      warnedLimits.add(limitName);
      console.warn(
        `[${limitName}-rate-limit] CLAWQL_RATE_LIMIT_HMAC_SECRET is not set; ${limitName} limits are per process, not shared between replicas.`
      );
    }
    return { key: hashInProcessRateLimitKey(`ip:${clientIp}`), shared: false };
  }
}
