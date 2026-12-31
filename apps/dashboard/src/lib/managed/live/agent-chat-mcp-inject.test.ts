import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  gatewayRecordIdForCall,
  gatewayTaintLabelsFromText,
  skipConsoleToolCallEntry,
  mcpInjectionForCodingAgent,
  parseNativeToolGateBlockFromText,
  parseNativeToolSuccessFromText,
  policyDecisionForAcpToolActivity,
  policyDecisionFromGateBlock,
  publicMcpInjectionNote,
  resolveAgentChatMcpInjectionEffect,
} from "@/lib/managed/live/agent-chat-mcp-inject";

const ORG = "org_live";
const SESSION = "acs_testsession";

describe("agent-chat MCP inject (L4 PR1)", () => {
  it("skips honestly when gateway URL is missing", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        orgId: ORG,
        sessionId: SESSION,
        env: {
          CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(false);
    expect(injection.servers).toEqual([]);
    expect(injection.note).toMatch(/CLAWQL_MANAGED_GATEWAY_URL/);
  });

  it("skips honestly when turn-token signing is missing", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        orgId: ORG,
        sessionId: SESSION,
        env: {
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(false);
    expect(injection.servers).toEqual([]);
    expect(injection.note).toMatch(/CLAWQL_MCP_OAUTH_SIGNING_SECRET/);
  });

  it("a Claude Code thread token carries anthropic", async () => {
    const { validateAgentChatTurnTokenEffect } = await import("clawql-auth");
    const env = {
      CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
    } as NodeJS.ProcessEnv;
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        orgId: ORG,
        sessionId: SESSION,
        codingAgent: "Claude Code",
        env,
      })
    );
    expect(injection.attached).toBe(true);
    const auth = injection.servers[0]?.headers?.Authorization ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const claims = await Effect.runPromise(
      validateAgentChatTurnTokenEffect({ bearerToken: token, env })
    );
    expect(claims.aiProvider).toBe("anthropic");
  });

  it("puts the thread owner on the turn token", async () => {
    const { validateAgentChatTurnTokenEffect } = await import("clawql-auth");
    const env = {
      CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
    } as NodeJS.ProcessEnv;
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        orgId: ORG,
        sessionId: SESSION,
        ownerUserId: "user-owner",
        env,
      })
    );
    const auth = injection.servers[0]?.headers?.Authorization ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const claims = await Effect.runPromise(
      validateAgentChatTurnTokenEffect({ bearerToken: token, env })
    );
    expect(claims.ownerUserId).toBe("user-owner");
  });

  it("mints a per-turn Bearer bound to org+session (not a static env token)", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        orgId: ORG,
        sessionId: SESSION,
        env: {
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
          CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
          CLAWQL_AGENT_CHAT_MCP_TOKEN: "tok_static_must_not_be_used",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(true);
    expect(injection.servers).toHaveLength(1);
    const server = injection.servers[0]!;
    expect(server.name).toBe("clawql");
    expect(server.url).toBe("https://gw.example.com/mcp");
    expect(server.transport).toBe("streamable-http");
    const auth = server.headers?.Authorization ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    expect(auth).not.toContain("tok_static_must_not_be_used");
    expect(auth.split(".").length).toBe(3); // JWT
    expect(publicMcpInjectionNote(injection)).not.toMatch(/tok_static/);
    expect(publicMcpInjectionNote(injection)).toMatch(/per-turn token/);
    expect(publicMcpInjectionNote(injection)).toMatch(/Outside gateway/);
    expect(publicMcpInjectionNote(injection)).toMatch(/environment tools/);
  });

  it("allows static token only with explicit labs escape hatch outside production", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        orgId: ORG,
        sessionId: SESSION,
        env: {
          NODE_ENV: "test",
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
          CLAWQL_AGENT_CHAT_MCP_TOKEN_ALLOW_STATIC: "1",
          CLAWQL_AGENT_CHAT_MCP_TOKEN: "tok_labs",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(true);
    expect(injection.servers[0]?.headers?.Authorization).toBe("Bearer tok_labs");
    expect(injection.note).toMatch(/ALLOW_STATIC/);
  });

  it("refuses static token in production even with ALLOW_STATIC=1", async () => {
    const injection = await Effect.runPromise(
      resolveAgentChatMcpInjectionEffect({
        orgId: ORG,
        sessionId: SESSION,
        env: {
          NODE_ENV: "production",
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.com/",
          CLAWQL_AGENT_CHAT_MCP_TOKEN_ALLOW_STATIC: "1",
          CLAWQL_AGENT_CHAT_MCP_TOKEN: "tok_labs",
        } as NodeJS.ProcessEnv,
      })
    );
    expect(injection.attached).toBe(false);
    expect(injection.note).toMatch(/CLAWQL_MCP_OAUTH_SIGNING_SECRET/);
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

  it("does not mark Allowed from a named ClawQL success payload", () => {
    const detail = JSON.stringify({ ok: true, toolName: "memory_recall", hits: [] });
    expect(parseNativeToolSuccessFromText(detail)?.toolName).toBe("memory_recall");
    expect(
      policyDecisionForAcpToolActivity({
        mcpAttached: true,
        detail,
      })
    ).toBeNull();
  });

  it("reads gateway IFC labels from tool JSON", () => {
    expect(
      gatewayTaintLabelsFromText(
        JSON.stringify({
          ok: true,
          toolName: "memory_recall",
          sessionIfcLabels: ["source:untrusted-web"],
        })
      )
    ).toEqual(["source:untrusted-web"]);
  });

  it("drops attached MCP servers for OpenClaw and leaves other agents unchanged", () => {
    const attached = {
      servers: [{ name: "clawql", url: "https://gw.example.test/mcp" }],
      attached: true,
      note: "Ontologiql MCP attached",
    };
    expect(mcpInjectionForCodingAgent("opencode", attached)).toEqual(attached);
    const skipped = mcpInjectionForCodingAgent("openclaw", attached);
    expect(skipped.attached).toBe(false);
    expect(skipped.servers).toEqual([]);
    expect(skipped.note).toMatch(/not attached per turn/);
    expect(skipped.note).toMatch(/OpenClaw ACP rejects per-session MCP servers/);
    expect(skipped.note).toMatch(/cannot verify that configuration/);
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

describe("console entries for tool calls", () => {
  it("keeps the console entry when the title contains clawql and the gateway left no record", () => {
    const update = {
      sessionUpdate: "tool_call",
      title: "Read packages/clawql-api/src/index.ts",
    };
    expect(gatewayRecordIdForCall(update)).toBeNull();
    expect(skipConsoleToolCallEntry(gatewayRecordIdForCall(update))).toBe(false);
  });

  it("skips the console entry only when the gateway record for that call is present", () => {
    expect(skipConsoleToolCallEntry("chain-entry-1")).toBe(true);
    expect(skipConsoleToolCallEntry(null)).toBe(false);
    expect(skipConsoleToolCallEntry("")).toBe(false);
  });
});
