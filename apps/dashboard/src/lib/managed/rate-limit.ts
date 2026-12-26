/**
 * Managed console sensitive-route rate limits — in-process token bucket.
 *
 * Defaults (burst capacity ≈ sustained requests per minute):
 * | route            | per-user | per-IP  |
 * |------------------|----------|---------|
 * | org-export       | 3 / min  | 6 / min |
 * | audit-export     | 3 / min  | 6 / min |
 * | audit-verify     | 10 / min | 20 / min |
 * | org-delete       | 5 / min  | 10 / min |
 * | security-keys    | 20 / min | 40 / min |
 * | team-invite      | 10 / min | 20 / min |
 * | review-passkey   | 30 / min | 60 / min |
 * | api-keys         | 20 / min | 40 / min |
 * | connections      | 20 / min | 40 / min |
 * | impersonation    | 10 / min | 20 / min |
 * | billing-portal   | 10 / min | 20 / min |
 * | session-control  | 10 / min | 20 / min |
 * | memory           | 10 / min | 20 / min |
 * | agent-chat       | 30 / min | 60 / min |
 * | agent-chat-terminal | 2400 / min | 4800 / min |
 * | secrets-manager  | 20 / min | 40 / min |
 * | runners          | 30 / min | 60 / min |
 * | runner-pair      | 10 / min | 20 / min |
 * | runner-commands  | 120 / min | 240 / min |
 * | runner-events    | 600 / min | 1200 / min |
 * | runner-hello     | 30 / min | 60 / min |
 *
 * Override any row with `CLAWQL_CONSOLE_RATE_LIMIT_<ROUTE>_PER_MIN` (user budget);
 * IP budget is 2× user unless `CLAWQL_CONSOLE_RATE_LIMIT_<ROUTE>_IP_PER_MIN` is set.
 * `CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER` scales all defaults (e.g. `2` for lab traffic).
 *
 * Both user and IP buckets must allow the request (when IP is known). Fail closed on
 * limit (HTTP 429). When client IP is unknown, **skip the IP bucket** and rely on
 * per-user limits (these routes are signed-in) — do not share one `unknown` IP bucket.
 *
 * ## Client IP selection (`CLAWQL_CLIENT_IP_SOURCE`)
 *
 * Do **not** unconditionally trust `cf-connecting-ip`, `x-vercel-forwarded-for`, or
 * `x-real-ip`. Operators must set **exactly one** source:
 *
 * | Value            | Header / logic |
 * |------------------|----------------|
 * | `none` (default) | Always unknown — IP limit skipped |
 * | `cloudflare`     | `cf-connecting-ip` only |
 * | `vercel`         | first hop of `x-vercel-forwarded-for` only |
 * | `xff:<N>`        | `X-Forwarded-For` with N trusted proxies (see below) |
 * | `real-ip`        | `x-real-ip` only |
 *
 * Invalid / empty values behave as `none`.
 *
 * ### XFF hop math (`xff:<N>`)
 *
 * A reverse proxy **appends the connecting peer IP**; it does **not** append its own.
 * With one trusted proxy and a client-spoofed left hop:
 * `"<client-spoofed>, <real client>"` → real client is `hops[len - N]` (N=1 → last hop).
 * When there are fewer hops than N, return unknown (do **not** fall back to the
 * left-most attacker-controlled hop).
 *
 * Production (Cloudflare in front of the managed console): set
 * `CLAWQL_CLIENT_IP_SOURCE=cloudflare`.
 *
 * ## Bucket map bound
 *
 * In-process buckets are an LRU capped by `CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS`
 * (default **10_000**). Idle/full-again entries are dropped on access when space is
 * needed so spoofed IPs cannot grow memory unboundedly. Per-user buckets still apply
 * on signed-in routes when `userId` is passed.
 */
import { join } from "node:path";

import {
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateSystemDatabaseUrl,
  updateJsonObject,
} from "clawql-core";
import { Data, Effect } from "effect";

export type ManagedRateLimitRoute =
  | "org-export"
  | "audit-export"
  | "audit-verify"
  | "org-delete"
  | "security-keys"
  | "team-invite"
  | "review-passkey"
  | "api-keys"
  | "connections"
  | "impersonation"
  | "billing-portal"
  | "session-control"
  | "memory"
  | "agent-chat"
  | "agent-chat-terminal"
  | "secrets-manager"
  | "account-delete"
  | "passkey-recovery"
  | "runners"
  | "runner-pair"
  | "runner-commands"
  | "runner-events"
  | "runner-hello";

