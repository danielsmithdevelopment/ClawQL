import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { validateAgentChatTurnTokenEffect } from "clawql-auth";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import { handleAgentChatStartChildToolInput } from "./agent-chat-env-tools.js";
import { runWithAgentChatTurnContext } from "./agent-chat-turn-context.js";
import { decideAtrToolScope } from "./atr-tool-scope.js";
import { createRegisteredMcpServerAsync } from "./mcp-server-factory.js";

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

  it("ACD-08 lists the child tools to an agent and calls the console as that org and thread", async () => {
    const calls: { path: string; token: string; body: Record<string, unknown> }[] = [];
    const console_ = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        calls.push({
          path: req.url ?? "",
          token: (req.headers.authorization ?? "").replace(/^Bearer /, ""),
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.end(JSON.stringify({ child: { id: "acs_child" } }));
      });
    });
    await new Promise<void>((resolve) => console_.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("CLAWQL_WORM_LOCAL", "memory");
    vi.stubEnv("CLAWQL_MCP_OAUTH_SIGNING_SECRET", "agent-chat-env-tools-signing-secret-32b!!");
    vi.stubEnv(
      "CLAWQL_AGENT_CHAT_CONSOLE_URL",
      `http://127.0.0.1:${(console_.address() as AddressInfo).port}`
    );
    const server = await createRegisteredMcpServerAsync();
    const client = new Client({ name: "agent", version: "1" });
    try {
      const [toServer, toClient] = InMemoryTransport.createLinkedPair();
      await runWithAgentChatTurnContext(
        { tokenUse: "agent-chat-turn", orgId: "org_live", sessionId: "acs_parent", sub: "ana" },
        async () => {
          await server.connect(toClient);
          await client.connect(toServer);
          const names = (await client.listTools()).tools.map((tool) => tool.name);
          expect(names).toEqual(
            expect.arrayContaining([
              "agent_chat_start_child",
              "agent_chat_prompt_child",
              "agent_chat_wait_child",
            ])
          );
          for (const [name, args] of [
            ["agent_chat_start_child", {}],
            ["agent_chat_prompt_child", { childSessionId: "acs_child", prompt: "go" }],
            ["agent_chat_wait_child", { childSessionId: "acs_child" }],
          ] as const) {
            const result = await client.callTool({ name, arguments: args });
            expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
          }
        }
      );
      expect(calls.map((call) => [call.path, call.body.operation])).toEqual([
        ["/api/managed/agent-chat/env", "start_child"],
        ["/api/managed/agent-chat/env", "prompt_child"],
        ["/api/managed/agent-chat/env", "wait_child"],
      ]);
      for (const call of calls) {
        const claims = await Effect.runPromise(
          validateAgentChatTurnTokenEffect({ bearerToken: call.token })
        );
        expect(claims).toMatchObject({ orgId: "org_live", sessionId: "acs_parent" });
      }
    } finally {
      vi.unstubAllEnvs();
      await client.close();
      await server.close();
      await new Promise((resolve) => console_.close(resolve));
    }
  });
});
