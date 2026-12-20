import { describe, expect, it } from "vitest";

import {
  defaultAgentChatRunnerUrl,
  ensureDefaultAgentChatRunner,
} from "./agent-chat-default-runner";

describe("default agent chat runner", () => {
  it("does not invent a runner URL during tests", async () => {
    const url = await ensureDefaultAgentChatRunner({
      NODE_ENV: "test",
      CLAWQL_AGENT_CHAT_RUNNER_URL: "",
    });
    expect(url).toBeNull();
  });

  it("keeps an explicit runner URL and honors the disable flag", async () => {
    expect(
      await ensureDefaultAgentChatRunner({
        NODE_ENV: "production",
        CLAWQL_AGENT_CHAT_RUNNER_URL: "http://127.0.0.1:9999",
      })
    ).toBe("http://127.0.0.1:9999");
    expect(
      await ensureDefaultAgentChatRunner({
        NODE_ENV: "production",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
      })
    ).toBeNull();
    expect(defaultAgentChatRunnerUrl({})).toBe("http://127.0.0.1:7734");
  });
});
