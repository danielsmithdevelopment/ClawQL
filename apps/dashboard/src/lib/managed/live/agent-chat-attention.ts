/**
 * Track E1 — attention ordering for Agent Chat thread lists.
 * Pure helpers safe for both server journal listing and the client sidebar.
 */

export type AgentChatAttentionStatus = "working" | "waiting_approval" | "blocked" | "done" | "idle";

/**
 * Lower rank = needs a person sooner.
 * waiting_approval → blocked → working → idle → done.
 */
export const AGENT_CHAT_ATTENTION_RANK: Readonly<Record<AgentChatAttentionStatus, number>> = {
  waiting_approval: 0,
  blocked: 1,
  working: 2,
  idle: 3,
  done: 4,
};

/** Sort threads so what needs a person is first; tie-break by newest `updatedAt`. */
export function compareAgentChatSessionsByAttention(
  a: { readonly status: AgentChatAttentionStatus; readonly updatedAt: string },
  b: { readonly status: AgentChatAttentionStatus; readonly updatedAt: string }
): number {
  const rank =
    (AGENT_CHAT_ATTENTION_RANK[a.status] ?? 99) - (AGENT_CHAT_ATTENTION_RANK[b.status] ?? 99);
  if (rank !== 0) return rank;
  return b.updatedAt.localeCompare(a.updatedAt);
}

export function sortAgentChatSessionsByAttention<
  T extends { readonly status: AgentChatAttentionStatus; readonly updatedAt: string },
>(sessions: readonly T[]): T[] {
  return [...sessions].sort(compareAgentChatSessionsByAttention);
}
