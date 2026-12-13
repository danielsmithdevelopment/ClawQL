/**
 * Managed console sensitive-route rate limits — in-process token bucket.
 *
 * Defaults (burst capacity ≈ sustained requests per minute):
 * | route            | per-user | per-IP  |
 * |------------------|----------|---------|
 * | org-export       | 3 / min  | 6 / min |
 * | org-delete       | 5 / min  | 10 / min |
 * | security-keys    | 20 / min | 40 / min |
 * | team-invite      | 10 / min | 20 / min |
 * | review-passkey   | 30 / min | 60 / min |
 * | api-keys         | 20 / min | 40 / min |
 * | impersonation    | 10 / min | 20 / min |
 * | billing-portal   | 10 / min | 20 / min |
 * | session-control  | 10 / min | 20 / min |
 *
 * Override any row with `CLAWQL_CONSOLE_RATE_LIMIT_<ROUTE>_PER_MIN` (user budget);
 * IP budget is 2× user unless `CLAWQL_CONSOLE_RATE_LIMIT_<ROUTE>_IP_PER_MIN` is set.
 * `CLAWQL_CONSOLE_RATE_LIMIT_MULTIPLIER` scales all defaults (e.g. `2` for lab traffic).
 *
 * Both user and IP buckets must allow the request. Fail closed on limit (HTTP 429).
 *
 * ## Client IP selection (do not trust the first X-Forwarded-For hop)
 *
 * Prefer host-controlled headers that edges set after stripping client spoofing:
 * 1. `cf-connecting-ip` (Cloudflare)
 * 2. `x-vercel-forwarded-for` (Vercel; use its first hop — platform-set)
 * 3. Else `X-Forwarded-For` using the hop after stripping
 *    `CLAWQL_TRUSTED_PROXY_COUNT` entries from the **right** (default **0**).
 *    With count `0`, XFF is **not** used for identity (spoofable). Set `1` (or more)
 *    when a single reverse proxy you control appends the peer address.
 * 4. Else `x-real-ip`, else `unknown`.
 *
 * ## Bucket map bound
 *
 * In-process buckets are an LRU capped by `CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS`
 * (default **10_000**). Idle/full-again entries are dropped on access when space is
 * needed so spoofed IPs cannot grow memory unboundedly. Per-user buckets still apply
 * on signed-in routes when `userId` is passed.
 */
import { Data, Effect } from "effect";

export type ManagedRateLimitRoute =
  | "org-export"
  | "org-delete"
  | "security-keys"
  | "team-invite"
  | "review-passkey"
  | "api-keys"
  | "impersonation"
  | "billing-portal"
  | "session-control";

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
  "org-delete": 5,
  "security-keys": 20,
  "team-invite": 10,
  "review-passkey": 30,
  "api-keys": 20,
  impersonation: 10,
  "billing-portal": 10,
  "session-control": 10,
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

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Cap for in-process token-bucket keys. */
export function managedRateLimitMaxBuckets(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(env.CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS, DEFAULT_MAX_RATE_LIMIT_BUCKETS);
}

/**
 * How many right-most `X-Forwarded-For` hops were appended by proxies you trust.
 * Default `0` — do not derive client identity from XFF (prefer cf / vercel headers).
 */
export function trustedProxyCount(env: NodeJS.ProcessEnv = process.env): number {
  return parseNonNegativeInt(env.CLAWQL_TRUSTED_PROXY_COUNT, 0);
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
 * Pick client IP from XFF after removing `trustedCount` right-most hops
 * (appended by trusted proxies). Returns undefined when count is 0 or chain too short.
 */
export function clientIpFromForwardedFor(
  xff: string,
  trustedCount: number
): string | undefined {
  if (trustedCount <= 0) return undefined;
  const hops = xff
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  if (hops.length === 0) return undefined;
  // Client is the right-most hop that remains after stripping trusted proxies.
  const idx = hops.length - 1 - trustedCount;
  if (idx < 0) {
    // Fewer hops than trusted proxies — take left-most remaining as best effort.
    return clipIp(hops[0]!);
  }
  return clipIp(hops[idx]!);
}

/**
 * Client IP for rate keys.
 *
 * Prefer host-set headers (`cf-connecting-ip`, then `x-vercel-forwarded-for`).
 * Do **not** trust the first `X-Forwarded-For` hop — that is client-spoofable.
 * See file header for the full precedence and `CLAWQL_TRUSTED_PROXY_COUNT`.
 */
export function clientIpFromRequest(
  req: Request,
  env: NodeJS.ProcessEnv = process.env
): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return clipIp(cf);

  const vercel = req.headers.get("x-vercel-forwarded-for")?.trim();
  if (vercel) {
    // Platform-set; take the first hop of the platform header (not untrusted XFF).
    const first = vercel.split(",")[0]?.trim();
    if (first) return clipIp(first);
  }

  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const fromXff = clientIpFromForwardedFor(xff, trustedProxyCount(env));
    if (fromXff) return fromXff;
  }

  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return clipIp(realIp);
  return "unknown";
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
 */
export function enforceManagedRateLimit(input: EnforceManagedRateLimitInput): Response | null {
  const env = input.env ?? process.env;
  const budgets = managedRateLimitBudgets(input.route, env);
  const now = input.nowMs ?? Date.now();
  const ip = clientIpFromRequest(input.req, env);

  const ipResult = takeTokenBucket(
    `${input.route}:ip:${ip}`,
    perMinuteToSpec(budgets.ipPerMin),
    now,
    env
  );
  if (!ipResult.ok) {
    return rateLimitedResponse(input.route, ipResult.retryAfterSec);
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

/** Effect form — fails with ManagedRateLimitError when limited. */
export const enforceManagedRateLimitEffect = (
  input: EnforceManagedRateLimitInput
): Effect.Effect<void, ManagedRateLimitError> =>
  Effect.sync(() => enforceManagedRateLimit(input)).pipe(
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
