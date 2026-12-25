"use client";

import { useEffect } from "react";

/** Live thread updates. The timed refresh on the page stays as a fallback. */
export function useAgentChatStream(input: {
  readonly sessionId: string | null;
  readonly onUpdate: () => void;
}): void {
  const { sessionId, onUpdate } = input;
  useEffect(() => {
    if (!sessionId) return;
    const source = new EventSource(
      `/api/managed/agent-chat/stream?sessionId=${encodeURIComponent(sessionId)}`
    );
    source.onmessage = () => onUpdate();
    return () => source.close();
  }, [sessionId, onUpdate]);
}
