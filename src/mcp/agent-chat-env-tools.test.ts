import { describe, expect, it } from "vitest";

import { handleAgentChatStartChildToolInput } from "./agent-chat-env-tools.js";
import { runWithAgentChatTurnContext } from "./agent-chat-turn-context.js";
import { decideAtrToolScope } from "./atr-tool-scope.js";

describe("agent chat env MCP tools", () => {
  it("refuses environment tools without an agent-chat turn token", async () => {
    const result = await handleAgentChatStartChildToolInput({});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/per-turn token/);
  });

  it("allows Agent Chat turn ATR scope to call environment tools", () => {
    const tokens = ["execute", "search", "memory"];
    expect(decideAtrToolScope("agent_chat_start_child", tokens).allow).toBe(true);
    expect(decideAtrToolScope("agent_chat_list_threads", tokens).allow).toBe(true);
  });

  it("still refuses environment tools when the turn context is missing", async () => {
    const result = await runWithAgentChatTurnContext(
      { tokenUse: "access", orgId: "org_live", sessionId: "acs_parent" },
      () => handleAgentChatStartChildToolInput({})
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/per-turn token/);
  });
});
