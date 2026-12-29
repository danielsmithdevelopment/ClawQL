/**
 * Abuse protection primitives for sign-up, password login, and team invitations.
 *
 * Follows docs/security/idp-login-abuse-ownership.md:
 * - Supabase / customer IdP remains the primary human login provider.
 * - ClawQL adds defense-in-depth throttling, throwaway email domain blocking,
 *   and normalized base-email bucketing.
 * - Failed-password counters use the shared Postgres `clawql_rate_limits` store
 *   whenever `CLAWQL_STATE_DATABASE_URL` (+ system URL) is configured so multiple
 *   console replicas share one counter; single-node self-hosted falls back to
 *   bounded-LRU in-memory buckets.
 * - Lockouts apply to `(email, clientIp)` together (default 5) and high-threshold
 *   per-IP floods (default 50, avoiding office NAT lockouts). Bare `email` across
 *   different IPs applies progressive slow-down delay only — never a hard lockout.
 */
import {
  consumePostgresRateLimit,
  hashInProcessRateLimitKey,
  hashRateLimitBucketKey,
  readPostgresRateLimit,
  resetPostgresRateLimitKey,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
} from "clawql-core";
import { Context, Data, Effect, Layer } from "effect";

import { normalizeEmailIdentity } from "./email-normalize.js";

/**
 * Curated list of common throwaway / disposable email domains.
 * Subdomains of any listed domain are also blocked.
 */
export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "20minutemail.com",
  "33mail.com",
  "anonbox.net",
  "binkmail.com",
  "bobmail.info",
  "burnermail.io",
  "burner.kiwi",
  "discard.email",
  "discardmail.com",
  "discardmail.de",
  "dispostable.com",
  "dodgeit.com",
  "dodgit.com",
  "dropmail.me",
  "emailondeck.com",
  "fakeinbox.com",
  "fakemailgenerator.com",
  "getairmail.com",
  "getnada.com",
  "guerrillamail.biz",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.info",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "harakirimail.com",
  "inboxalias.com",
  "inboxkitten.com",
  "incognitomail.org",
  "jetable.org",
  "kasmail.com",
  "mailcatch.com",
  "maildrop.cc",
  "mailforspam.com",
  "mailinator.com",
  "mailinator.net",
  "mailinator2.com",
  "mailnesia.com",
  "mailnull.com",
  "mailsac.com",
  "mailtemp.info",
  "mintemail.com",
  "moakt.com",
  "mohmal.com",
  "mytemp.email",
  "nada.email",
  "nada.ltd",
  "nwytg.net",
  "pokemail.net",
  "put2.net",
  "sharklasers.com",
  "spam4.me",
  "spambox.us",
  "spamdecoy.net",
  "spamfree24.org",
  "spamgourmet.com",
  "spamhereplease.com",
  "spamspot.com",
  "temp-mail.io",
  "temp-mail.org",
  "tempail.com",
  "tempinbox.com",
  "tempmail.com",
  "tempmail.de",
  "tempmail.net",
  "tempmailaddress.com",
  "tempmailo.com",
  "tempr.email",
  "throwam.com",
  "throwaway.email",
  "throwawaymail.com",
  "tmpmail.net",
  "tmpmail.org",
  "trash-mail.at",
  "trash-mail.com",
  "trashmail.at",
  "trashmail.com",
  "trashmail.de",
  "trashmail.me",
  "trashmail.net",
  "trashmail.org",
  "wegwerfmail.de",
  "wegwerfmail.net",
  "wegwerfmail.org",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
]);

export type AbuseErrorCode =
  | "invalid_email"
  | "disposable_email_blocked"
  | "signup_rate_limited"
  | "password_throttled"
  | "invite_spam_limited";

export class EmailAbuseError extends Data.TaggedError("EmailAbuseError")<{
  readonly code: AbuseErrorCode;
  readonly reason: string;
  readonly retryAfterSec?: number;
}> {}

