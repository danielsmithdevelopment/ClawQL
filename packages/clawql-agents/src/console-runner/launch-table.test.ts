import { describe, expect, it } from "vitest";

import {
  CONSOLE_RUNNER_AGENT_AI_PROVIDER,
  CONSOLE_RUNNER_AGENT_IDS,
  aiProviderForConsoleAgent,
} from "./launch-table.js";

describe("launch-table", () => {
  it("names Claude Code anthropic and Codex openai", () => {
    expect(aiProviderForConsoleAgent({ agentId: "claude" })).toBe("anthropic");
    expect(aiProviderForConsoleAgent({ agentId: "Claude Code" })).toBe("anthropic");
    expect(aiProviderForConsoleAgent({ agentId: "codex" })).toBe("openai");
  });

  it("gives Cursor its own provider entry", () => {
    expect(aiProviderForConsoleAgent({ agentId: "cursor" })).toBe("cursor");
  });

  it("uses local only when Ontologiql started the agent on the local model", () => {
    expect(aiProviderForConsoleAgent({ agentId: "claude", localModel: true })).toBe("local");
  });

  it("marks agents whose provider is not named in code as unknown", () => {
    expect(CONSOLE_RUNNER_AGENT_AI_PROVIDER.kiro).toBe("unknown");
    expect(CONSOLE_RUNNER_AGENT_AI_PROVIDER.copilot).toBe("unknown");
    expect(aiProviderForConsoleAgent({ agentId: "not-an-agent" })).toBe("unknown");
  });

  it("covers every agent id that exists today", () => {
    expect(Object.keys(CONSOLE_RUNNER_AGENT_AI_PROVIDER).sort()).toEqual(
      [...CONSOLE_RUNNER_AGENT_IDS].sort()
    );
  });
});
