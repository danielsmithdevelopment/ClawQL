/**
 * Auth event taxonomy for optional WORM / audit sinks.
 * clawql-auth stays free of a clawql-audit dependency — hosts inject a sink.
 *
 * Effect-primary: sinks return `Effect`; {@link emitAuthEventEffect} is the domain API.
 * Absolute host boundaries may `Effect.runPromise(emitAuthEventEffect(...))`.
 */

import { Context, Effect } from "effect";

export type AuthEvent =
  | {
      type: "API_KEY_ISSUED";
      keyId: string;
      orgId?: string;
      teamId?: string;
      subjectId: string;
      role: string;
      scope: string[];
      timestamp: string;
    }
  | {
      type: "API_KEY_USED";
      keyId: string;
      orgId?: string;
      teamId?: string;
      subjectId: string;
      timestamp: string;
    }
  | {
      type: "API_KEY_REVOKED";
      keyId: string;
      orgId?: string;
      teamId?: string;
      timestamp: string;
    }
  | {
      type: "API_KEY_INVALID";
      reason:
        "not_found" | "revoked" | "expired" | "bad_format" | "hash_mismatch" | "store_unavailable";
      keyId?: string;
      timestamp: string;
    }
  | {
      type: "OAUTH_TOKEN_REFRESHED";
      providerId: string;
      tokenKey: string;
      expiresAt: string;
      timestamp: string;
    }
  | {
      type: "OAUTH_REFRESH_FAILED";
      providerId: string;
      tokenKey: string;
      errorCode: string;
      requiresReauth: boolean;
      timestamp: string;
    }
  | {
      type: "OAUTH_REAUTH_REQUIRED";
      providerId: string;
      tokenKey: string;
      reason: string;
      timestamp: string;
    }
  | {
      type: "OAUTH_AUTHORIZATION_COMPLETED";
      providerId: string;
      scope: string[];
      expiresAt: string;
      timestamp: string;
    }
  | {
      type: "MCP_TOKEN_ISSUED";
      clientId: string;
      grantType: string;
      scope: string[];
      expiresAt: string;
      timestamp: string;
      /** Human subject when issued via EMA / ID-JAG (same as ATR sub). */
      subjectId?: string;
      orgId?: string;
      /** Resolved ATR role when issued via EMA / ID-JAG group mapping. */
      role?: string;
      /** All IdP group claims on the ID-JAG assertion. */
      idpGroups?: string[];
      /** IdP groups that matched admin-configured mappings and drove this scope. */
      matchedIdpGroups?: string[];
      /**
       * ID-JAG assertion `jti` when `grantType` is `id_jag`.
       * Correlates this entry with the matching {@link AuthEvent} `ID_JAG_ASSERTION_ISSUED`.
       */
      idJagJti?: string;
      /** SHA-256 hex of the access JWT — join key for revoke / denylist lookup. */
      accessTokenHash?: string;
    }
  | {
      type: "MCP_TOKEN_REFRESHED";
      clientId: string;
      expiresAt: string;
      timestamp: string;
    }
  | {
      type: "MCP_TOKEN_REVOKED";
      clientId: string;
      reason: string;
      timestamp: string;
      /** Present when an access JWT (not refresh) was revoked via hash denylist. */
      accessTokenHash?: string;
    }
  | {
      /** MCP OAuth §2 — live grant ended; tokens stamped with this virtualKeyId must fail validate. */
      type: "MCP_GRANT_REVOKED";
      virtualKeyId: string;
      clientId?: string;
      subject?: string;
      reason: string;
      timestamp: string;
    }
  | {
      /** Written by the sign-in audit log itself: this many entries before it could not be saved. */
      type: "AUTH_AUDIT_ENTRIES_LOST";
      count: number;
      /** How many of them were refused because too many entries were waiting. */
      queueFull: number;
      since: string;
      timestamp: string;
    }
  | {
      type: "MCP_TOKEN_VALIDATION_FAILED";
      reason: string;
      timestamp: string;
    }
  | {
      type: "ID_JAG_ASSERTION_ISSUED";
      orgId: string;
      connectorId: string;
      subjectId: string;
      audience: string;
      groups: string[];
      /** Assertion JWT `jti` — join key with {@link AuthEvent} `MCP_TOKEN_ISSUED.idJagJti`. */
      jti: string;
      expiresAt: string;
      timestamp: string;
    }
  | {
      type: "VAULT_LEASE_ISSUED";
      leaseId: string;
      rolePath: string;
      leaseDurationSec: number;
      timestamp: string;
    }
  | {
      type: "VAULT_LEASE_RENEWED";
      leaseId: string;
      rolePath: string;
      leaseDurationSec: number;
      timestamp: string;
    }
  | {
      type: "DOMAIN_TXT_VERIFIED";
      domain: string;
      timestamp: string;
    }
  | {
      /** Failed tokens above the limit. They have no entries of their own. */
      type: "AUTH_FAILURES_LIMITED";
      /** Answered with 429. */
      count: number;
      /** Genuine but expired or revoked, so still answered with 401. */
      genuine: number;
      /** From how many client addresses. */
      clients: number;
      since: string;
      timestamp: string;
    };