/** Sentinel when no trusted client IP can be derived. */
export const UNKNOWN_CLIENT_IP = "unknown";

export type ClientIpSource =
  | { readonly kind: "none" }
  | { readonly kind: "cloudflare" }
  | { readonly kind: "vercel" }
  | { readonly kind: "xff"; readonly trustedProxies: number }
  | { readonly kind: "real-ip" };

type BucketState = {
  tokens: number;
  updatedAtMs: number;
  capacity: number;
};

type BucketSpec = {
  capacity: number;
  /** Tokens added per millisecond. */
  refillPerMs: number;
};

const DEFAULT_USER_PER_MIN: Record<ManagedRateLimitRoute, number> = {
  "org-export": 3,
  "audit-export": 3,
  "audit-verify": 10,
  "org-delete": 5,
  "security-keys": 20,
  "team-invite": 10,
  "review-passkey": 30,
  "api-keys": 20,
  connections: 20,
  impersonation: 10,
  "billing-portal": 10,
  "session-control": 10,
  memory: 10,
  "agent-chat": 30,
  "agent-chat-terminal": 2400,
  "secrets-manager": 20,
  "account-delete": 5,
  "passkey-recovery": 10,
  runners: 30,
  "runner-pair": 10,
  "runner-commands": 120,
  "runner-events": 600,
  "runner-hello": 30,
};

/** Default max distinct bucket keys (IP + user) retained in-process. */
export const DEFAULT_MAX_RATE_LIMIT_BUCKETS = 10_000;

/**
 * Insertion-order Map used as LRU: re-set on touch moves key to MRU (end);
 * delete from the front when over capacity.
 */
const buckets = new Map<string, BucketState>();

