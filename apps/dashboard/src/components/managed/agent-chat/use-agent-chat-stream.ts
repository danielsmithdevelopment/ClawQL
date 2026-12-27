"use client";

import { useEffect, useRef } from "react";

export type AgentChatStreamUpdate = {
  readonly kind?: "snapshot" | "delta";
  readonly status?: string | null;
  readonly reason?: string | null;
  readonly pendingPermission?: unknown;
  readonly pendingGitConfigChange?: unknown;
  readonly activity?: unknown;
  readonly messages?: unknown;
  readonly messagesAppended?: unknown;
  readonly messagesUpdated?: unknown;
  readonly activityAppended?: unknown;
  readonly activityUpdated?: unknown;
  readonly partial?: string | null;
};

/** Live thread updates for messages, activity, approval, status, and partial text. */
export function useAgentChatStream(input: {
  readonly sessionId: string | null;
  readonly onUpdate: (update: AgentChatStreamUpdate) => void;
  readonly onLiveChange?: (live: boolean) => void;
}): void {
  const { sessionId, onUpdate, onLiveChange } = input;
  const onUpdateRef = useRef(onUpdate);
  const onLiveChangeRef = useRef(onLiveChange);
  useEffect(() => {
    onUpdateRef.current = onUpdate;
    onLiveChangeRef.current = onLiveChange;
  }, [onLiveChange, onUpdate]);
  useEffect(() => {
    if (!sessionId) {
      onLiveChangeRef.current?.(false);
      return;
    }
    const source = new EventSource(
      `/api/managed/agent-chat/stream?sessionId=${encodeURIComponent(sessionId)}`
    );
    source.onopen = () => onLiveChangeRef.current?.(true);
    source.onerror = () => onLiveChangeRef.current?.(false);
    source.onmessage = (event) => {
      try {
        onUpdateRef.current(JSON.parse(event.data) as AgentChatStreamUpdate);
      } catch {
        // Ignore a malformed event. The page reloads the thread if the stream drops.
      }
    };
    return () => {
      onLiveChangeRef.current?.(false);
      source.close();
    };
  }, [sessionId]);
}
