/**
 * Who asked for a held call, and which later calls belong to the same session.
 */

import type { McpRequestContext } from "clawql-core";
import type { PendingRequester } from "./pending-execution-types.js";

/**
 * An agent can open a new MCP session at any time, so a session id cannot carry a block. In Agent
 * Chat the session is the thread. For every other client it is the API key or sign-in it uses,
 * whatever session id it sends. Only a client without either is known by its session id alone.
 */
export function agentSessionScope(context: McpRequestContext | undefined): string {
  const sessionId = context?.sessionId?.trim();
  if (context?.tokenUse === "agent-chat-turn" && sessionId) {
    return JSON.stringify(["chat", sessionId]);
  }
  const keyId = context?.keyId?.trim() ?? "";
  const sub = context?.sub?.trim() ?? "";
  if (keyId || sub) return JSON.stringify(["key", keyId, sub]);
  return JSON.stringify(sessionId ? ["session", sessionId] : ["local"]);
}

export function requesterFromContext(context: McpRequestContext | undefined): PendingRequester {
  const known = {
    keyId: context?.keyId?.trim(),
    sub: context?.sub?.trim(),
    ownerUserId: context?.ownerUserId?.trim(),
    sessionId: context?.sessionId?.trim(),
    tokenUse: context?.tokenUse?.trim(),
    aiProvider: context?.aiProvider?.trim(),
    permissions: context?.atrScopeTokens ? [...context.atrScopeTokens] : undefined,
  };
  return {
    scope: agentSessionScope(context),
    ...Object.fromEntries(Object.entries(known).filter(([, value]) => value)),
  };
}
