import { describe, expect, it } from "vitest";

import {
  createAgentChatSession,
  normalizeAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

describe("Agent Chat shared session types", () => {
  it("loads an old saved session with default runner, project, localOnly, and sources", () => {
    const session = normalizeAgentChatSession({
      id: "acs_old",
      title: "Old thread",
      status: "idle",
      permissionPolicy: "approval-required",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "llama",
      reason: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [
        {
          id: "msg_1",
          role: "agent",
          text: "hello",
          at: "2026-01-01T00:00:00.000Z",
        },
      ],
      pendingPermission: null,
    });
    expect(session.runnerId).toBeNull();
    expect(session.projectId).toBeNull();
    expect(session.localOnly).toBe(false);
    expect(session.messages[0]?.sources).toBeUndefined();
  });

  it("keeps sources, runnerId, projectId, and localOnly when they are present", () => {
    const session = normalizeAgentChatSession({
      id: "acs_new",
      title: "New thread",
      status: "idle",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      runnerId: "rnr_1",
      projectId: "proj_1",
      localOnly: true,
      messages: [
        {
          id: "msg_1",
          role: "agent",
          text: "cited",
          at: "2026-01-01T00:00:00.000Z",
          sources: [
            {
              n: 1,
              notePath: "Memory/note.md",
              title: "Note",
              page: 2,
              snippet: "cited",
            },
          ],
        },
      ],
    });
    expect(session.runnerId).toBe("rnr_1");
    expect(session.projectId).toBe("proj_1");
    expect(session.localOnly).toBe(true);
    expect(session.messages[0]?.sources?.[0]?.notePath).toBe("Memory/note.md");
  });

  it("creates a new session with null runner fields and localOnly false", () => {
    const session = createAgentChatSession({
      title: "Fresh",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "llama",
    });
    expect(session.runnerId).toBeNull();
    expect(session.projectId).toBeNull();
    expect(session.localOnly).toBe(false);
  });
});
