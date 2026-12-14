/**
 * Managed console sensitive-route rate limits — in-process token bucket.
 *
 * Defaults (burst capacity ≈ sustained requests per minute):
 * | route            | per-user | per-IP  |
 * |------------------|-------------------|---------|
 * | org-export       | 3 / min  | 6 / min |
 * | audit-export     | 3 / min  | 6 / min |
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
 */
import { Data, Effect } from "effect";

export type ManagedRateLimitRoute =
  | "org-export"
  | "audit-export"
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
};

type BucketSpec = {
  capacity: number;
  /** Tokens added per millisecond. */
  refillPerMs: number;
};

const DEFAULT_USER_PER_MIN: Record<ManagedRateLimitRoute, number> = {
  "org-export": 3,
  "audit-export": 3,
  "org-delete": 5,
  "security-keys": 20,
  "team-invite": 10,
  "review-passkey": 30,
  "api-keys": 20,
  impersonation: 10,
  "billing-portal": 10,
  "session-control": 10,
};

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

/**
 * Classic token bucket. Returns whether a token was taken and how long to wait
 * when empty (seconds, ceil).
 */
export function takeTokenBucket(
  key: string,
  spec: BucketSpec,
  nowMs: number = Date.now()
): { ok: true } | { ok: false; retryAfterSec: number } {
  let state = buckets.get(key);
  if (!state) {
    state = { tokens: spec.capacity, updatedAtMs: nowMs };
    buckets.set(key, state);
  } else if (nowMs > state.updatedAtMs) {
    const elapsed = nowMs - state.updatedAtMs;
    state.tokens = Math.min(spec.capacity, state.tokens + elapsed * spec.refillPerMs);
    state.updatedAtMs = nowMs;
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

/** Client IP for rate keys — first X-Forwarded-For hop when present (edge/proxy). */
export function clientIpFromRequest(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first.slice(0, 128);
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 128);
  return "unknown";
}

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
  const ip = clientIpFromRequest(input.req);

  const ipResult = takeTokenBucket(
    `${input.route}:ip:${ip}`,
    perMinuteToSpec(budgets.ipPerMin),
    now
  );
  if (!ipResult.ok) {
    return rateLimitedResponse(input.route, ipResult.retryAfterSec);
  }

  if (input.userId?.trim()) {
    const userResult = takeTokenBucket(
      `${input.route}:user:${input.userId.trim()}`,
      perMinuteToSpec(budgets.userPerMin),
      now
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
