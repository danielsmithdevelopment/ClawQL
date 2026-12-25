import { describe, expect, it } from "vitest";

import {
  CONSOLE_RUNNER_AGENT_AI_PROVIDER,
  CONSOLE_RUNNER_AGENT_IDS,
  CONSOLE_RUNNER_AGENT_STATE_DIRS,
  CONSOLE_RUNNER_AGENT_STATE_FILES,
  CONSOLE_RUNNER_INNER_SANDBOX,
  CONSOLE_RUNNER_MAC_KEYCHAIN_LOGIN,
  aiProviderForConsoleAgent,
  applyInnerSandboxLaunch,
  innerSandboxUnavailableReason,
  macSandboxUnavailableReason,
  otherConsoleRunnerAgentStateDirs,
  otherConsoleRunnerAgentStateFiles,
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
    expect(Object.keys(CONSOLE_RUNNER_AGENT_STATE_FILES).sort()).toEqual(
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
    expect(CONSOLE_RUNNER_AGENT_STATE_DIRS.opencode).toContain(".local/share/opencode");
    expect(CONSOLE_RUNNER_AGENT_STATE_DIRS.antigravity).toContain(".gemini/antigravity-cli");
    expect(CONSOLE_RUNNER_AGENT_STATE_DIRS.muse).toEqual([".config/muse", ".local/share/muse"]);
    expect(CONSOLE_RUNNER_AGENT_STATE_DIRS.goose).toContain(".local/share/goose");
    expect(CONSOLE_RUNNER_AGENT_STATE_FILES.claude).toEqual([".claude.json"]);
    expect(otherConsoleRunnerAgentStateFiles("codex")).toContain(".claude.json");
    expect(otherConsoleRunnerAgentStateFiles("claude")).not.toContain(".claude.json");
  });

  it("marks Claude and Antigravity unavailable on Mac while the Keychain stays blocked", () => {
    expect(macSandboxUnavailableReason("claude", true)).toMatch(/Keychain/);
    expect(macSandboxUnavailableReason("antigravity", true)).toMatch(/Keychain/);
    expect(macSandboxUnavailableReason("claude", false)).toBeNull();
    expect(
      applyInnerSandboxLaunch("claude", { command: "claude-agent-acp", args: [] }, true)
    ).toBeNull();
    expect(CONSOLE_RUNNER_MAC_KEYCHAIN_LOGIN.claude).toMatch(/cannot read that login/);
  });

  it("points Goose and FX at their documented file stores instead of the Keychain", () => {
    const goose = applyInnerSandboxLaunch("goose", { command: "goose", args: ["acp"] }, true);
    const fx = applyInnerSandboxLaunch("fx", { command: "fx", args: ["acp"] }, true);
    expect(goose?.env?.GOOSE_DISABLE_KEYRING).toBe("1");
    expect(fx?.env?.FX_DISABLE_KEYCHAIN).toBe("1");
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
      if (CONSOLE_RUNNER_MAC_KEYCHAIN_LOGIN[id]) continue;
      expect(CONSOLE_RUNNER_INNER_SANDBOX[id].startsOwnSandbox).toBe(true);
      expect(applyInnerSandboxLaunch(id, { command: id, args: [] }, true)).toBeNull();
    }
  });
});
