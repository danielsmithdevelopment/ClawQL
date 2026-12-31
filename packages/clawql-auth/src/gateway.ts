/**
 * Gateway authentication modes and ATR claim resolution.
 * Modes: noAuth | apiKey | oidc (JWT consumer — ClawQL is not an IdP).
 */

import { timingSafeEqual } from "node:crypto";
import { Data, Effect } from "effect";

import { AuthFailureReportRef, type AuthFailureReport } from "./audit/auth-events.js";
import {
  loadOidcAuthConfig,
  resolveOidcAtrClaimsFromHeadersEffect,
  type OidcAuthConfig,
} from "./oidc.js";

export type AuthMode = "noAuth" | "apiKey" | "oidc" | "mcpOAuth";

/** Fixed client message when the auth store cannot be read. Never includes a database URL. */
export const GATEWAY_AUTH_UNAVAILABLE_MESSAGE = "Authentication is temporarily unavailable";

/** Typed failure for gateway auth resolution (Effect failure channel). */
export class GatewayAuthError extends Data.TaggedError("GatewayAuthError")<{
  readonly reason: string;
  readonly cause?: unknown;
  readonly status?: 401 | 503;
}> {}

export function isGatewayAuthUnavailable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as {
    status?: unknown;
    reason?: unknown;
    message?: unknown;
    unavailable?: unknown;
  };
  if (rec.unavailable === true || rec.status === 503) return true;
  const text = `${typeof rec.reason === "string" ? rec.reason : ""} ${
    typeof rec.message === "string" ? rec.message : ""
  }`;
  return /store unavailable|state database unavailable|Issued API key store unavailable/i.test(
    text
  );
}

