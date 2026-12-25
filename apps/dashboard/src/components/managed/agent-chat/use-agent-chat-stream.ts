"use client";

import { useEffect, useRef } from "react";

export type AgentChatStreamUpdate = {
  readonly status: string | null;
  readonly reason: string | null;
  readonly pendingPermission: unknown;
  readonly activity: unknown;
  readonly messages?: unknown;
  readonly partial: string | null;
};

/** Live thread updates. The timed refresh on the page stays as a fallback. */
export function useAgentChatStream(input: {
  readonly sessionId: string | null;
  readonly onUpdate: (update: AgentChatStreamUpdate) => void;
}): void {
  const { sessionId, onUpdate } = input;
  const onUpdateRef = useRef(onUpdate);
  useEffect(() => {
    onUpdateRef.current = onUpdate;
  }, [onUpdate]);
  useEffect(() => {
    if (!sessionId) return;
    const source = new EventSource(
      `/api/managed/agent-chat/stream?sessionId=${encodeURIComponent(sessionId)}`
    );
    source.onmessage = (event) => {
      try {
        onUpdateRef.current(JSON.parse(event.data) as AgentChatStreamUpdate);
      } catch {
        // Ignore a malformed snapshot. The timed refresh still reloads the thread.
      }
    };
    return () => source.close();
  }, [sessionId]);
}