/** Effect-primary sink — hosts inject WORM / logging without Promise domain APIs. */
export type AuthEventSink = (event: AuthEvent) => Effect.Effect<void, unknown>;

/** No-op sink (tests / hosts that log elsewhere). */
export const noopAuthEventSink: AuthEventSink = () => Effect.void;

/** Adapt a Promise-based host sink (e.g. clawql-audit `createAuthEventWormSink`). */
export function authEventSinkFromPromise(fn: (event: AuthEvent) => Promise<void>): AuthEventSink {
  return (event) =>
    Effect.tryPromise({
      try: () => fn(event),
      catch: () => undefined,
    }).pipe(Effect.ignore);
}

/** Run multiple sinks in order; later sinks still run if an earlier one fails. */
export function composeAuthEventSinks(...sinks: AuthEventSink[]): AuthEventSink {
  return (event) =>
    Effect.gen(function* () {
      for (const sink of sinks) {
        yield* sink(event).pipe(Effect.catch(() => Effect.void));
      }
    });
}

/** What a host learns about one failed token, see {@link AuthFailureReportRef}. */
export type AuthFailureReport = {
  /** Events that would have gone to the audit log. */
  readonly events: AuthEvent[];
  /**
   * The token or key was really issued, but may not be used now: expired, revoked, or over
   * its budget. Set only after the signature or the secret has been checked.
   */
  genuine: boolean;
  /** It is a signed token that has expired, and so can never be valid again. */
  expired: boolean;
};

/**
 * When a host sets this, events about a failed token are added to the report instead of the
 * audit log. The host then decides whether they get entries of their own.
 */
export const AuthFailureReportRef = Context.Reference<AuthFailureReport | undefined>(
  "clawql/AuthFailureReport",
  { defaultValue: () => undefined }
);

/** True when the host collects this event, see {@link AuthFailureReportRef}. */
export function collectAuthFailureEffect(event: AuthEvent): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    if (event.type !== "API_KEY_INVALID" && event.type !== "MCP_TOKEN_VALIDATION_FAILED") {
      return false;
    }
    const report = yield* AuthFailureReportRef;
    report?.events.push(event);
    return report !== undefined;
  });
}

/** Tell the host that the refused token was genuine, see {@link AuthFailureReport}. */
export const reportGenuineTokenEffect: Effect.Effect<void> = Effect.gen(function* () {
  const report = yield* AuthFailureReportRef;
  if (report) report.genuine = true;
});

/**
 * For a failed `jwtVerify`. It checks the signature, the issuer and the audience before the
 * expiry, so this error only comes for a token that was genuine until it expired.
 */
export function reportIfExpiredJwtEffect(cause: unknown): Effect.Effect<void> {
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  if (code !== "ERR_JWT_EXPIRED") return Effect.void;
  return Effect.gen(function* () {
    const report = yield* AuthFailureReportRef;
    if (!report) return;
    report.genuine = true;
    report.expired = true;
  });
}

/** Append an auth event through the injected sink (no-op when unset). */
export function emitAuthEventEffect(
  sink: AuthEventSink | undefined,
  event: AuthEvent
): Effect.Effect<void> {
  if (!sink) return Effect.void;
  return Effect.gen(function* () {
    if (yield* collectAuthFailureEffect(event)) return;
    const result = sink(event);
    // Effect-primary sinks return Effect; sync push-style test sinks return void.
    if (result != null && Effect.isEffect(result)) {
      yield* result.pipe(Effect.catch(() => Effect.void));
    }
  });
}
