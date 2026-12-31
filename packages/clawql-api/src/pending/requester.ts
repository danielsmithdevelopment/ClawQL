/**
 * Who asked for a held call, and which later calls belong to the same session.
 */

import type { McpRequestContext } from "clawql-core";
import type { PendingRequester } from "./pending-execution-types.js";

/**
 * The session a block lasts for. In Agent Chat it is the chat thread, which stays the same when the
 * chat reconnects. For every other client it is the MCP session: it lasts until the client
 * disconnects, and a client that reconnects gets a new one. `"mcp"` is what the gateway puts in when
 * a request has no MCP session, so it names no session. Without a session, nothing can be blocked.
 */
export function agentSessionScope(context: McpRequestContext | undefined): string | undefined {
  const sessionId = context?.sessionId?.trim();
  if (!sessionId || sessionId === "mcp") return undefined;
  const kind = context?.tokenUse === "agent-chat-turn" ? "chat" : "session";
  return JSON.stringify([kind, sessionId]);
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
    ...(agentSessionScope(context) ? { scope: agentSessionScope(context) } : {}),
    ...Object.fromEntries(Object.entries(known).filter(([, value]) => value)),
  };
}
