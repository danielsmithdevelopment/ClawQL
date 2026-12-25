import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_CHAT_THREAD_LIST_REFRESH_MS,
  mergeAgentChatSessionsAfterListRefresh,
  shouldReloadSelectedAgentChatThread,
  startAgentChatThreadListRefresh,
} from "./agent-chat-live-refresh";

const pageSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../components/managed/AgentChatPage.tsx"),
  "utf8"
);

describe("Agent Chat live refresh", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("schedules the thread list refresh every 5 seconds while the stream is live", () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const stop = startAgentChatThreadListRefresh({ streamLive: true, refresh });
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(AGENT_CHAT_THREAD_LIST_REFRESH_MS - 1);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(AGENT_CHAT_THREAD_LIST_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(AGENT_CHAT_THREAD_LIST_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("reloads the selected thread only when status changes", () => {
    expect(
      shouldReloadSelectedAgentChatThread({ previousStatus: "working", nextStatus: "working" })
    ).toBe(false);
    expect(
      shouldReloadSelectedAgentChatThread({
        previousStatus: "working",
        nextStatus: "waiting_approval",
      })
    ).toBe(true);
    expect(
      shouldReloadSelectedAgentChatThread({ previousStatus: "working", nextStatus: undefined })
    ).toBe(false);
  });

  it("keeps streamed selected-thread fields when the list refreshes live", () => {
    type Row = {
      id: string;
      status: string;
      reason: string | null;
      messages: { id: string }[];
      pendingPermission: { id: string } | null;
      activity: { id: string }[];
      queued: { id: string }[];
      changes: { path: string }[];
    };
    const previous: Row[] = [
      {
        id: "open",
        status: "working",
        reason: null,
        messages: [{ id: "m2" }],
        pendingPermission: { id: "p1" },
        activity: [{ id: "a2" }],
        queued: [],
        changes: [],
      },
      {
        id: "other",
        status: "idle",
        reason: null,
        messages: [],
        pendingPermission: null,
        activity: [],
        queued: [],
        changes: [],
      },
    ];
    const listed: Row[] = [
      {
        id: "open",
        status: "idle",
        reason: "stale",
        messages: [{ id: "m1" }],
        pendingPermission: null,
        activity: [{ id: "a1" }],
        queued: [{ id: "q1" }],
        changes: [{ path: "a.ts" }],
      },
      {
        id: "other",
        status: "working",
        reason: null,
        messages: [],
        pendingPermission: null,
        activity: [],
        queued: [],
        changes: [],
      },
    ];
    const merged = mergeAgentChatSessionsAfterListRefresh({
      previous,
      listed,
      selectedId: "open",
      streamLive: true,
    });
    expect(merged[0]).toMatchObject({
      id: "open",
      status: "working",
      reason: null,
      messages: [{ id: "m2" }],
      pendingPermission: { id: "p1" },
      activity: [{ id: "a2" }],
      queued: [{ id: "q1" }],
      changes: [{ path: "a.ts" }],
    });
    expect(merged[1]?.status).toBe("working");
  });

  it("wires the page to list refresh, status reload, and live stream updates", () => {
    expect(pageSource).toContain("startAgentChatThreadListRefresh");
    expect(pageSource).toContain("shouldReloadSelectedAgentChatThread");
    expect(pageSource).toContain("reload(selectedId)");
    expect(pageSource).toContain("useAgentChatStream");
    expect(pageSource).toContain("update.messagesAppended");
    expect(pageSource).toContain("update.activityAppended");
    expect(pageSource).toContain("update.pendingPermission");
    expect(pageSource).toContain("update.partial");
    expect(pageSource).toContain("streamLive,");
    expect(pageSource).toContain("if (!selectedId || streamLive ||");
  });
});
