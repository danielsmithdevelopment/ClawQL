import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { OPENCLAW_MCP_SELECTION_NOTE, OPENCLAW_MCP_SKIP_NOTE } from "./agent-chat-openclaw-mcp";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("OpenClaw MCP selection note", () => {
  it("tells the composer that per-turn Ontologiql MCP cannot attach and Gateway MCP is unverified", () => {
    expect(OPENCLAW_MCP_SELECTION_NOTE).toBe(
      "Ontologiql MCP cannot be attached per turn to OpenClaw. Configure it on your OpenClaw Gateway. This console cannot verify that it was."
    );
    expect(OPENCLAW_MCP_SKIP_NOTE).toMatch(/not attached per turn/);
    expect(OPENCLAW_MCP_SKIP_NOTE).toMatch(/OpenClaw ACP rejects per-session MCP servers/);
    expect(OPENCLAW_MCP_SKIP_NOTE).toMatch(/cannot verify that configuration/);
  });

  it("renders the selection note on the Agent Chat composer when OpenClaw is picked", () => {
    const composer = readFileSync(
      join(root, "components/managed/agent-chat/AgentChatComposer.tsx"),
      "utf8"
    );
    expect(composer).toContain("OPENCLAW_MCP_SELECTION_NOTE");
    expect(composer).toContain('data-testid="agent-chat-openclaw-mcp-note"');
    expect(composer).toContain('selectedProvider?.id === "openclaw"');
  });
});
