/**
 * Console ↔ runner credential — JWT bound to orgId + sessionId.
 *
 * Distinct from the Agent Chat turn token (`tokenUse: "agent-chat-turn"`).
 * A runner credential must not be accepted as a gateway MCP bearer.
 */

import { randomBytes } from "node:crypto";
import { Data, Effect } from "effect";
import { SignJWT, jwtVerify } from "jose";

import type { AtrClaims } from "../gateway.js";
import {
  loadMcpOAuthSigningFromEnvEffect,
  mcpOAuthSigningConfigured,
  type McpOAuthSigningError,
  type McpOAuthSigningMaterial,
} from "./mcp-oauth-signing.js";

export const AGENT_CHAT_RUNNER_TOKEN_USE = "agent-chat-runner" as const;

const DEFAULT_ISSUER = "clawql:agent-chat-runner";
const DEFAULT_TTL_SECONDS = 12 * 60 * 60;

export class AgentChatRunnerTokenError extends Data.TaggedError("AgentChatRunnerTokenError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export function agentChatRunnerTokenSigningConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return mcpOAuthSigningConfigured(env);
}

function resolveIssuer(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN_ISSUER?.trim() || DEFAULT_ISSUER;
}

export type AgentChatRunnerTokenMintResult = {
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly claims: AtrClaims;
};

export const mintAgentChatRunnerTokenEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<
  AgentChatRunnerTokenMintResult,
  AgentChatRunnerTokenError | McpOAuthSigningError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const sessionId = input.sessionId.trim();
    if (!orgId) {
      return yield* Effect.fail(new AgentChatRunnerTokenError({ reason: "missing_org_id" }));
    }
    if (!sessionId || sessionId.includes("/") || sessionId.includes("..")) {
      return yield* Effect.fail(new AgentChatRunnerTokenError({ reason: "invalid_session_id" }));
    }
    const signing: McpOAuthSigningMaterial = yield* loadMcpOAuthSigningFromEnvEffect(env);
    const claims: AtrClaims = {
      sub: `agent-chat-runner:${sessionId}`,
      role: "operator",
      scope: [],
      orgId,
      tenantId: orgId,
      sessionId,
      tokenUse: AGENT_CHAT_RUNNER_TOKEN_USE,
    };
    const nowMs = input.nowMs ?? Date.now();
    const expiresAtSec = Math.floor(nowMs / 1000) + DEFAULT_TTL_SECONDS;
    const issuer = resolveIssuer(env);
    const accessToken = yield* Effect.tryPromise({
      try: () =>
        new SignJWT({ atr: claims, token_use: AGENT_CHAT_RUNNER_TOKEN_USE })
          .setProtectedHeader({ alg: signing.algorithm })
          .setIssuer(issuer)
          .setSubject(claims.sub)
          .setJti(randomBytes(12).toString("hex"))
          .setIssuedAt(Math.floor(nowMs / 1000))
          .setExpirationTime(expiresAtSec)
          .sign(signing.signKey),
      catch: (cause) =>
        new AgentChatRunnerTokenError({
          reason: "sign_failed",
          cause,
        }),
    });
    return { accessToken, expiresIn: DEFAULT_TTL_SECONDS, claims };
  });

export const validateAgentChatRunnerTokenEffect = (input: {
  readonly bearerToken: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AtrClaims, AgentChatRunnerTokenError | McpOAuthSigningError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const token = input.bearerToken.trim();
    if (!token) {
      return yield* Effect.fail(new AgentChatRunnerTokenError({ reason: "missing_token" }));
    }
    const signing = yield* loadMcpOAuthSigningFromEnvEffect(env);
    const issuer = resolveIssuer(env);
    const claims = yield* Effect.tryPromise({
      try: async () => {
        const { payload } = await jwtVerify(token, signing.verifyKey, {
          issuer,
          algorithms: [signing.algorithm],
        });
        const atr = payload.atr as AtrClaims | undefined;
        if (!atr || typeof atr !== "object") throw new Error("missing atr claim");
        return atr;
      },
      catch: (cause) =>
        new AgentChatRunnerTokenError({
          reason: cause instanceof Error ? cause.message : "verify_failed",
          cause,
        }),
    });
    const orgId = claims.orgId?.trim() || "";
    const sessionId = claims.sessionId?.trim() || "";
    if (claims.tokenUse?.trim() !== AGENT_CHAT_RUNNER_TOKEN_USE) {
      return yield* Effect.fail(
        new AgentChatRunnerTokenError({ reason: "not_agent_chat_runner_token" })
      );
    }
    if (!orgId || !sessionId) {
      return yield* Effect.fail(
        new AgentChatRunnerTokenError({ reason: "missing_org_or_session" })
      );
    }
    return { ...claims, orgId, tenantId: claims.tenantId?.trim() || orgId, sessionId };
  });
