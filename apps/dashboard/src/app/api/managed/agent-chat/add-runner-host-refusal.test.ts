import { describe, expect, it } from "vitest";

import {
  AGENT_CHAT_POST_ACTIONS,
  AGENT_CHAT_POST_HANDLERS,
} from "@/lib/managed/agent-chat-actions";

describe("add_runner_host refusal", () => {
  it("does not register add_runner_host", () => {
    expect(AGENT_CHAT_POST_ACTIONS).not.toContain("add_runner_host");
    expect(AGENT_CHAT_POST_HANDLERS.add_runner_host).toBeUndefined();
  });
});
