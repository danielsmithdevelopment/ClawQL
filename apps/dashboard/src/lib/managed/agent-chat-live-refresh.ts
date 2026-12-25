/**
 * Agent Chat live refresh policy.
 * The stream carries messages, activity, approval, and partial text. File changes,
 * queued messages, the pull request, and other threads still need GET refresh.
 */

export const AGENT_CHAT_THREAD_LIST_REFRESH_MS = 5_000;

export type AgentChatLiveRefreshSession = {
  readonly id: string;
  readonly status: string;
  readonly reason: string | null;
  readonly messages: unknown;
  readonly pendingPermission: unknown;
  readonly activity?: unknown;
};

/** Reload the open thread when the stream reports a different status. */
export function shouldReloadSelectedAgentChatThread(input: {
  readonly previousStatus: string | null | undefined;
  readonly nextStatus: string | null | undefined;
}): boolean {
  if (input.nextStatus == null || input.nextStatus === "") return false;
  return input.nextStatus !== input.previousStatus;
}

/**
 * Keep the 5s list refresh even while the stream is live.
 * `streamLive` is accepted so callers can pass page state without gating the timer.
 */
export function startAgentChatThreadListRefresh(input: {
  readonly streamLive?: boolean;
  readonly refresh: () => void;
  readonly intervalMs?: number;
  readonly schedule?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly cancel?: (id: ReturnType<typeof setInterval>) => void;
}): () => void {
  void input.streamLive;
  const intervalMs = input.intervalMs ?? AGENT_CHAT_THREAD_LIST_REFRESH_MS;
  const schedule = input.schedule ?? ((handler, ms) => setInterval(handler, ms));
  const cancel = input.cancel ?? ((id) => clearInterval(id));
  const id = schedule(input.refresh, intervalMs);
  return () => cancel(id);
}

/**
 * Apply a thread-list GET. While the stream is live, keep the selected thread's
 * streamed messages, activity, approval, status, and reason so a list poll cannot
 * roll those back. Other fields (changes, queued, pull request) come from GET.
 */
export function mergeAgentChatSessionsAfterListRefresh<
  T extends AgentChatLiveRefreshSession,
>(input: {
  readonly previous: readonly T[];
  readonly listed: readonly T[];
  readonly selectedId: string | null;
  readonly streamLive: boolean;
}): T[] {
  if (!input.streamLive || !input.selectedId) return [...input.listed];
  const previousById = new Map(input.previous.map((session) => [session.id, session]));
  return input.listed.map((listed) => {
    if (listed.id !== input.selectedId) return listed;
    const current = previousById.get(listed.id);
    if (!current) return listed;
    return {
      ...listed,
      messages: current.messages,
      activity: current.activity,
      pendingPermission: current.pendingPermission,
      status: current.status,
      reason: current.reason,
    };
  });
}
