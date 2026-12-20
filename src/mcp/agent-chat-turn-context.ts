/**
 * Agent Chat turn binding for MCP handlers.
 * HTTP auth already verified the bearer; tools read org/session/tokenUse here.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type AgentChatTurnContext = {
  readonly tokenUse?: string;
  readonly orgId?: string;
  readonly sessionId?: string;
  readonly sub?: string;
};

const store = new AsyncLocalStorage<AgentChatTurnContext>();

export function runWithAgentChatTurnContext<T>(ctx: AgentChatTurnContext, fn: () => T): T {
  return store.run(ctx, fn);
}

export function getAgentChatTurnContext(): AgentChatTurnContext | undefined {
  return store.getStore();
}