function apiKeysEqual(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    // Compare against self to keep runtime roughly constant on length mismatch.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

export type AtrClaims = {
  sub: string;
  role: string;
  scope: string[];
  tenantId?: string;
  verticals?: string[];
  /** Present when auth succeeded via an inference virtual key. */
  virtualKeyId?: string;
  /**
   * Authentication Context Class Reference from the IdP (OIDC `acr`).
   * Used by policy hooks (e.g. require MFA for financial tools).
   */
  acr?: string;
  /** Authentication Methods References from the IdP (OIDC `amr`). */
  amr?: string[];
  /** Work email from the IdP (`email` claim) — used for company-domain SSO. */
  email?: string;
  /** IdP `email_verified` when present. */
  emailVerified?: boolean;
  /** Lowercased domain portion of `email` (or Google Workspace `hd`). */
  emailDomain?: string;
  /** Company org id when resolved from email domain / claim. */
  orgId?: string;
  /**
   * Agent Chat journal session id when auth is a per-turn mint
   * (`tokenUse: "agent-chat-turn"`). Not the MCP transport session header.
   */
  sessionId?: string;
  /**
   * Token class. `"agent-chat-turn"` marks console-minted short-lived MCP
   * bearers bound to orgId + sessionId.
   */
  tokenUse?: string;
  /** IdP group membership from EMA / ID-JAG (audit + policy hooks). */
  idpGroups?: string[];
  /** Ethereum address when auth succeeded via SIWE. */
  walletAddress?: string;
  /** True when primary TOTP / step-up MFA succeeded. */
  mfa?: boolean;
  /**
   * OIDC `auth_time` (seconds since epoch) when present — used for step-up /
   * recent-signin checks (e.g. outbound payment approve, audit Z1).
   */
  authTime?: number;
  /** Verified JWT `aud` value(s) when present. */
  audience?: string | string[];
  /**
   * T24: AI provider recorded on the API key, or carried on an Agent Chat turn token.
   * Never taken from a request header, tool argument, or client name.
   */
  aiProvider?: string;
  /**
   * T43: person this credential acts as for private notes.
   * API keys: creator. Turn tokens: thread owner. Older keys omit this.
   */
  ownerUserId?: string;
  /**
   * T15: untrusted IFC labels from memory notes quoted into an Agent Chat turn.
   * Gateway feeds these into session IFC via `extraLabels` so writes/sends gate.
   */
  sessionIfcLabels?: string[];
};

type AuthRefusal = { ok: false; error: string; unavailable?: boolean };

export type ApiKeyClaimsResolveResult = { ok: true; claims: AtrClaims } | AuthRefusal | null;

/**
 * Resolver for presented API keys that are not the static
 * `CLAWQL_API_KEY` (e.g. issued `cqk_` keys or clawql-inference virtual keys).
 * Injected by the MCP HTTP process so `clawql-auth` stays free of an inference
 * dependency. May return a Promise so issued-key checks can read Postgres.
 */
export type ApiKeyClaimsResolver = (
  presented: string,
  headers: AuthHeaderSource,
  /** Set when the caller wants to know more about a failed key. */
  report?: AuthFailureReport
) => ApiKeyClaimsResolveResult | Promise<ApiKeyClaimsResolveResult>;

export type GatewayAuthConfig = {
  mode: AuthMode;
  apiKey?: string;
  /** Tried when presented key does not match static `apiKey` (or apiKey is unset). */
  apiKeyClaimsResolver?: ApiKeyClaimsResolver;
  /** OIDC / JWT verify settings when mode is `oidc`. */
  oidc?: OidcAuthConfig;
  /**
   * When set, Bearer tokens issued by {@link MCPOAuthServer} are accepted.
   * Used for `mcpOAuth` mode or hybrid acceptance alongside apiKey/oidc.
   * Effect-primary — no Promise domain API.
   */
  mcpOAuthValidator?: (bearerToken: string) => Effect.Effect<AtrClaims, unknown>;
};

export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): Effect.Effect<AuthMode> {
  return Effect.sync(() => {
    const raw = env.CLAWQL_AUTH_MODE?.trim().toLowerCase();
    if (raw === "apikey" || raw === "api_key" || raw === "api-key") return "apiKey";
    if (raw === "oidc" || raw === "oauth2") return "oidc";
    if (raw === "mcpoauth" || raw === "mcp_oauth" || raw === "mcp-oauth") return "mcpOAuth";
    return "noAuth";
  });
}

