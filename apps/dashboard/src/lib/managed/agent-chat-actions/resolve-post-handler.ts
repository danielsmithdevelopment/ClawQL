import { handleSendAgentChatTurn } from "./send";
import type { AgentChatActionHandler } from "./types";

export function resolveAgentChatPostHandler(
  action: unknown,
  handlers: Record<string, AgentChatActionHandler>
): AgentChatActionHandler {
  if (typeof action === "string" && Object.hasOwn(handlers, action)) {
    return handlers[action]!;
  }
  return handleSendAgentChatTurn;
}