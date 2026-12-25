import { describe, expect, it } from "vitest";

import {
  CONSOLE_RUNNER_AGENT_AI_PROVIDER,
  CONSOLE_RUNNER_AGENT_IDS,
  CONSOLE_RUNNER_AGENT_STATE_DIRS,
  CONSOLE_RUNNER_INNER_SANDBOX,
  aiProviderForConsoleAgent,
  applyInnerSandboxLaunch,
  innerSandboxUnavailableReason,
  otherConsoleRunnerAgentStateDirs,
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
    expect(Object.keys(CONSOLE_RUNNER_AGENT_STATE_DIRS).sort()).toEqual(
      [...CONSOLE_RUNNER_AGENT_IDS].sort()
    );
    expect(Object.keys(CONSOLE_RUNNER_INNER_SANDBOX).sort()).toEqual(
      [...CONSOLE_RUNNER_AGENT_IDS].sort()
    );
  });

  it("lists every agent's state folder so the sandbox can block the others", () => {
    for (const id of CONSOLE_RUNNER_AGENT_IDS) {
      expect(CONSOLE_RUNNER_AGENT_STATE_DIRS[id].length).toBeGreaterThan(0);
    }
    expect(otherConsoleRunnerAgentStateDirs("claude")).toContain(".codex");
    expect(otherConsoleRunnerAgentStateDirs("claude")).not.toContain(".claude");
  });

  it("turns off Codex's inner sandbox only with the documented host-sandbox option", () => {
    const launch = applyInnerSandboxLaunch("codex", { command: "codex-acp", args: [] }, true);
    expect(launch?.env?.CODEX_ACP_EXTERNAL_SANDBOX).toBe("true");
    expect(launch?.env?.INITIAL_AGENT_MODE).toBe("external-sandbox");
    expect(innerSandboxUnavailableReason("codex", true)).toBeNull();
  });

  it("marks an agent unavailable when it has its own sandbox and no documented off switch", () => {
    expect(innerSandboxUnavailableReason("codex", false)).toBeNull();
    const blocked = CONSOLE_RUNNER_AGENT_IDS.filter(
      (id) => innerSandboxUnavailableReason(id, true) != null
    );
    for (const id of blocked) {
      expect(CONSOLE_RUNNER_INNER_SANDBOX[id].startsOwnSandbox).toBe(true);
      expect(applyInnerSandboxLaunch(id, { command: id, args: [] }, true)).toBeNull();
    }
  });
});