export function loadGatewayAuthConfig(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<GatewayAuthConfig> {
  return Effect.gen(function* () {
    const mode = yield* resolveAuthMode(env);
    const apiKey = env.CLAWQL_API_KEY?.trim();
    return {
      mode,
      apiKey: apiKey || undefined,
      oidc: mode === "oidc" ? loadOidcAuthConfig(env) : undefined,
    };
  });
}

/** Permissive default when gateway auth is noAuth (modularization §4.3). */
export function defaultAdminAtrClaims(subject = "local"): AtrClaims {
  return {
    sub: subject,
    role: "admin",
    scope: ["*"],
  };
}

export type AuthHeaderSource = Record<string, string | string[] | undefined>;

function extractBearer(headers: AuthHeaderSource): string | undefined {
  const bearer = headerValue(headers, "authorization");
  if (!bearer) return undefined;
  const m = /^Bearer\s+(\S+)/i.exec(bearer);
  return m?.[1] ?? (bearer.includes(" ") ? undefined : bearer);
}

/**
 * Agent-chat turn JWT hard failures must not be swallowed into hybrid apiKey
 * fallthrough — missing org/session is fail-closed, not "try the next auth".
 */
function isAgentChatTurnHardFail(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const tag = "_tag" in err ? String((err as { _tag?: unknown })._tag ?? "") : "";
  if (tag !== "AgentChatTurnTokenError") return false;
  const reason = "reason" in err ? String((err as { reason?: unknown }).reason ?? "") : "";
  return (
    reason === "missing_org_id" ||
    reason === "missing_session_id" ||
    reason === "invalid_session_id" ||
    reason === "sign_failed" ||
    reason === "missing_token"
  );
}

function tryMcpOAuthValidator(
  headers: AuthHeaderSource,
  config: GatewayAuthConfig
): Effect.Effect<AtrClaims | null, GatewayAuthError> {
  return Effect.gen(function* () {
    const validator = config.mcpOAuthValidator;
    if (!validator) return null;
    const token = extractBearer(headers);
    if (!token) return null;
    return yield* validator(token).pipe(
      Effect.catch((err) => {
        if (isAgentChatTurnHardFail(err)) {
          const reason =
            err && typeof err === "object" && "reason" in err
              ? String((err as { reason?: unknown }).reason ?? "agent_chat_turn_rejected")
              : "agent_chat_turn_rejected";
          return Effect.fail(new GatewayAuthError({ reason, cause: err }));
        }
        // Expired or revoked, but issued by us: it cannot be another kind of key as well.
        return Effect.flatMap(AuthFailureReportRef, (report) =>
          report?.genuine && !apiKeyHeader(headers)
            ? Effect.fail(new GatewayAuthError({ reason: "Token has expired or was revoked" }))
            : Effect.succeed(null)
        );
      })
    );
  });
}

function apiKeyHeader(headers: AuthHeaderSource): string | undefined {
  return headerValue(headers, "x-api-key") ?? headerValue(headers, "x-clawql-api-key");
}

function headerValue(headers: AuthHeaderSource, name: string): string | undefined {
  const v = headers[name.toLowerCase()] ?? headers[name];
  if (Array.isArray(v)) return v[0]?.trim();
  return typeof v === "string" ? v.trim() : undefined;
}

/**
 * Claim resolution for `noAuth` / `apiKey`. Asynchronous so issued API keys can
 * be read from Postgres. For `oidc`, returns an error directing callers to
 * {@link resolveAtrClaimsFromHeadersEffect}.
 */
export async function resolveAtrClaimsFromHeaders(
  headers: AuthHeaderSource = {},
  config: GatewayAuthConfig = Effect.runSync(loadGatewayAuthConfig()),
  report?: AuthFailureReport
): Promise<{ ok: true; claims: AtrClaims } | AuthRefusal> {
  if (config.mode === "oidc" || config.mode === "mcpOAuth") {
    return {
      ok: false,
      error: `CLAWQL_AUTH_MODE=${config.mode} requires async JWT verification — use resolveAtrClaimsFromHeadersEffect`,
    };
  }

  if (config.mode === "noAuth") {
    // Caller-chosen subject only when a trusted proxy already authenticated
    // (CLAWQL_TRUSTED_PROXY=1). Otherwise claims stay fixed as local admin.
    const trustedProxy =
      process.env.CLAWQL_TRUSTED_PROXY?.trim() === "1" ||
      process.env.CLAWQL_TRUSTED_PROXY?.trim()?.toLowerCase() === "true";
    const sub = trustedProxy ? (headerValue(headers, "x-clawql-subject") ?? "local") : "local";
    return { ok: true, claims: defaultAdminAtrClaims(sub) };
  }

  const bearer = headerValue(headers, "authorization");
  const ownHeader = apiKeyHeader(headers);
  // From here on the key in its own header is judged, not an expired token next to it.
  if (report && ownHeader) report.genuine = false;
  const presented =
    ownHeader ?? (bearer?.toLowerCase().startsWith("bearer ") ? bearer.slice(7).trim() : bearer);

  if (!presented) {
    return { ok: false, error: "Invalid or missing API key" };
  }

  // 1) Injected resolver first (inference virtual keys → tenantId from key.team).
  // Prefer VK over static CLAWQL_API_KEY so managed gateways that set both to the
  // same secret still get tenant claims (not spoofable client headers).
  if (config.apiKeyClaimsResolver) {
    try {
      const resolved = await config.apiKeyClaimsResolver(presented, headers, report);
      if (resolved) {
        if (resolved.ok === false && isGatewayAuthUnavailable(resolved)) {
          console.error("[clawql-auth] issued API key store unavailable:", resolved.error);
          return { ok: false, error: GATEWAY_AUTH_UNAVAILABLE_MESSAGE, unavailable: true };
        }
        return resolved;
      }
    } catch (cause) {
      console.error("[clawql-auth] issued API key store unavailable:", cause);
      return { ok: false, error: GATEWAY_AUTH_UNAVAILABLE_MESSAGE, unavailable: true };
    }
  }

  // 2) Static CLAWQL_API_KEY (legacy / bootstrap)
  if (config.apiKey && apiKeysEqual(presented, config.apiKey)) {
    const trustedProxy =
      process.env.CLAWQL_TRUSTED_PROXY?.trim() === "1" ||
      process.env.CLAWQL_TRUSTED_PROXY?.trim()?.toLowerCase() === "true";
    return {
      ok: true,
      claims: {
        sub: trustedProxy ? (headerValue(headers, "x-clawql-subject") ?? "api-key") : "api-key",
        role: trustedProxy ? (headerValue(headers, "x-clawql-role") ?? "operator") : "operator",
        scope: ["execute", "search", "memory"],
      },
    };
  }

  if (!config.apiKey && !config.apiKeyClaimsResolver) {
    return { ok: false, error: "CLAWQL_AUTH_MODE=apiKey but CLAWQL_API_KEY is unset" };
  }

  return { ok: false, error: "Invalid or missing API key" };
}

/**
 * Effect claim resolution — supports `oidc` JWT verify plus `noAuth` / `apiKey`.
 * Failures surface on the typed {@link GatewayAuthError} channel.
 */
export function resolveAtrClaimsFromHeadersEffect(
  headers: AuthHeaderSource = {},
  config: GatewayAuthConfig = Effect.runSync(loadGatewayAuthConfig())
): Effect.Effect<AtrClaims, GatewayAuthError> {
  return Effect.gen(function* () {
    if (config.mcpOAuthValidator) {
      const fromMcp = yield* tryMcpOAuthValidator(headers, config);
      if (fromMcp) return fromMcp;
      if (config.mode === "mcpOAuth") {
        return yield* Effect.fail(
          new GatewayAuthError({ reason: "Invalid or missing MCP OAuth Bearer token" })
        );
      }
    }

    if (config.mode === "oidc") {
      return yield* resolveOidcAtrClaimsFromHeadersEffect(
        headers,
        config.oidc ?? loadOidcAuthConfig()
      ).pipe(
        Effect.mapError((err) => new GatewayAuthError({ reason: err.reason, cause: err.cause }))
      );
    }

    const report = yield* AuthFailureReportRef;
    const result = yield* Effect.tryPromise({
      try: () => resolveAtrClaimsFromHeaders(headers, config, report),
      catch: (cause) => {
        console.error("[clawql-auth] gateway auth store unavailable:", cause);
        return new GatewayAuthError({
          reason: GATEWAY_AUTH_UNAVAILABLE_MESSAGE,
          cause,
          status: 503,
        });
      },
    });
    if (result.ok) return result.claims;
    if (result.unavailable) {
      return yield* Effect.fail(
        new GatewayAuthError({
          reason: GATEWAY_AUTH_UNAVAILABLE_MESSAGE,
          status: 503,
        })
      );
    }
    return yield* Effect.fail(new GatewayAuthError({ reason: result.error, status: 401 }));
  });
}

/** Assert gateway auth (Effect form) — fails with {@link GatewayAuthError}. */
export function assertGatewayAuthEffect(
  headers: AuthHeaderSource = {},
  config: GatewayAuthConfig = Effect.runSync(loadGatewayAuthConfig())
): Effect.Effect<AtrClaims, GatewayAuthError> {
  return resolveAtrClaimsFromHeadersEffect(headers, config);
}
