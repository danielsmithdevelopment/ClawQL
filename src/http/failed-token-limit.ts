/**
 * Limits failed tokens, per client address and over all addresses.
 *
 * Every token is still checked. Many customers can share one address, so a valid token
 * must work whatever else comes from there. Only the answer to a failed one changes, from
 * 401 to 429, and it no longer gets an audit entry of its own. One entry per minute says
 * how many there were.
 *
 * With the shared Postgres state, the gateways count together. A failed token must stay
 * cheap, so they exchange their counts once per second and not for each request.
 */

import type { IncomingMessage } from "node:http";
import { recordAuthFailureLimitedMetric } from "clawql-api";
import { emitAuthEventEffect, type AuthEventSink } from "clawql-auth/gateway";
import {
  consumePostgresRateLimit,
  hashInProcessRateLimitKey,
  trustedClientIpFromHeaders,
} from "clawql-core";
import { Effect } from "effect";
import { ipKeyGenerator } from "express-rate-limit";

import {
  RateLimitBuckets,
  rateLimitBucketKey,
  type RateLimitBucket,
  type RateLimitBucketKey,
} from "./rate-limit-buckets.js";

const WINDOW_MS = 60_000;
const EXCHANGE_MS = 1_000;
/** The addresses with the most new failures are exchanged first. The rest wait their turn. */
const MAX_EXCHANGED = 50;
const MAX_BUCKETS = 10_000;
const SCOPE = "failed-token";
/** Not an address, so no client can have it. */
const ALL_CLIENTS = "all clients";

type FailureBucket = RateLimitBucket & {
  /** Part of `count` that the other gateways do not know yet. */
  unsent: number;
  shared: boolean;
};

export type FailedTokenAnswer = { readonly retryAfterSeconds: number };

export type FailedTokenLimit = {
  /** Count one failed token. Returns how to refuse it when that was one too many. */
  readonly fail: (req: IncomingMessage) => FailedTokenAnswer | undefined;
  /** Write the summary entry now. Call it before the audit log closes. */
  readonly flushSummaryEffect: () => Effect.Effect<void>;
};

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The connecting address, unless the operator names a trusted proxy header. */
function clientAddress(req: IncomingMessage, env: NodeJS.ProcessEnv): string {
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    return Array.isArray(value) ? value.join(",") : value;
  };
  const address = trustedClientIpFromHeaders(header, env) ?? req.socket.remoteAddress;
  return address ? ipKeyGenerator(address) : "unknown";
}

/** A hosted gateway without the HMAC secret does not start, so this only counts here then. */
function bucketKey(address: string, env: NodeJS.ProcessEnv): RateLimitBucketKey {
  try {
    return rateLimitBucketKey(address, env, SCOPE);
  } catch {
    return { key: hashInProcessRateLimitKey(address), shared: false };
  }
}

export function createFailedTokenLimit(
  sink: AuthEventSink,
  env: NodeJS.ProcessEnv = process.env
): FailedTokenLimit {
  const perClient = positiveInt(env.CLAWQL_AUTH_FAILURE_LIMIT_PER_MIN, 120);
  const overall = positiveInt(env.CLAWQL_AUTH_FAILURE_LIMIT_OVERALL_PER_MIN, 3_000);
  const buckets = new RateLimitBuckets<FailureBucket>(WINDOW_MS, (resetAt) => ({
    count: 0,
    unsent: 0,
    shared: false,
    resetAt,
  }));
  let exchangeTimer: NodeJS.Timeout | undefined;
  let exchangeFailedAt = Number.NEGATIVE_INFINITY;
  let limited: { count: number; clients: Set<string>; since: string } | undefined;

  const bucketOf = (address: string): { key: string; bucket: FailureBucket } => {
    const { key, shared } = bucketKey(address, env);
    const bucket = buckets.current(key, Date.now(), MAX_BUCKETS);
    bucket.shared = shared;
    return { key, bucket };
  };

  const exchange = async (): Promise<void> => {
    const changed = [...buckets.entries()]
      .filter(([, bucket]) => bucket.shared && bucket.unsent > 0)
      .sort(([, a], [, b]) => b.unsent - a.unsent)
      .slice(0, MAX_EXCHANGED);
    for (const [key, bucket] of changed) {
      const amount = bucket.unsent;
      bucket.unsent = 0;
      try {
        const total = await consumePostgresRateLimit({
          scope: SCOPE,
          bucketKey: key,
          windowMs: WINDOW_MS,
          limit: perClient,
          amount,
          env,
        });
        bucket.count = total.count + bucket.unsent;
      } catch (cause) {
        bucket.unsent += amount;
        if (Date.now() - exchangeFailedAt >= WINDOW_MS) {
          exchangeFailedAt = Date.now();
          const reason = cause instanceof Error ? cause.message : String(cause);
          console.error(`[${SCOPE}-rate-limit] counting in this process only: ${reason}`);
        }
        return;
      }
    }
  };

  const exchangeSoon = (): void => {
    exchangeTimer ??= setTimeout(() => {
      void exchange().finally(() => {
        exchangeTimer = undefined;
        const waiting = [...buckets.entries()].some(
          ([, bucket]) => bucket.shared && bucket.unsent > 0 && Date.now() < bucket.resetAt
        );
        if (waiting) exchangeSoon();
      });
    }, EXCHANGE_MS).unref();
  };

  const count = (bucket: FailureBucket): void => {
    bucket.count += 1;
    if (!bucket.shared) return;
    bucket.unsent += 1;
    exchangeSoon();
  };

  const flushSummaryEffect = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (!limited) return Effect.void;
      const { count, clients, since } = limited;
      limited = undefined;
      console.warn(
        `[clawql-mcp-http] ${count} failed tokens from ${clients.size} address(es) got 429 since ${since}`
      );
      return emitAuthEventEffect(sink, {
        type: "AUTH_FAILURES_LIMITED",
        count,
        clients: clients.size,
        since,
        timestamp: new Date().toISOString(),
      });
    });

  const refuse = (
    limit: "client" | "overall",
    clientKey: string,
    bucket: FailureBucket
  ): FailedTokenAnswer => {
    recordAuthFailureLimitedMetric(limit);
    if (!limited) {
      limited = { count: 0, clients: new Set(), since: new Date().toISOString() };
      setTimeout(() => void Effect.runPromise(flushSummaryEffect()), WINDOW_MS).unref();
    }
    limited.count += 1;
    if (limited.clients.size < MAX_BUCKETS) limited.clients.add(clientKey);
    return { retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1_000)) };
  };

  return {
    fail: (req) => {
      const client = bucketOf(clientAddress(req, env));
      if (client.bucket.count >= perClient) return refuse("client", client.key, client.bucket);
      // One flooding address stops here, and so cannot use up what all others may fail.
      const all = bucketOf(ALL_CLIENTS);
      if (all.bucket.count >= overall) return refuse("overall", client.key, all.bucket);
      count(client.bucket);
      count(all.bucket);
      return undefined;
    },
    flushSummaryEffect,
  };
}