function envTruthy(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function extraBlockedDomains(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.CLAWQL_EXTRA_BLOCKED_EMAIL_DOMAINS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^\.+/, ""))
    .filter(Boolean);
}

/** Extract lowercased domain from an email address, or null if malformed. */
export function emailDomainOf(rawEmail: string): string | null {
  const trimmed = rawEmail.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  const domain = trimmed.slice(at + 1).replace(/\.+$/, "");
  if (!domain || !domain.includes(".")) return null;
  return domain;
}

/** True when `rawEmail`'s domain (or a parent domain) is a known throwaway provider. */
export function isDisposableEmailDomain(
  rawEmail: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (envTruthy(env.CLAWQL_ALLOW_DISPOSABLE_EMAILS)) return false;
  const domain = emailDomainOf(rawEmail);
  if (!domain) return false;
  const extra = extraBlockedDomains(env);
  const matches = (candidate: string): boolean =>
    DISPOSABLE_EMAIL_DOMAINS.has(candidate) || extra.includes(candidate);

  if (matches(domain)) return true;
  const labels = domain.split(".");
  for (let i = 1; i <= labels.length - 2; i += 1) {
    const parent = labels.slice(i).join(".");
    if (matches(parent)) return true;
  }
  return false;
}

/**
 * Canonical abuse-bucketing key for an email address:
 * lowercase + trimmed + `+tag` stripped so `Alice+1@Example.COM` and
 * `alice+2@example.com` share one abuse bucket.
 */
export function canonicalAbuseEmailKey(rawEmail: string): string | null {
  try {
    return normalizeEmailIdentity(rawEmail, { stripPlus: true, env: {} });
  } catch {
    return null;
  }
}

/** Validate email format and reject throwaway/disposable email domains. */
export const assertEmailNotDisposableEffect = (
  rawEmail: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string, EmailAbuseError> =>
  Effect.gen(function* () {
    const trimmed = rawEmail.trim();
    if (!trimmed) {
      return yield* Effect.fail(
        new EmailAbuseError({
          code: "invalid_email",
          reason: "Email address is required.",
        })
      );
    }
    let normalized: string;
    try {
      normalized = normalizeEmailIdentity(trimmed, { env });
    } catch {
      return yield* Effect.fail(
        new EmailAbuseError({
          code: "invalid_email",
          reason: "Enter a valid work email address.",
        })
      );
    }
    if (isDisposableEmailDomain(normalized, env)) {
      return yield* Effect.fail(
        new EmailAbuseError({
          code: "disposable_email_blocked",
          reason:
            "Disposable or throwaway email addresses are not allowed. Use a permanent work or personal email address.",
        })
      );
    }
    return normalized;
  });

const DEFAULT_MAX_ABUSE_BUCKETS = 10_000;

type WindowEntry = {
  timestamps: number[];
  updatedAtMs: number;
};

const signupWindows = new Map<string, WindowEntry>();

function evictMapLru<T>(map: Map<string, T>, maxEntries: number): void {
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export type ConsumeAbuseWindowInput = {
  readonly scope: "signup" | "invite";
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
};

/**
 * Sliding-window counter with bounded LRU storage.
 * Used to block bursts of sign-ups from one IP or normalized email address.
 */
export const consumeAbuseWindowEffect = (
  input: ConsumeAbuseWindowInput
): Effect.Effect<{ readonly remaining: number }, EmailAbuseError> =>
  Effect.suspend(() => {
    const env = input.env ?? process.env;
    const now = input.nowMs ?? Date.now();
    const limit = Math.max(1, Math.floor(input.limit));
    const windowMs = Math.max(1_000, Math.floor(input.windowMs));
    const maxEntries = parsePositiveInt(env.CLAWQL_ABUSE_MAX_BUCKETS, DEFAULT_MAX_ABUSE_BUCKETS);
    const fullKey = `${input.scope}:${hashInProcessRateLimitKey(input.key)}`;
    const existing = signupWindows.get(fullKey);
    const cutoff = now - windowMs;
    const recent = existing ? existing.timestamps.filter((t) => t > cutoff) : [];

    if (recent.length >= limit) {
      const oldestInWindow = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldestInWindow + windowMs - now) / 1000));
      signupWindows.delete(fullKey);
      signupWindows.set(fullKey, { timestamps: recent, updatedAtMs: now });
      return Effect.fail(
        new EmailAbuseError({
          code: input.scope === "signup" ? "signup_rate_limited" : "invite_spam_limited",
          reason:
            input.scope === "signup"
              ? "Too many sign-up attempts. Wait a moment and try again."
              : "Too many invitations sent recently. Wait a moment and try again.",
          retryAfterSec,
        })
      );
    }

    if (!existing && signupWindows.size >= maxEntries) {
      evictMapLru(signupWindows, maxEntries);
    }
    recent.push(now);
    signupWindows.delete(fullKey);
    signupWindows.set(fullKey, { timestamps: recent, updatedAtMs: now });
    return Effect.succeed({ remaining: Math.max(0, limit - recent.length) });
  });

