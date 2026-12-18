import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  parseNativeToolGateBlockFromText,
  policyDecisionForAcpToolActivity,
  policyDecisionFromGateBlock,
  publicMcpInjectionNote,
  resolveAgentChatMcpInjectionEffect,
} from "@/lib/managed/live/agent-chat-mcp-inject";

describe("agent-chat MCP inject (L4 PR1)", () => {
  it("skips honestly when gateway URL is missing", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        env: {
          CLAWQL_AGENT_CHAT_MCP_TOKEN: "tok_test",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(false);
    expect(injection.servers).toEqual([]);
    expect(injection.note).toMatch(/CLAWQL_MANAGED_GATEWAY_URL/);
  });

  it("skips honestly when bearer token is missing", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        env: {
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(false);
    expect(injection.servers).toEqual([]);
    expect(injection.note).toMatch(/CLAWQL_AGENT_CHAT_MCP_TOKEN/);
  });

  it("attaches streamable-http clawql server without inventing Allowed", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        env: {
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
          CLAWQL_AGENT_CHAT_MCP_TOKEN: "tok_secret",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(true);
    expect(injection.servers).toHaveLength(1);
    const server = injection.servers[0]!;
    expect(server.name).toBe("clawql");
    expect(server.url).toBe("https://gw.example.com/mcp");
    expect(server.transport).toBe("streamable-http");
    expect(server.headers).toEqual({ Authorization: "Bearer tok_secret" });
    expect(publicMcpInjectionNote(injection)).not.toMatch(/tok_secret/);
    expect(publicMcpInjectionNote(injection)).toMatch(/Outside gateway/);
  });

  it("parses a NativeToolGate block JSON from tool detail", () => {
    const block = {
      ok: false as const,
      status: "blocked" as const,
      reason: "untrusted read",
      toolName: "memory_recall",
      mechanism: "untrusted_read_taint",
    };
    const parsed = parseNativeToolGateBlockFromText(JSON.stringify(block));
    expect(parsed).toEqual(block);
    expect(policyDecisionFromGateBlock(parsed!)).toEqual({
      outcome: "blocked",
      ruleId: "native-tool-gate.untrusted_read_taint",
    });
  });

  it("parses gate JSON wrapped in prose and maps mandate_required to parked", () => {
    const raw = `Tool failed:\n\`\`\`json\n${JSON.stringify({
      ok: false,
      status: "mandate_required",
      reason: "write needs mandate",
      toolName: "memory_edit",
      mechanism: "park_write",
    })}\n\`\`\``;
    const decision = policyDecisionForAcpToolActivity({
      mcpAttached: true,
      detail: raw,
    });
    expect(decision).toEqual({
      outcome: "parked",
      ruleId: "native-tool-gate.park_write",
    });
  });

  it("never invents Allowed when MCP is attached but detail has no gate deny", () => {
    expect(
      policyDecisionForAcpToolActivity({
        mcpAttached: true,
        detail: "memory_recall ok — 3 hits",
      })
    ).toBeNull();
  });

  it("stays Outside gateway when MCP was not attached even if detail looks like a gate deny", () => {
    const detail = JSON.stringify({
      ok: false,
      status: "blocked",
      reason: "x",
      toolName: "memory_recall",
      mechanism: "policy_path",
    });
    expect(
      policyDecisionForAcpToolActivity({
        mcpAttached: false,
        detail,
      })
    ).toBeNull();
  });
});
