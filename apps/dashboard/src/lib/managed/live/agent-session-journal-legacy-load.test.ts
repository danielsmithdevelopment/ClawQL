import { describe, expect, it } from "vitest";

import { normalizeAgentChatSession } from "@/lib/managed/live/agent-session-journal";

describe("legacy Agent Chat session load", () => {
  it("loads an old saved session that has no later optional fields", () => {
    const session = normalizeAgentChatSession({
      id: "acs_legacy",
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
          role: "operator",
          text: "hello",
          at: "2026-01-01T00:00:00.000Z",
        },
      ],
      pendingPermission: null,
    });
    expect(session.id).toBe("acs_legacy");
    expect(session.messages).toHaveLength(1);
    expect(session.messages[0]?.text).toBe("hello");
    expect(session.repository).toBeNull();
    expect(session.archivedAt).toBeNull();
    expect(session.deletedAt).toBeNull();
  });
});