export const DEFAULT_PASSWORD_THROTTLE_PAIR_MAX_FAILURES = 5;
/** High per-IP failure threshold so office NATs are never locked out by a few typos. */
export const DEFAULT_PASSWORD_THROTTLE_IP_MAX_FAILURES = 50;
export const DEFAULT_PASSWORD_EMAIL_SLOWDOWN_THRESHOLD = 5;
export const DEFAULT_PASSWORD_EMAIL_SLOWDOWN_BASE_MS = 250;
export const DEFAULT_PASSWORD_EMAIL_SLOWDOWN_MAX_MS = 3_000;

export type PasswordThrottleConfig = {
  /** Failed attempts for `(normalizedEmail, clientIp)` before hard lockout (default 5). */
  readonly maxPairFailuresBeforeLockout: number;
  /** Failed attempts across one IP before hard IP lockout (default 50 — protects office NATs). */
  readonly maxIpFailuresBeforeLockout: number;
  /** Sliding failure window in ms (default 15 minutes). */
  readonly windowMs: number;
  /** Base lockout cap in seconds for reporting retry-after (default 30s). */
  readonly baseLockoutSec: number;
  /** Maximum lockout duration in seconds (default 900s = 15 minutes). */
  readonly maxLockoutSec: number;
  /** Failed attempts on bare `normalizedEmail` before progressive slow-down begins (default 5). */
  readonly emailSlowdownThreshold: number;
  /** Base slow-down delay in ms for bare-email guessing (default 250ms; never hard-locks). */
  readonly emailSlowdownBaseMs: number;
  /** Cap on slow-down delay in ms for bare-email guessing (default 3000ms). */
  readonly emailSlowdownMaxMs: number;
};

export function passwordThrottleConfig(
  env: NodeJS.ProcessEnv = process.env
): PasswordThrottleConfig {
  return {
    maxPairFailuresBeforeLockout: parsePositiveInt(
      env.CLAWQL_PASSWORD_THROTTLE_MAX_FAILURES,
      DEFAULT_PASSWORD_THROTTLE_PAIR_MAX_FAILURES
    ),
    maxIpFailuresBeforeLockout: parsePositiveInt(
      env.CLAWQL_PASSWORD_THROTTLE_IP_MAX_FAILURES,
      DEFAULT_PASSWORD_THROTTLE_IP_MAX_FAILURES
    ),
    windowMs: parsePositiveInt(env.CLAWQL_PASSWORD_THROTTLE_WINDOW_MS, 15 * 60_000),
    baseLockoutSec: parsePositiveInt(env.CLAWQL_PASSWORD_THROTTLE_BASE_SEC, 30),
    maxLockoutSec: parsePositiveInt(env.CLAWQL_PASSWORD_THROTTLE_MAX_SEC, 900),
    emailSlowdownThreshold: parsePositiveInt(
      env.CLAWQL_PASSWORD_EMAIL_SLOWDOWN_THRESHOLD,
      DEFAULT_PASSWORD_EMAIL_SLOWDOWN_THRESHOLD
    ),
    emailSlowdownBaseMs: parsePositiveInt(
      env.CLAWQL_PASSWORD_EMAIL_SLOWDOWN_BASE_MS,
      DEFAULT_PASSWORD_EMAIL_SLOWDOWN_BASE_MS
    ),
    emailSlowdownMaxMs: parsePositiveInt(
      env.CLAWQL_PASSWORD_EMAIL_SLOWDOWN_MAX_MS,
      DEFAULT_PASSWORD_EMAIL_SLOWDOWN_MAX_MS
    ),
  };
}

