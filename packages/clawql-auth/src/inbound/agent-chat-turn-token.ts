/**
 * Agent Chat per-turn MCP bearer — short-lived JWT bound to orgId + sessionId.
 *
 * Minted by the console at turn start and injected into ACP `mcpServers` headers
 * only (never child env). Gateway validates the same signing material used for
 * MCP OAuth. Static deployment env tokens are not accepted on this path.
 */

import { randomBytes } from "node:crypto";
import { Data, Effect } from "effect";
import { SignJWT, jwtVerify, type JWTPayload } from "jose";

import { reportIfExpiredJwtEffect } from "../audit/auth-events.js";
import type { AtrClaims } from "../gateway.js";
import {
  loadMcpOAuthSigningFromEnvEffect,
  mcpOAuthSigningConfigured,
  type McpOAuthSigningError,
  type McpOAuthSigningMaterial,
} from "./mcp-oauth-signing.js";

export const AGENT_CHAT_TURN_TOKEN_USE = "agent-chat-turn" as const;

const DEFAULT_ISSUER = "clawql:agent-chat-turn";
const DEFAULT_TTL_SECONDS = 900;

export class AgentChatTurnTokenError extends Data.TaggedError("AgentChatTurnTokenError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export type AgentChatTurnTokenMintResult = {
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly jti: string;
  readonly claims: AtrClaims;
};

function resolveIssuer(env: NodeJS.ProcessEnv): string {
  return (
    env.CLAWQL_AGENT_CHAT_TURN_TOKEN_ISSUER?.trim() ||
    env.CLAWQL_MCP_OAUTH_ISSUER?.trim() ||
    DEFAULT_ISSUER
  );
}

/** Max TTL — a turn credential must not be tunable into a day-long bearer. */
const MAX_TTL_SECONDS = 1_800; // 30 minutes
const MIN_TTL_SECONDS = 60;

function resolveTtlSeconds(env: NodeJS.ProcessEnv): number {
  const raw = env.CLAWQL_AGENT_CHAT_TURN_TOKEN_TTL_SECONDS?.trim();
  if (!raw) return DEFAULT_TTL_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_TTL_SECONDS || n > MAX_TTL_SECONDS) {
    return DEFAULT_TTL_SECONDS;
  }
  return Math.floor(n);
}

function resolveAudience(env: NodeJS.ProcessEnv): string | undefined {
  return (
    env.CLAWQL_AGENT_CHAT_TURN_TOKEN_AUDIENCE?.trim() ||
    env.CLAWQL_MCP_OAUTH_RESOURCE?.trim() ||
    undefined
  );
}

export function agentChatTurnTokenSigningConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return mcpOAuthSigningConfigured(env);
}

function buildClaims(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorSub?: string | null;
  readonly aiProvider?: string | null;
  readonly ownerUserId?: string | null;
  readonly sessionIfcLabels?: readonly string[] | null;
}): AtrClaims {
  const orgId = input.orgId.trim();
  const sessionId = input.sessionId.trim();
  const actor = input.actorSub?.trim() || "";
  const aiProvider = input.aiProvider?.trim() || "";
  const ownerUserId = input.ownerUserId?.trim() || "";
  const sessionIfcLabels = [
    ...new Set(
      (input.sessionIfcLabels ?? [])
        .map((label) => (typeof label === "string" ? label.trim() : ""))
        .filter(Boolean)
    ),
  ];
  return {
    sub: actor || `agent-chat:${sessionId}`,
    role: "operator",
    scope: ["execute", "search", "memory"],
    orgId,
    tenantId: orgId,
    sessionId,
    tokenUse: AGENT_CHAT_TURN_TOKEN_USE,
    ...(aiProvider ? { aiProvider } : {}),
    ...(ownerUserId ? { ownerUserId } : {}),
    ...(sessionIfcLabels.length > 0 ? { sessionIfcLabels } : {}),
  };
}

function assertTurnClaims(claims: AtrClaims): Effect.Effect<AtrClaims, AgentChatTurnTokenError> {
  const orgId = claims.orgId?.trim() || "";
  const sessionId = claims.sessionId?.trim() || "";
  const tokenUse = claims.tokenUse?.trim() || "";
  if (tokenUse !== AGENT_CHAT_TURN_TOKEN_USE) {
    return Effect.fail(new AgentChatTurnTokenError({ reason: "not_agent_chat_turn_token" }));
  }
  if (!orgId) {
    return Effect.fail(new AgentChatTurnTokenError({ reason: "missing_org_id" }));
  }
  if (!sessionId) {
    return Effect.fail(new AgentChatTurnTokenError({ reason: "missing_session_id" }));
  }
  return Effect.succeed({
    ...claims,
    orgId,
    tenantId: claims.tenantId?.trim() || orgId,
    sessionId,
    tokenUse: AGENT_CHAT_TURN_TOKEN_USE,
  });
}

/**
 * Mint a short-lived Bearer for one Agent Chat turn.
 * Requires MCP OAuth signing env (`CLAWQL_MCP_OAUTH_SIGNING_*`) shared with the gateway.
 */
export const mintAgentChatTurnTokenEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorSub?: string | null;
  readonly aiProvider?: string | null;
  /** T43: thread owner. Private notes of this person are visible on the turn. */
  readonly ownerUserId?: string | null;
  /** T15: untrusted IFC labels from memory notes quoted into this turn. */
  readonly sessionIfcLabels?: readonly string[] | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<AgentChatTurnTokenMintResult, AgentChatTurnTokenError | McpOAuthSigningError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const sessionId = input.sessionId.trim();
    if (!orgId) {
      return yield* Effect.fail(new AgentChatTurnTokenError({ reason: "missing_org_id" }));
    }
    if (!sessionId || sessionId.includes("/") || sessionId.includes("..")) {
      return yield* Effect.fail(new AgentChatTurnTokenError({ reason: "invalid_session_id" }));
    }
    const signing: McpOAuthSigningMaterial = yield* loadMcpOAuthSigningFromEnvEffect(env);
    const claims = buildClaims({
      orgId,
      sessionId,
      actorSub: input.actorSub,
      aiProvider: input.aiProvider,
      ownerUserId: input.ownerUserId,
      sessionIfcLabels: input.sessionIfcLabels,
    });
    const ttlSeconds = resolveTtlSeconds(env);
    const nowMs = input.nowMs ?? Date.now();
    const expiresAtSec = Math.floor(nowMs / 1000) + ttlSeconds;
    const jti = randomBytes(12).toString("hex");
    const issuer = resolveIssuer(env);
    const audience = resolveAudience(env);

    const accessToken = yield* Effect.tryPromise({
      try: () => {
        let jwt = new SignJWT({
          atr: claims,
          jti,
          token_use: AGENT_CHAT_TURN_TOKEN_USE,
        } as JWTPayload)
          .setProtectedHeader({
            alg: signing.algorithm,
            ...(signing.keyId ? { kid: signing.keyId } : {}),
          })
          .setSubject(claims.sub)
          .setIssuer(issuer)
          .setIssuedAt(Math.floor(nowMs / 1000))
          .setExpirationTime(expiresAtSec);
        if (audience) jwt = jwt.setAudience(audience);
        return jwt.sign(signing.signKey);
      },
      catch: (cause) =>
        new AgentChatTurnTokenError({
          reason: "sign_failed",
          cause,
        }),
    });

    return {
      accessToken,
      expiresIn: ttlSeconds,
      jti,
      claims,
    };
  });

/**
 * Validate an Agent Chat turn Bearer. Fails with `not_agent_chat_turn_token` when the
 * JWT is valid but not minted for this path (so callers can fall through to MCP OAuth).
 */
export const validateAgentChatTurnTokenEffect = (input: {
  readonly bearerToken: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AtrClaims, AgentChatTurnTokenError | McpOAuthSigningError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const token = input.bearerToken.trim();
    if (!token) {
      return yield* Effect.fail(new AgentChatTurnTokenError({ reason: "missing_token" }));
    }
    if (!agentChatTurnTokenSigningConfigured(env)) {
      return yield* Effect.fail(new AgentChatTurnTokenError({ reason: "signing_not_configured" }));
    }
    const signing = yield* loadMcpOAuthSigningFromEnvEffect(env);
    const issuer = resolveIssuer(env);
    const audience = resolveAudience(env);

    const atr = yield* Effect.tryPromise({
      try: async () => {
        const { payload } = await jwtVerify(token, signing.verifyKey, {
          issuer,
          algorithms: [signing.algorithm],
          ...(audience ? { audience } : {}),
        });
        const claims = payload.atr as AtrClaims | undefined;
        if (!claims || typeof claims !== "object" || !claims.sub) {
          throw new Error("missing atr claim");
        }
        // Prefer nested atr.tokenUse; accept top-level token_use as a wire hint.
        const topUse =
          typeof (payload as { token_use?: unknown }).token_use === "string"
            ? String((payload as { token_use?: string }).token_use)
            : "";
        if (!claims.tokenUse && topUse) {
          return { ...claims, tokenUse: topUse };
        }
        return claims;
      },
      catch: (cause) =>
        new AgentChatTurnTokenError({
          reason: cause instanceof Error ? cause.message : "verify_failed",
          cause,
        }),
    }).pipe(Effect.tapError((err) => reportIfExpiredJwtEffect(err.cause)));

    return yield* assertTurnClaims(atr);
  });

/**
 * True when the error means an agent-chat turn JWT was recognized but must not
 * fall through to MCP OAuth / API key (missing org/session, assert failures).
 */
export function isAgentChatTurnAuthHardFail(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const tag = "_tag" in err ? String((err as { _tag?: unknown })._tag ?? "") : "";
  const reason = "reason" in err ? String((err as { reason?: unknown }).reason ?? "") : String(err);
  if (tag === "AgentChatTurnTokenError") {
    if (reason === "not_agent_chat_turn_token" || reason === "signing_not_configured") {
      return false;
    }
    // Verify/parse ambiguity may still be a non-turn bearer — allow fallthrough.
    if (
      /unexpected .+ claim|issuer|audience|signature verification|JWSInvalid|Invalid Compact JWS|JWTExpired|exp.+claim|claim timestamp|verify_failed|missing atr claim/i.test(
        reason
      )
    ) {
      return false;
    }
    // missing_org_id, missing_session_id, invalid_session_id, sign_failed, etc.
    return true;
  }
  return false;
}

/** Bearer validator suitable for {@link GatewayAuthConfig.mcpOAuthValidator} composition. */
export function createAgentChatTurnBearerValidator(
  env: NodeJS.ProcessEnv = process.env
): ((bearerToken: string) => Effect.Effect<AtrClaims, unknown>) | undefined {
  if (!agentChatTurnTokenSigningConfigured(env)) return undefined;
  return (bearerToken) =>
    validateAgentChatTurnTokenEffect({ bearerToken, env }).pipe(Effect.mapError((err) => err));
}

/** Alias — same as {@link validateAgentChatTurnTokenEffect} (review / docs naming). */
export const verifyAgentChatTurnTokenEffect = validateAgentChatTurnTokenEffect;