function envTruthyMultiplier(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 1;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function routeEnvKey(route: ManagedRateLimitRoute): string {
  return route.replace(/-/g, "_").toUpperCase();
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Parse `CLAWQL_CLIENT_IP_SOURCE`. Default / invalid → `{ kind: "none" }`.
 *
 * Accepted: `none` | `cloudflare` | `vercel` | `real-ip` | `xff:<N>` (N ≥ 1).
 */
export function parseClientIpSource(env: NodeJS.ProcessEnv = process.env): ClientIpSource {
  const raw = env.CLAWQL_CLIENT_IP_SOURCE?.trim().toLowerCase();
  if (!raw || raw === "none") return { kind: "none" };
  if (raw === "cloudflare") return { kind: "cloudflare" };
  if (raw === "vercel") return { kind: "vercel" };
  if (raw === "real-ip") return { kind: "real-ip" };
  const xffMatch = /^xff:(\d+)$/.exec(raw);
  if (xffMatch) {
    const n = Number.parseInt(xffMatch[1]!, 10);
    if (Number.isFinite(n) && n >= 1) return { kind: "xff", trustedProxies: n };
  }
  return { kind: "none" };
}

/** Cap for in-process token-bucket keys. */
export function managedRateLimitMaxBuckets(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(
    env.CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS,
    DEFAULT_MAX_RATE_LIMIT_BUCKETS
  );
}

/** Resolve per-minute budgets for a route (user + IP). */
export function managedRateLimitBudgets(
  route: ManagedRateLimitRoute,
  env: NodeJS.ProcessEnv = process.env
): { userPerMin: number; ipPerMin: number } {
  const mult = envTruthyMultiplier(env.CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER);
  const key = routeEnvKey(route);
  const baseUser = DEFAULT_USER_PER_MIN[route];
  const userRaw = parsePositiveInt(env[`CLAWQL_CONSOLE_RATE_LIMIT_${key}_PER_MIN`], baseUser);
  const userPerMin = Math.max(1, Math.floor(userRaw * mult));
  const ipExplicit = env[`CLAWQL_CONSOLE_RATE_LIMIT_${key}_IP_PER_MIN`];
  if (ipExplicit !== undefined && ipExplicit.trim() !== "") {
    // Explicit IP budget is absolute (not multiplied again).
    return { userPerMin, ipPerMin: Math.max(1, parsePositiveInt(ipExplicit, userPerMin * 2)) };
  }
  return { userPerMin, ipPerMin: Math.max(1, userPerMin * 2) };
}

function perMinuteToSpec(perMin: number): BucketSpec {
  const capacity = Math.max(1, perMin);
  const windowMs = 60_000;
  return {
    capacity,
    refillPerMs: capacity / windowMs,
  };
}

function clipIp(value: string): string {
  return value.trim().slice(0, 128);
}

/**
 * Pick client IP from XFF for N trusted proxies.
 *
 * Proxies append the connecting peer; they do not append their own address.
 * Real client is at `hops[hops.length - trustedCount]`. Returns undefined when
 * `trustedCount` is &lt; 1 or there are fewer hops than trusted proxies.
 */
export function clientIpFromForwardedFor(xff: string, trustedCount: number): string | undefined {
  if (trustedCount < 1) return undefined;
  const hops = xff
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  if (hops.length < trustedCount) {
    // Fewer hops than trusted proxies — do not use a left-most attacker hop.
    return undefined;
  }
  const idx = hops.length - trustedCount;
  return clipIp(hops[idx]!);
}

/**
 * Client IP for rate keys — reads **only** the header/logic selected by
 * `CLAWQL_CLIENT_IP_SOURCE` (default `none` → {@link UNKNOWN_CLIENT_IP}).
 */
export function clientIpFromRequest(req: Request, env: NodeJS.ProcessEnv = process.env): string {
  const source = parseClientIpSource(env);

  switch (source.kind) {
    case "none":
      return UNKNOWN_CLIENT_IP;
    case "cloudflare": {
      const cf = req.headers.get("cf-connecting-ip")?.trim();
      return cf ? clipIp(cf) : UNKNOWN_CLIENT_IP;
    }
    case "vercel": {
      const vercel = req.headers.get("x-vercel-forwarded-for")?.trim();
      if (!vercel) return UNKNOWN_CLIENT_IP;
      const first = vercel.split(",")[0]?.trim();
      return first ? clipIp(first) : UNKNOWN_CLIENT_IP;
    }
    case "xff": {
      const xff = req.headers.get("x-forwarded-for");
      if (!xff) return UNKNOWN_CLIENT_IP;
      return clientIpFromForwardedFor(xff, source.trustedProxies) ?? UNKNOWN_CLIENT_IP;
    }
    case "real-ip": {
      const realIp = req.headers.get("x-real-ip")?.trim();
      return realIp ? clipIp(realIp) : UNKNOWN_CLIENT_IP;
    }
  }
}

function touchLru(key: string, state: BucketState): void {
  buckets.delete(key);
  buckets.set(key, state);
}

/** Drop fully refilled buckets idle for ≥1 minute before hard LRU eviction. */
function evictIdleFullBuckets(nowMs: number): number {
  let evicted = 0;
  for (const [key, state] of buckets) {
    if (state.tokens >= state.capacity && nowMs - state.updatedAtMs >= 60_000) {
      buckets.delete(key);
      evicted += 1;
    }
  }
  return evicted;
}

function evictLruUntilRoom(maxEntries: number): number {
  let evicted = 0;
  while (buckets.size >= maxEntries) {
    const lru = buckets.keys().next().value as string | undefined;
    if (lru === undefined) break;
    buckets.delete(lru);
    evicted += 1;
  }
  return evicted;
}

/**
 * Classic token bucket. Returns whether a token was taken and how long to wait
 * when empty (seconds, ceil). Map size is bounded (LRU + idle eviction).
 */
export function takeTokenBucket(
  key: string,
  spec: BucketSpec,
  nowMs: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): { ok: true } | { ok: false; retryAfterSec: number } {
  const maxEntries = managedRateLimitMaxBuckets(env);
  let state = buckets.get(key);
  if (!state) {
    if (buckets.size >= maxEntries) {
      evictIdleFullBuckets(nowMs);
    }
    if (buckets.size >= maxEntries) {
      evictLruUntilRoom(maxEntries);
    }
    state = { tokens: spec.capacity, updatedAtMs: nowMs, capacity: spec.capacity };
    buckets.set(key, state);
  } else {
    if (nowMs > state.updatedAtMs) {
      const elapsed = nowMs - state.updatedAtMs;
      state.tokens = Math.min(spec.capacity, state.tokens + elapsed * spec.refillPerMs);
      state.updatedAtMs = nowMs;
      state.capacity = spec.capacity;
    }
    touchLru(key, state);
  }

  if (state.tokens >= 1) {
    state.tokens -= 1;
    return { ok: true };
  }

  const need = 1 - state.tokens;
  const waitMs = spec.refillPerMs > 0 ? need / spec.refillPerMs : 60_000;
  return { ok: false, retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)) };
}