export type PasswordCounterBucket = {
  readonly count: number;
  readonly windowStartMs: number;
  readonly expiresAtMs: number;
};

/**
 * Storage contract for failed-password counters.
 * Hosted multi-replica deploys use Postgres `clawql_rate_limits`; single-node
 * self-hosted falls back to bounded-LRU in-memory storage.
 */
export type PasswordThrottleStore = {
  readonly kind: "postgres" | "memory" | "custom";
  readonly read: (input: {
    readonly scope: string;
    readonly bucketKey: string;
    readonly nowMs: number;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<PasswordCounterBucket | null>;
  readonly increment: (input: {
    readonly scope: string;
    readonly bucketKey: string;
    readonly windowMs: number;
    readonly limit: number;
    readonly nowMs: number;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<PasswordCounterBucket>;
  readonly reset: (input: {
    readonly scope: string;
    readonly bucketKey: string;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<void>;
};

const SCOPE_PAIR = "auth:pw-fail:pair";
const SCOPE_IP = "auth:pw-fail:ip";
const SCOPE_EMAIL = "auth:pw-fail:email";

/** Create an isolated bounded-LRU in-memory counter store (for single-node or tests). */
export function createInMemoryPasswordThrottleStore(): PasswordThrottleStore & {
  readonly clear: () => void;
} {
  const entries = new Map<string, PasswordCounterBucket>();
  const keyOf = (scope: string, bucketKey: string) => `${scope}\0${bucketKey}`;

  return {
    kind: "memory",
    async read({ scope, bucketKey, nowMs }) {
      const k = keyOf(scope, bucketKey);
      const row = entries.get(k);
      if (!row) return null;
      if (row.expiresAtMs <= nowMs) {
        entries.delete(k);
        return null;
      }
      return row;
    },
    async increment({ scope, bucketKey, windowMs, nowMs, env }) {
      const maxEntries = parsePositiveInt(env.CLAWQL_ABUSE_MAX_BUCKETS, DEFAULT_MAX_ABUSE_BUCKETS);
      const k = keyOf(scope, bucketKey);
      const existing = entries.get(k);
      let next: PasswordCounterBucket;
      if (!existing || existing.expiresAtMs <= nowMs) {
        if (!existing && entries.size >= maxEntries) {
          evictMapLru(entries, maxEntries);
        }
        next = {
          count: 1,
          windowStartMs: nowMs,
          expiresAtMs: nowMs + windowMs,
        };
      } else {
        next = {
          count: existing.count + 1,
          windowStartMs: existing.windowStartMs,
          expiresAtMs: existing.expiresAtMs,
        };
      }
      entries.delete(k);
      entries.set(k, next);
      return next;
    },
    async reset({ scope, bucketKey }) {
      entries.delete(keyOf(scope, bucketKey));
    },
    clear() {
      entries.clear();
    },
  };
}

const defaultMemoryPasswordStore = createInMemoryPasswordThrottleStore();

/** Shared Postgres `clawql_rate_limits` store with safe fallback on transient DB errors. */
export const postgresPasswordThrottleStore: PasswordThrottleStore = {
  kind: "postgres",
  async read({ scope, bucketKey, nowMs, env }) {
    try {
      return await readPostgresRateLimit({ scope, bucketKey, nowMs, env });
    } catch (err) {
      console.error(
        `[password-throttle] Postgres read failed for ${scope}; falling back to local store: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return defaultMemoryPasswordStore.read({ scope, bucketKey, nowMs, env });
    }
  },
  async increment({ scope, bucketKey, windowMs, limit, nowMs, env }) {
    try {
      const res = await consumePostgresRateLimit({
        scope,
        bucketKey,
        windowMs,
        limit,
        nowMs,
        env,
      });
      return {
        count: res.count,
        windowStartMs: res.windowStartMs,
        expiresAtMs: res.expiresAtMs,
      };
    } catch (err) {
      console.error(
        `[password-throttle] Postgres increment failed for ${scope}; falling back to local store: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return defaultMemoryPasswordStore.increment({
        scope,
        bucketKey,
        windowMs,
        limit,
        nowMs,
        env,
      });
    }
  },
  async reset({ scope, bucketKey, env }) {
    try {
      await resetPostgresRateLimitKey({ scope, bucketKey, env });
    } catch (err) {
      console.error(
        `[password-throttle] Postgres reset failed for ${scope}; falling back to local store: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    await defaultMemoryPasswordStore.reset({ scope, bucketKey, env });
  },
};

export function shouldUseSharedPostgresPasswordThrottle(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(stateDatabaseUrl(env) && stateSystemDatabaseUrl(env));
}

export function resolvePasswordThrottleStore(
  env: NodeJS.ProcessEnv = process.env,
  override?: PasswordThrottleStore
): PasswordThrottleStore {
  if (override) return override;
  if (shouldUseSharedPostgresPasswordThrottle(env)) {
    return postgresPasswordThrottleStore;
  }
  return defaultMemoryPasswordStore;
}

function normalizeClientIp(raw: string | null | undefined): string | null {
  const cleaned = (raw ?? "").trim();
  if (!cleaned || cleaned.toLowerCase() === "unknown") return null;
  return cleaned;
}

function hashedPairBucketKey(email: string, ip: string, env: NodeJS.ProcessEnv): string {
  return hashRateLimitBucketKey(`pair:${email}|${ip}`, env);
}

function hashedIpBucketKey(ip: string, env: NodeJS.ProcessEnv): string {
  return hashRateLimitBucketKey(`ip:${ip}`, env);
}

function hashedEmailBucketKey(email: string, env: NodeJS.ProcessEnv): string {
  return hashRateLimitBucketKey(`email:${email}`, env);
}

export type PasswordLoginProtectionCheckResult = {
  /** Progressive slow-down delay (ms) for bare-email failures across IPs; 0 when none. */
  readonly slowdownMs: number;
  readonly pairFailures: number;
  readonly ipFailures: number;
  readonly emailFailures: number;
};

/**
 * Evaluate failed-password protection before calling the identity provider:
 * - Hard-blocks (fails with `EmailAbuseError("password_throttled")`) when
 *   `(normalizedEmail, clientIp)` reaches `maxPairFailuresBeforeLockout` (default 5)
 *   OR when `clientIp` alone reaches `maxIpFailuresBeforeLockout` (default 50).
 * - Never hard-blocks on `normalizedEmail` alone across different IPs; instead
 *   returns a bounded `slowdownMs` delay so targeted guessing from an attacker IP
 *   cannot DoS the legitimate account owner signing in from their own IP.
 */
export const checkPasswordLoginProtectionEffect = (input: {
  readonly email: string;
  readonly clientIp?: string | null;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: PasswordThrottleStore;
}): Effect.Effect<PasswordLoginProtectionCheckResult, EmailAbuseError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const cfg = passwordThrottleConfig(env);
    const store = resolvePasswordThrottleStore(env, input.store);
    const email = input.email.trim().toLowerCase();
    const ip = normalizeClientIp(input.clientIp);

    const [pairRow, ipRow, emailRow] = yield* Effect.promise(() =>
      Promise.all([
        ip && email
          ? store.read({
              scope: SCOPE_PAIR,
              bucketKey: hashedPairBucketKey(email, ip, env),
              nowMs,
              env,
            })
          : Promise.resolve(null),
        ip
          ? store.read({ scope: SCOPE_IP, bucketKey: hashedIpBucketKey(ip, env), nowMs, env })
          : Promise.resolve(null),
        email
          ? store.read({
              scope: SCOPE_EMAIL,
              bucketKey: hashedEmailBucketKey(email, env),
              nowMs,
              env,
            })
          : Promise.resolve(null),
      ])
    );

    const pairFailures = pairRow?.count ?? 0;
    const ipFailures = ipRow?.count ?? 0;
    const emailFailures = emailRow?.count ?? 0;

    if (
      pairRow &&
      pairFailures >= cfg.maxPairFailuresBeforeLockout &&
      pairRow.expiresAtMs > nowMs
    ) {
      const remainingSec = Math.max(1, Math.ceil((pairRow.expiresAtMs - nowMs) / 1000));
      const retryAfterSec = Math.min(cfg.maxLockoutSec, remainingSec);
      return yield* Effect.fail(
        new EmailAbuseError({
          code: "password_throttled",
          reason: `Too many failed sign-in attempts for this account from your network. Try again in ${retryAfterSec} seconds.`,
          retryAfterSec,
        })
      );
    }

    if (ipRow && ipFailures >= cfg.maxIpFailuresBeforeLockout && ipRow.expiresAtMs > nowMs) {
      const remainingSec = Math.max(1, Math.ceil((ipRow.expiresAtMs - nowMs) / 1000));
      const retryAfterSec = Math.min(cfg.maxLockoutSec, remainingSec);
      return yield* Effect.fail(
        new EmailAbuseError({
          code: "password_throttled",
          reason: `Too many failed sign-in attempts from this network. Try again in ${retryAfterSec} seconds.`,
          retryAfterSec,
        })
      );
    }

    let slowdownMs = 0;
    if (emailRow && emailFailures >= cfg.emailSlowdownThreshold && emailRow.expiresAtMs > nowMs) {
      const exponent = Math.min(8, emailFailures - cfg.emailSlowdownThreshold);
      slowdownMs = Math.min(cfg.emailSlowdownMaxMs, cfg.emailSlowdownBaseMs * 2 ** exponent);
    }

    return {
      slowdownMs,
      pairFailures,
      ipFailures,
      emailFailures,
    };
  });

/**
 * Record an explicit invalid-credentials failure in the shared store.
 * Callers MUST invoke this ONLY on invalid-credentials responses (never on 5xx / network outages).
 */
export const recordPasswordLoginFailureEffect = (input: {
  readonly email: string;
  readonly clientIp?: string | null;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: PasswordThrottleStore;
}): Effect.Effect<{
  readonly pairFailures: number;
  readonly ipFailures: number;
  readonly emailFailures: number;
}> =>
  Effect.promise(async () => {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const cfg = passwordThrottleConfig(env);
    const store = resolvePasswordThrottleStore(env, input.store);
    const email = input.email.trim().toLowerCase();
    const ip = normalizeClientIp(input.clientIp);

    const [pairRes, ipRes, emailRes] = await Promise.all([
      ip && email
        ? store.increment({
            scope: SCOPE_PAIR,
            bucketKey: hashedPairBucketKey(email, ip, env),
            windowMs: cfg.windowMs,
            limit: cfg.maxPairFailuresBeforeLockout,
            nowMs,
            env,
          })
        : Promise.resolve(null),
      ip
        ? store.increment({
            scope: SCOPE_IP,
            bucketKey: hashedIpBucketKey(ip, env),
            windowMs: cfg.windowMs,
            limit: cfg.maxIpFailuresBeforeLockout,
            nowMs,
            env,
          })
        : Promise.resolve(null),
      email
        ? store.increment({
            scope: SCOPE_EMAIL,
            bucketKey: hashedEmailBucketKey(email, env),
            windowMs: cfg.windowMs,
            limit: cfg.emailSlowdownThreshold,
            nowMs,
            env,
          })
        : Promise.resolve(null),
    ]);

    return {
      pairFailures: pairRes?.count ?? 0,
      ipFailures: ipRes?.count ?? 0,
      emailFailures: emailRes?.count ?? 0,
    };
  });

/** Clear `(email, ip)` and `email` failure counters after a successful sign-in. */
export const clearPasswordLoginFailuresEffect = (input: {
  readonly email: string;
  readonly clientIp?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: PasswordThrottleStore;
}): Effect.Effect<void> =>
  Effect.promise(async () => {
    const env = input.env ?? process.env;
    const store = resolvePasswordThrottleStore(env, input.store);
    const email = input.email.trim().toLowerCase();
    const ip = normalizeClientIp(input.clientIp);
    await Promise.all([
      email
        ? store.reset({
            scope: SCOPE_EMAIL,
            bucketKey: hashedEmailBucketKey(email, env),
            env,
          })
        : Promise.resolve(),
      ip && email
        ? store.reset({
            scope: SCOPE_PAIR,
            bucketKey: hashedPairBucketKey(email, ip, env),
            env,
          })
        : Promise.resolve(),
    ]);
  });

/** @internal test helper */
export function resetAbuseProtectionStateForTests(): void {
  signupWindows.clear();
  defaultMemoryPasswordStore.clear();
}

export const CLAWQL_ABUSE_PROTECTION_TAG = "clawql/AbuseProtection" as const;

export class AbuseProtectionService extends Context.Service<
  typeof CLAWQL_ABUSE_PROTECTION_TAG,
  {
    readonly assertEmailNotDisposable: (
      rawEmail: string,
      env?: NodeJS.ProcessEnv
    ) => Effect.Effect<string, EmailAbuseError>;
    readonly consumeWindow: (
      input: ConsumeAbuseWindowInput
    ) => Effect.Effect<{ readonly remaining: number }, EmailAbuseError>;
    readonly checkPasswordLoginProtection: (input: {
      readonly email: string;
      readonly clientIp?: string | null;
      readonly nowMs?: number;
      readonly env?: NodeJS.ProcessEnv;
      readonly store?: PasswordThrottleStore;
    }) => Effect.Effect<PasswordLoginProtectionCheckResult, EmailAbuseError>;
    readonly recordPasswordLoginFailure: (input: {
      readonly email: string;
      readonly clientIp?: string | null;
      readonly nowMs?: number;
      readonly env?: NodeJS.ProcessEnv;
      readonly store?: PasswordThrottleStore;
    }) => Effect.Effect<{
      readonly pairFailures: number;
      readonly ipFailures: number;
      readonly emailFailures: number;
    }>;
    readonly clearPasswordLoginFailures: (input: {
      readonly email: string;
      readonly clientIp?: string | null;
      readonly env?: NodeJS.ProcessEnv;
      readonly store?: PasswordThrottleStore;
    }) => Effect.Effect<void>;
  }
>()(CLAWQL_ABUSE_PROTECTION_TAG) {}

export const AbuseProtectionLive = Layer.succeed(AbuseProtectionService, {
  assertEmailNotDisposable: assertEmailNotDisposableEffect,
  consumeWindow: consumeAbuseWindowEffect,
  checkPasswordLoginProtection: checkPasswordLoginProtectionEffect,
  recordPasswordLoginFailure: recordPasswordLoginFailureEffect,
  clearPasswordLoginFailures: clearPasswordLoginFailuresEffect,
});
