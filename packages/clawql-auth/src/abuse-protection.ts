/**
 * Abuse protection primitives for sign-up, password login, and team invitations.
 *
 * Follows docs/security/idp-login-abuse-ownership.md:
 * - Supabase / customer IdP remains the primary human login provider.
 * - ClawQL adds defense-in-depth throttling, throwaway email domain blocking,
 *   and normalized base-email bucketing with bounded LRU state.
 */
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

type PasswordFailureEntry = {
  failures: number;
  windowStartMs: number;
  blockedUntilMs: number;
  updatedAtMs: number;
};

const signupWindows = new Map<string, WindowEntry>();
const passwordFailures = new Map<string, PasswordFailureEntry>();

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
    const fullKey = `${input.scope}:${input.key}`;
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

export type PasswordThrottleConfig = {
  /** Consecutive failed attempts before progressive backoff begins (default 5). */
  readonly maxFailuresBeforeThrottle: number;
  /** Sliding failure window in ms (default 15 minutes). */
  readonly windowMs: number;
  /** Base lockout duration in seconds on threshold breach (default 30s, doubles up to maxLockoutSec). */
  readonly baseLockoutSec: number;
  /** Maximum backoff duration in seconds (default 900s = 15 minutes). */
  readonly maxLockoutSec: number;
};

export function passwordThrottleConfig(
  env: NodeJS.ProcessEnv = process.env
): PasswordThrottleConfig {
  return {
    maxFailuresBeforeThrottle: parsePositiveInt(env.CLAWQL_PASSWORD_THROTTLE_MAX_FAILURES, 5),
    windowMs: parsePositiveInt(env.CLAWQL_PASSWORD_THROTTLE_WINDOW_MS, 15 * 60_000),
    baseLockoutSec: parsePositiveInt(env.CLAWQL_PASSWORD_THROTTLE_BASE_SEC, 30),
    maxLockoutSec: parsePositiveInt(env.CLAWQL_PASSWORD_THROTTLE_MAX_SEC, 900),
  };
}

/** Check whether a normalized email or IP key is currently throttled for failed password guesses. */
export const checkPasswordThrottleEffect = (input: {
  readonly key: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, EmailAbuseError> =>
  Effect.suspend(() => {
    const now = input.nowMs ?? Date.now();
    const cfg = passwordThrottleConfig(input.env);
    const entry = passwordFailures.get(input.key);
    if (!entry) return Effect.void;
    if (now - entry.windowStartMs > cfg.windowMs && entry.blockedUntilMs <= now) {
      passwordFailures.delete(input.key);
      return Effect.void;
    }
    if (entry.blockedUntilMs > now) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.blockedUntilMs - now) / 1000));
      return Effect.fail(
        new EmailAbuseError({
          code: "password_throttled",
          reason: `Too many failed sign-in attempts. Try again in ${retryAfterSec} seconds.`,
          retryAfterSec,
        })
      );
    }
    return Effect.void;
  });

/** Record a failed password attempt and apply progressive backoff after the threshold. */
export const recordPasswordFailureEffect = (input: {
  readonly key: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly failures: number; readonly blockedUntilMs: number }> =>
  Effect.sync(() => {
    const env = input.env ?? process.env;
    const now = input.nowMs ?? Date.now();
    const cfg = passwordThrottleConfig(env);
    const maxEntries = parsePositiveInt(env.CLAWQL_ABUSE_MAX_BUCKETS, DEFAULT_MAX_ABUSE_BUCKETS);
    const existing = passwordFailures.get(input.key);
    let failures = 1;
    let windowStartMs = now;
    if (existing && now - existing.windowStartMs <= cfg.windowMs) {
      failures = existing.failures + 1;
      windowStartMs = existing.windowStartMs;
    }
    let blockedUntilMs = 0;
    if (failures >= cfg.maxFailuresBeforeThrottle) {
      const exponent = Math.min(10, failures - cfg.maxFailuresBeforeThrottle);
      const lockoutSec = Math.min(cfg.maxLockoutSec, cfg.baseLockoutSec * 2 ** exponent);
      blockedUntilMs = now + lockoutSec * 1000;
    }
    if (!existing && passwordFailures.size >= maxEntries) {
      evictMapLru(passwordFailures, maxEntries);
    }
    passwordFailures.delete(input.key);
    passwordFailures.set(input.key, {
      failures,
      windowStartMs,
      blockedUntilMs,
      updatedAtMs: now,
    });
    return { failures, blockedUntilMs };
  });

/** Clear failure counter after a successful password sign-in. */
export const clearPasswordFailuresEffect = (key: string): Effect.Effect<void> =>
  Effect.sync(() => {
    passwordFailures.delete(key);
  });

/** @internal test helper */
export function resetAbuseProtectionStateForTests(): void {
  signupWindows.clear();
  passwordFailures.clear();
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
    readonly checkPasswordThrottle: (input: {
      readonly key: string;
      readonly nowMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<void, EmailAbuseError>;
    readonly recordPasswordFailure: (input: {
      readonly key: string;
      readonly nowMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<{ readonly failures: number; readonly blockedUntilMs: number }>;
    readonly clearPasswordFailures: (key: string) => Effect.Effect<void>;
  }
>()(CLAWQL_ABUSE_PROTECTION_TAG) {}

export const AbuseProtectionLive = Layer.succeed(AbuseProtectionService, {
  assertEmailNotDisposable: assertEmailNotDisposableEffect,
  consumeWindow: consumeAbuseWindowEffect,
  checkPasswordThrottle: checkPasswordThrottleEffect,
  recordPasswordFailure: recordPasswordFailureEffect,
  clearPasswordFailures: clearPasswordFailuresEffect,
});