export class ManagedRateLimitError extends Data.TaggedError("ManagedRateLimitError")<{
  readonly route: ManagedRateLimitRoute;
  readonly retryAfterSec: number;
  readonly message: string;
}> {}

export type EnforceManagedRateLimitInput = {
  readonly req: Request;
  readonly route: ManagedRateLimitRoute;
  /** When set, also consume the per-user bucket. */
  readonly userId?: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
};

/**
 * Consume IP (+ optional user) budgets. Returns a 429 Response when limited,
 * otherwise null.
 *
 * When {@link clientIpFromRequest} yields {@link UNKNOWN_CLIENT_IP}, the IP
 * bucket is skipped so unknown clients do not share one bucket.
 */
export function enforceManagedRateLimit(input: EnforceManagedRateLimitInput): Response | null {
  const env = input.env ?? process.env;
  const budgets = managedRateLimitBudgets(input.route, env);
  const now = input.nowMs ?? Date.now();
  const ip = clientIpFromRequest(input.req, env);

  if (ip !== UNKNOWN_CLIENT_IP) {
    const ipResult = takeTokenBucket(
      `${input.route}:ip:${ip}`,
      perMinuteToSpec(budgets.ipPerMin),
      now,
      env
    );
    if (!ipResult.ok) {
      return rateLimitedResponse(input.route, ipResult.retryAfterSec);
    }
  }

  if (input.userId?.trim()) {
    const userResult = takeTokenBucket(
      `${input.route}:user:${input.userId.trim()}`,
      perMinuteToSpec(budgets.userPerMin),
      now,
      env
    );
    if (!userResult.ok) {
      return rateLimitedResponse(input.route, userResult.retryAfterSec);
    }
  }

  return null;
}

export function rateLimitedResponse(route: ManagedRateLimitRoute, retryAfterSec: number): Response {
  return Response.json(
    {
      error: "Too many requests — try again shortly",
      code: "rate_limited",
      route,
      retryAfterSec,
    },
    {
      status: 429,
      headers: {
        "retry-after": String(retryAfterSec),
        "cache-control": "no-store",
      },
    }
  );
}

type SerializedBuckets = Record<string, BucketState>;

function rateLimitStatePath(route: ManagedRateLimitRoute, env: NodeJS.ProcessEnv): string {
  return join(resolveStateHome(env), "Dashboard", "rate-limit", `${route}.json`);
}

function shouldUseSharedPostgresRateLimit(
  route: ManagedRateLimitRoute,
  env: NodeJS.ProcessEnv
): boolean {
  if (!stateSystemDatabaseUrl(env)) return false;
  return shouldUsePostgresJsonState(rateLimitStatePath(route, env), env);
}

function parseStoredBuckets(raw: Record<string, unknown> | null): SerializedBuckets {
  const out: SerializedBuckets = {};
  const map =
    raw?.buckets && typeof raw.buckets === "object" && !Array.isArray(raw.buckets)
      ? (raw.buckets as Record<string, unknown>)
      : {};
  for (const [key, val] of Object.entries(map)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const row = val as Record<string, unknown>;
    const tokens = typeof row.tokens === "number" && Number.isFinite(row.tokens) ? row.tokens : 0;
    const updatedAtMs =
      typeof row.updatedAtMs === "number" && Number.isFinite(row.updatedAtMs) ? row.updatedAtMs : 0;
    const capacity =
      typeof row.capacity === "number" && Number.isFinite(row.capacity) && row.capacity > 0
        ? row.capacity
        : 1;
    out[key] = { tokens, updatedAtMs, capacity };
  }
  return out;
}

function pruneBucketsRecord(
  record: SerializedBuckets,
  nowMs: number,
  maxEntries: number,
  keepKeys: ReadonlySet<string>
): void {
  for (const [key, state] of Object.entries(record)) {
    if (keepKeys.has(key)) continue;
    const elapsed = Math.max(0, nowMs - state.updatedAtMs);
    const refilled = Math.min(state.capacity, state.tokens + elapsed * (state.capacity / 60_000));
    if (refilled >= state.capacity && elapsed >= 60_000) {
      delete record[key];
    }
  }
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return;
  keys.sort((a, b) => (record[a]?.updatedAtMs ?? 0) - (record[b]?.updatedAtMs ?? 0));
  let excess = keys.length - maxEntries;
  for (const key of keys) {
    if (excess <= 0) break;
    if (keepKeys.has(key)) continue;
    delete record[key];
    excess -= 1;
  }
}

