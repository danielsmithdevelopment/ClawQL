import { createServer } from "node:http";
import { access, chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import { CLOUD_MODEL_UNAVAILABLE_MESSAGE } from "@/lib/managed/live/agent-chat-cloud-model";
import {
  normalizeAgentChatProviderKind,
  type AgentChatProvider,
} from "@/lib/managed/live/agent-chat-local";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";

const listedProviders = vi.hoisted((): AgentChatProvider[] => [
  {
    id: "local",
    label: "Local model",
    kind: "local",
    available: true,
    models: ["qwen2.5:0.5b"],
    reason: null,
    baseUrl: "http://127.0.0.1:9",
  },
  {
    id: "opencode",
    label: "OpenCode",
    kind: "coding-agent",
    available: true,
    models: ["Agent default"],
    reason: null,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "cloud-model",
    available: true,
    models: ["claude-test"],
    reason: null,
  },
]);

vi.mock("@/lib/managed/live/agent-chat-turn/providers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/managed/live/agent-chat-turn/providers")>();
  return {
    ...actual,
    listAgentChatProvidersEffect: () => Effect.succeed(listedProviders),
  };
});

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-cloud-model-kind-"));
}

function liveEnv(home: string, pathEnv: string, localBaseUrl: string): NodeJS.ProcessEnv {
  const inherited = process.env.PATH ?? "";
  process.env.CLAWQL_E2E_HARNESS = "1";
  if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    PATH: pathEnv ? `${pathEnv}${delimiter}${inherited}` : inherited,
    NODE_ENV: process.env.NODE_ENV === "production" ? "test" : process.env.NODE_ENV || "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: localBaseUrl,
    CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
  };
}

describe("cloud-model provider kind", () => {
  it("accepts cloud-model during kind normalization", () => {
    expect(normalizeAgentChatProviderKind("cloud-model")).toBe("cloud-model");
    expect(normalizeAgentChatProviderKind("local")).toBe("local");
    expect(normalizeAgentChatProviderKind("coding-agent")).toBe("coding-agent");
    expect(normalizeAgentChatProviderKind("cloud")).toBeNull();
  });

  it("refuses a cloud-model turn without starting a local model or coding agent", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    const marker = join(home, "coding-agent-started");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started");
process.exit(1);
`,
      "utf8"
    );
    await chmod(opencodePath, 0o755);

    let localHits = 0;
    const server = createServer((_req, res) => {
      localHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }], message: { content: "local" } })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");

    try {
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Hello from a cloud-model turn",
          providerId: "anthropic",
          modelId: "claude-test",
          orgId: "org_live",
          actor: "dana@example.test",
          env: liveEnv(home, bin, `http://127.0.0.1:${address.port}`),
        })
      );

      expect(session.status).toBe("blocked");
      expect(session.reason).toBe(CLOUD_MODEL_UNAVAILABLE_MESSAGE);
      expect(
        session.messages.some((message) => message.text === CLOUD_MODEL_UNAVAILABLE_MESSAGE)
      ).toBe(true);
      expect(session.messages.some((message) => message.role === "agent")).toBe(false);
      expect(session.messages.some((message) => message.role === "operator")).toBe(true);
      expect(localHits).toBe(0);
      await expect(access(marker)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});
