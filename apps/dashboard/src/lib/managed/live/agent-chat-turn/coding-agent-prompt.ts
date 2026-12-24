/**
 * Coding-agent prompt text for Agent Chat turns.
 */
import { type AgentChatSession } from "@/lib/managed/live/agent-session-journal";

/** Prior operator/agent lines, excluding the current operator prompt when it is already stored. */
export function priorConversationLines(session: AgentChatSession, currentPrompt: string): string[] {
  const rows = session.messages
    .filter((message) => message.role === "operator" || message.role === "agent")
    .map((message) => ({
      role: message.role,
      text: message.text,
    }));
  const last = rows[rows.length - 1];
  if (last?.role === "operator" && last.text === currentPrompt) {
    rows.pop();
  }
  return rows.map((row) =>
    row.role === "operator" ? `User: ${row.text}` : `Assistant: ${row.text}`
  );
}

/**
 * After a provider or model change, the next coding-agent prompt must include
 * the thread so far. Same-provider follow-ups keep the latest user message.
 */
export function codingAgentPromptText(
  session: AgentChatSession,
  currentPrompt: string,
  carryContext: boolean
): string {
  if (!carryContext) return currentPrompt;
  const prior = priorConversationLines(session, currentPrompt);
  if (prior.length === 0) return currentPrompt;
  return [
    "Prior conversation in this thread:",
    ...prior,
    "",
    "Current message:",
    currentPrompt,
  ].join("\n");
}
