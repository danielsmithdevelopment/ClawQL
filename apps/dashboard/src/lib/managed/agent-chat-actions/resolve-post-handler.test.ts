import { describe, expect, it, vi } from "vitest";

vi.mock("./send", () => ({
  handleSendAgentChatTurn: vi.fn(),
}));

import { resolveAgentChatPostHandler } from "./resolve-post-handler";
import { handleSendAgentChatTurn } from "./send";

describe("resolveAgentChatPostHandler", () => {
  const handlers = {
    rename_session: () => Promise.resolve(new Response()),
  };

  it("falls back to send for a non-string action", () => {
    expect(resolveAgentChatPostHandler(42, handlers)).toBe(handleSendAgentChatTurn);
    expect(resolveAgentChatPostHandler(null, handlers)).toBe(handleSendAgentChatTurn);
  });

  it("falls back to send for an unknown action string", () => {
    expect(resolveAgentChatPostHandler("not_a_real_action", handlers)).toBe(handleSendAgentChatTurn);
  });

  it("returns a registered handler for known actions", () => {
    expect(resolveAgentChatPostHandler("rename_session", handlers)).toBe(handlers.rename_session);
  });
});