function consumeFromRecord(
  record: SerializedBuckets,
  key: string,
  spec: BucketSpec,
  nowMs: number
): { ok: true } | { ok: false; retryAfterSec: number } {
  const existing = record[key];
  let state: BucketState;
  if (!existing) {
    state = { tokens: spec.capacity, updatedAtMs: nowMs, capacity: spec.capacity };
  } else {
    let tokens = existing.tokens;
    let updatedAtMs = existing.updatedAtMs;
    if (nowMs > updatedAtMs) {
      const elapsed = nowMs - updatedAtMs;
      tokens = Math.min(spec.capacity, tokens + elapsed * spec.refillPerMs);
      updatedAtMs = nowMs;
    }
    state = { tokens, updatedAtMs, capacity: spec.capacity };
  }
  if (state.tokens >= 1) {
    state.tokens -= 1;
    record[key] = state;
    return { ok: true };
  }
  record[key] = state;
  const need = 1 - state.tokens;
  const waitMs = spec.refillPerMs > 0 ? need / spec.refillPerMs : 60_000;
  return { ok: false, retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)) };
}

/**
 * Shared async rate-limit check. Uses Postgres `clawql_state` when
 * `CLAWQL_STATE_DATABASE_URL` (+ system URL) is configured so multiple console
 * replicas enforce ONE shared quota; falls back to in-process buckets otherwise
 * or on transient database errors.
 */
export async function enforceManagedRateLimitAsync(
  input: EnforceManagedRateLimitInput
): Promise<Response | null> {
  const env = input.env ?? process.env;
  if (!shouldUseSharedPostgresRateLimit(input.route, env)) {
    return enforceManagedRateLimit(input);
  }
  const budgets = managedRateLimitBudgets(input.route, env);
  const now = input.nowMs ?? Date.now();
  const ip = clientIpFromRequest(input.req, env);
  const ipKey = ip !== UNKNOWN_CLIENT_IP ? `${input.route}:ip:${ip}` : null;
  const userId = input.userId?.trim() || null;
  const userKey = userId ? `${input.route}:user:${userId}` : null;
  if (!ipKey && !userKey) return null;

  const keepKeys = new Set<string>();
  if (ipKey) keepKeys.add(ipKey);
  if (userKey) keepKeys.add(userKey);

  const maxEntries = managedRateLimitMaxBuckets(env);
  const storePath = rateLimitStatePath(input.route, env);
  let deniedRetryAfterSec: number | null = null;

  try {
    await updateJsonObject(
      storePath,
      (current) => {
        deniedRetryAfterSec = null;
        const stored = parseStoredBuckets(current);
        pruneBucketsRecord(stored, now, maxEntries, keepKeys);

        if (ipKey) {
          const ipRes = consumeFromRecord(stored, ipKey, perMinuteToSpec(budgets.ipPerMin), now);
          if (!ipRes.ok) {
            deniedRetryAfterSec = ipRes.retryAfterSec;
            return { buckets: stored };
          }
        }

        if (userKey) {
          const userRes = consumeFromRecord(
            stored,
            userKey,
            perMinuteToSpec(budgets.userPerMin),
            now
          );
          if (!userRes.ok) {
            deniedRetryAfterSec = userRes.retryAfterSec;
            return { buckets: stored };
          }
        }

        return { buckets: stored };
      },
      env
    );
  } catch (err) {
    console.error(
      `[managed-rate-limit] Postgres bucket update failed for ${input.route}; falling back to local bucket: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return enforceManagedRateLimit(input);
  }

  return deniedRetryAfterSec !== null
    ? rateLimitedResponse(input.route, deniedRetryAfterSec)
    : null;
}

/** Effect form — fails with ManagedRateLimitError when limited. */
export const enforceManagedRateLimitEffect = (
  input: EnforceManagedRateLimitInput
): Effect.Effect<void, ManagedRateLimitError> =>
  Effect.promise(() => enforceManagedRateLimitAsync(input)).pipe(
    Effect.flatMap((res) => {
      if (!res) return Effect.void;
      return Effect.fail(
        new ManagedRateLimitError({
          route: input.route,
          retryAfterSec: Number(res.headers.get("retry-after") ?? "1") || 1,
          message: "Too many requests — try again shortly",
        })
      );
    })
  );

/** @internal test helper */
export function resetManagedRateLimitBucketsForTests(): void {
  buckets.clear();
}

/** @internal test helper — current distinct bucket key count. */
export function managedRateLimitBucketCountForTests(): number {
  return buckets.size;
}
