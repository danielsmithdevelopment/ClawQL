import { describe, expect, it } from "vitest";

import {
  AgentChatSessionForbiddenError,
  assertCanMutateAgentChatSession,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { createAgentChatSession } from "@/lib/managed/live/agent-session-journal";

describe("assertCanMutateAgentChatSession", () => {
  const base = createAgentChatSession({
    title: "owned",
    codingAgent: "Cursor",
    providerId: "cursor",
    providerLabel: "Cursor",
    modelId: "Agent default",
    createdByUserId: "user_owner",
  });

  it("allows the owner", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: "user_owner",
        isAdmin: false,
      })
    ).not.toThrow();
  });

  it("allows an org admin for another member's thread", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: "user_other",
        isAdmin: true,
      })
    ).not.toThrow();
  });

  it("forbids a non-owner non-admin", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: "user_other",
        isAdmin: false,
      })
    ).toThrow(AgentChatSessionForbiddenError);
  });

  it("forbids non-admins on legacy sessions without createdByUserId", () => {
    const legacy = { ...base, createdByUserId: null };
    expect(() =>
      assertCanMutateAgentChatSession({
        session: legacy,
        actorUserId: "user_owner",
        isAdmin: false,
      })
    ).toThrow(AgentChatSessionForbiddenError);
    expect(() =>
      assertCanMutateAgentChatSession({
        session: legacy,
        actorUserId: "user_owner",
        isAdmin: true,
      })
    ).not.toThrow();
  });

  it("forbids when actorUserId is missing without treating it as a TypeError", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: undefined,
        isAdmin: false,
      })
    ).toThrow(AgentChatSessionForbiddenError);
  });
});
