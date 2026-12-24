import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { sendAgentChatTurnEffect } from "./agent-chat-turn";
import { listAgentChatSessionsEffect } from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-chat-ctx-"));
}

function liveEnv(home: string, pathEnv: string): NodeJS.ProcessEnv {
  const inherited = process.env.PATH ?? "";
  process.env.CLAWQL_E2E_HARNESS = "1";
  if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
    PATH: pathEnv ? `${pathEnv}${delimiter}${inherited}` : inherited,
    NODE_ENV: process.env.NODE_ENV === "production" ? "test" : process.env.NODE_ENV || "test",
    CLAWQL_E2E_HARNESS: "1",
  };
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args}`))));
  });
}

async function fixtureRepository(): Promise<{
  fullName: string;
  ref: string;
  cloneUrl: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "clawql-agent-repo-"));
  const work = join(root, "work");
  const bare = join(root, "bare.git");
  await mkdir(work, { recursive: true });
  await runGit(work, ["init"]);
  await runGit(work, ["config", "user.email", "test@example.test"]);
  await runGit(work, ["config", "user.name", "Test"]);
  await writeFile(join(work, "README.md"), "# agent-chat fixture\n", "utf8");
  await runGit(work, ["add", "README.md"]);
  await runGit(work, ["commit", "-m", "init"]);
  await runGit(work, ["branch", "-M", "main"]);
  await runGit(root, ["clone", "--bare", work, bare]);
  return {
    fullName: "acme/widgets",
    ref: "main",
    cloneUrl: `file://${bare}`,
  };
}

type CapturedChat = {
  model?: unknown;
  messages?: unknown;
};

function startLocalModelServer(input: {
  readonly models: readonly string[];
  readonly reply: string;
  readonly chats: CapturedChat[];
}): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url === "/api/tags") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: input.models.map((name) => ({ name })) }));
      return;
    }
    if (req.url === "/api/chat" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as CapturedChat;
        input.chats.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: { role: "assistant", content: input.reply } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise((closeResolve, closeReject) =>
            server.close((err) => (err ? closeReject(err) : closeResolve()))
          ),
      });
    });
  });
}

function fakeAcpAgent(input: {
  readonly reply?: string;
  readonly captureNewSessionPath?: string;
  readonly capturePromptPath?: string;
  readonly captureSetModelPath?: string;
  readonly reportModel?: string | null;
  readonly reportModels?: readonly string[];
  readonly rejectModel?: string | null;
}): string {
  return `#!/usr/bin/env node
const reply = ${JSON.stringify(input.reply ?? "ok")};
const captureNewSessionPath = ${JSON.stringify(input.captureNewSessionPath ?? "")};
const capturePromptPath = ${JSON.stringify(input.capturePromptPath ?? "")};
const captureSetModelPath = ${JSON.stringify(input.captureSetModelPath ?? "")};
const reportModel = ${JSON.stringify(input.reportModel === undefined ? "fake/model" : input.reportModel)};
const reportModels = ${JSON.stringify(input.reportModels ?? ["fake/model", "fake/other"])};
const rejectModel = ${JSON.stringify(input.rejectModel ?? "")};
let currentModel = reportModel;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      if (captureNewSessionPath) {
        require("node:fs").writeFileSync(captureNewSessionPath, JSON.stringify(msg.params ?? {}));
      }
      const result = { sessionId: "sess_fake" };
      if (currentModel) {
        result.configOptions = [{
          id: "model",
          category: "model",
          currentValue: currentModel,
          options: reportModels.map((value) => ({ value, name: value })),
        }];
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    } else if (msg.method === "session/set_config_option") {
      if (captureSetModelPath) {
        require("node:fs").writeFileSync(captureSetModelPath, JSON.stringify({ method: msg.method, params: msg.params ?? {} }));
      }
      const value = msg.params && msg.params.value;
      if (rejectModel && value === rejectModel) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "model not available" } }) + "\\n");
      } else {
        currentModel = value || currentModel;
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", category: "model", currentValue: currentModel, options: reportModels.map((item) => ({ value: item, name: item })) }] } }) + "\\n");
      }
    } else if (msg.method === "session/set_model") {
      if (captureSetModelPath) {
        require("node:fs").writeFileSync(captureSetModelPath, JSON.stringify({ method: msg.method, params: msg.params ?? {} }));
      }
      const value = msg.params && msg.params.modelId;
      if (rejectModel && value === rejectModel) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "model not available" } }) + "\\n");
      } else {
        currentModel = value || currentModel;
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { models: { currentModelId: currentModel } } }) + "\\n");
      }
    } else if (msg.method === "session/cancel") {
      return;
    } else if (msg.method === "session/prompt") {
      if (capturePromptPath) {
        require("node:fs").writeFileSync(capturePromptPath, JSON.stringify(msg.params ?? {}));
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`;
}

describe("agent chat provider and model context", { timeout: 30_000 }, () => {
  it("sends the selected local modelId and keeps follow-ups on the thread provider", async () => {
    const home = await tempHome();
    const chats: CapturedChat[] = [];
    const local = await startLocalModelServer({
      models: ["qwen2.5:0.5b", "llama3.2:1b"],
      reply: "local-ok",
      chats,
    });
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${local.port}`,
    };
    try {
      const first = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "remember the token zebra",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      expect(first.providerId).toBe("local");
      expect(first.modelId).toBe("qwen2.5:0.5b");
      expect(chats[0]?.model).toBe("qwen2.5:0.5b");

      await expect(
        Effect.runPromise(
          sendAgentChatTurnEffect({
            prompt: "switch without permission",
            sessionId: first.id,
            providerId: "opencode",
            modelId: "Agent default",
            orgId: "org_live",
            actor: "dana@example.test",
            env,
          })
        )
      ).rejects.toThrow(/stays with its provider/);
    } finally {
      await local.close();
    }
  });

  it("does not send Agent default into the ACP session and stores the reported model", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const captureNew = join(home, "session-new.json");
    const captureSet = join(home, "session-set-model.json");
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "acp-ok",
        captureNewSessionPath: captureNew,
        captureSetModelPath: captureSet,
        reportModel: "fake/model",
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const repository = await fixtureRepository();
    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env: liveEnv(home, bin),
      })
    );
    const created = JSON.parse(await readFile(captureNew, "utf8")) as Record<string, unknown>;
    expect(created.cwd).toBeTruthy();
    expect(created).not.toHaveProperty("model");
    expect(created).not.toHaveProperty("modelId");
    expect(JSON.stringify(created)).not.toContain("Agent default");
    await expect(readFile(captureSet, "utf8")).rejects.toThrow();
    expect(session.modelId).toBe("fake/model");
  });

  it("passes a selected coding-agent model into the ACP session", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const captureSet = join(home, "session-set-model.json");
    const capturePrompt = join(home, "session-prompt-model.json");
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "first-ok",
        reportModel: "fake/model",
        reportModels: ["fake/model", "fake/other"],
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const repository = await fixtureRepository();
    const env = liveEnv(home, bin);
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "remember the token zebra",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env,
      })
    );
    expect(first.modelId).toBe("fake/model");

    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "model-ok",
        captureSetModelPath: captureSet,
        capturePromptPath: capturePrompt,
        reportModel: "fake/model",
        reportModels: ["fake/model", "fake/other"],
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);

    const second = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "what token did I name?",
        sessionId: first.id,
        providerId: "opencode",
        modelId: "fake/other",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    const sent = JSON.parse(await readFile(captureSet, "utf8")) as {
      method?: string;
      params?: { value?: string; modelId?: string };
    };
    expect(sent.method).toBe("session/set_config_option");
    expect(sent.params?.value).toBe("fake/other");
    const promptParams = JSON.parse(await readFile(capturePrompt, "utf8")) as {
      prompt?: { type?: string; text?: string }[];
    };
    const promptText = (promptParams.prompt ?? []).map((block) => block.text ?? "").join("\n");
    expect(promptText).toBe("what token did I name?");
    expect(promptText).not.toContain("remember the token zebra");
    expect(second.modelId).toBe("fake/other");
    expect(second.messages.some((message) => message.text.includes("did not accept"))).toBe(false);
  });

  it("records an honest thread note when the coding agent rejects the selected model", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const captureSet = join(home, "session-set-reject.json");
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "first-ok",
        reportModel: "fake/model",
        reportModels: ["fake/model", "fake/other"],
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const repository = await fixtureRepository();
    const env = liveEnv(home, bin);
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env,
      })
    );

    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "still-default",
        captureSetModelPath: captureSet,
        reportModel: "fake/model",
        reportModels: ["fake/model", "fake/other"],
        rejectModel: "fake/other",
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);

    const second = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "use the other model",
        sessionId: first.id,
        providerId: "opencode",
        modelId: "fake/other",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    const sent = JSON.parse(await readFile(captureSet, "utf8")) as {
      params?: { value?: string };
    };
    expect(sent.params?.value).toBe("fake/other");
    expect(second.modelId).toBe("fake/model");
    expect(second.modelId).not.toBe("fake/other");
    const note = second.messages.find((message) => message.role === "system")?.text ?? "";
    expect(note).toContain("did not accept the selected model fake/other");
    expect(note).toContain("The picker did not change the model this agent ran.");
    expect(
      second.messages.some(
        (message) => message.role === "agent" && message.text === "still-default"
      )
    ).toBe(true);
  });

  it("carries prior local messages when the person switches the local model", async () => {
    const home = await tempHome();
    const chats: CapturedChat[] = [];
    const local = await startLocalModelServer({
      models: ["qwen2.5:0.5b", "llama3.2:1b"],
      reply: "token is zebra",
      chats,
    });
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${local.port}`,
    };
    try {
      const first = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "remember the token zebra",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      const second = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "what token did I name?",
          sessionId: first.id,
          providerId: "local",
          modelId: "llama3.2:1b",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      expect(second.modelId).toBe("llama3.2:1b");
      expect(chats[1]?.model).toBe("llama3.2:1b");
      const messages = chats[1]?.messages as { role: string; content: string }[] | undefined;
      expect(messages?.some((row) => row.content.includes("remember the token zebra"))).toBe(true);
      expect(messages?.some((row) => row.content.includes("token is zebra"))).toBe(true);
      expect(messages?.some((row) => row.content.includes("what token did I name?"))).toBe(true);
    } finally {
      await local.close();
    }
  });

  it("carries prior conversation when Change agent moves a local thread to a coding agent", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const captureNew = join(home, "session-new.json");
    const capturePrompt = join(home, "session-prompt.json");
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "coding-ok",
        captureNewSessionPath: captureNew,
        capturePromptPath: capturePrompt,
        reportModel: "fake/model",
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const chats: CapturedChat[] = [];
    const local = await startLocalModelServer({
      models: ["qwen2.5:0.5b"],
      reply: "token is zebra",
      chats,
    });
    const env = {
      ...liveEnv(home, bin),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${local.port}`,
    };
    try {
      const first = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "remember the token zebra",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      const repository = await fixtureRepository();
      const switched = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "what token did I name?",
          sessionId: first.id,
          providerId: "opencode",
          modelId: "Agent default",
          changeAgent: true,
          repository,
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      const created = JSON.parse(await readFile(captureNew, "utf8")) as Record<string, unknown>;
      expect(created).not.toHaveProperty("model");
      expect(created).not.toHaveProperty("modelId");
      const promptParams = JSON.parse(await readFile(capturePrompt, "utf8")) as {
        prompt?: { type?: string; text?: string }[];
      };
      const promptText = (promptParams.prompt ?? []).map((block) => block.text ?? "").join("\n");
      expect(promptText).toContain("remember the token zebra");
      expect(promptText).toContain("token is zebra");
      expect(promptText).toContain("what token did I name?");
      expect(switched.providerId).toBe("opencode");
      expect(switched.modelId).toBe("fake/model");
    } finally {
      await local.close();
    }
  });

  it("does not treat a coding-agent follow-up as a model switch when the picker still says Agent default", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const captureNew = join(home, "session-new-2.json");
    const capturePrompt = join(home, "session-prompt-2.json");
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "still-fake",
        reportModel: "fake/model",
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const repository = await fixtureRepository();
    const env = liveEnv(home, bin);
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "remember the token zebra",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env,
      })
    );
    expect(first.modelId).toBe("fake/model");

    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "still-fake",
        captureNewSessionPath: captureNew,
        capturePromptPath: capturePrompt,
        reportModel: null,
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);

    const second = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "what token did I name?",
        sessionId: first.id,
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    const created = JSON.parse(await readFile(captureNew, "utf8")) as Record<string, unknown>;
    expect(created).not.toHaveProperty("model");
    expect(created).not.toHaveProperty("modelId");
    expect(JSON.stringify(created)).not.toContain("Agent default");
    const promptParams = JSON.parse(await readFile(capturePrompt, "utf8")) as {
      prompt?: { type?: string; text?: string }[];
    };
    const promptText = (promptParams.prompt ?? []).map((block) => block.text ?? "").join("\n");
    expect(promptText).toBe("what token did I name?");
    expect(promptText).not.toContain("remember the token zebra");
    expect(second.modelId).toBe("fake/model");
    expect(second.modelId).not.toBe("Agent default");
  });

  it("carries prior coding-agent messages when Change agent moves the thread to a local model", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, fakeAcpAgent({ reply: "coding stored zebra" }), "utf8");
    await chmod(opencodePath, 0o755);
    const chats: CapturedChat[] = [];
    const local = await startLocalModelServer({
      models: ["qwen2.5:0.5b"],
      reply: "local heard zebra",
      chats,
    });
    const env = {
      ...liveEnv(home, bin),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${local.port}`,
    };
    try {
      const repository = await fixtureRepository();
      const first = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "remember the token zebra",
          providerId: "opencode",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "dana@example.test",
          repository,
          env,
        })
      );
      const switched = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "what token did I name?",
          sessionId: first.id,
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          changeAgent: true,
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      expect(switched.providerId).toBe("local");
      expect(switched.modelId).toBe("qwen2.5:0.5b");
      expect(chats[0]?.model).toBe("qwen2.5:0.5b");
      const messages = chats[0]?.messages as { role: string; content: string }[] | undefined;
      expect(messages?.some((row) => row.content.includes("remember the token zebra"))).toBe(true);
      expect(messages?.some((row) => row.content.includes("coding stored zebra"))).toBe(true);
      expect(messages?.some((row) => row.content.includes("what token did I name?"))).toBe(true);
    } finally {
      await local.close();
    }
  });

  it("carries conversation on a detached Change agent turn the way the console sends", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const capturePrompt = join(home, "session-prompt-detach.json");
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "detach-ok",
        capturePromptPath: capturePrompt,
        reportModel: "fake/model",
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const chats: CapturedChat[] = [];
    const local = await startLocalModelServer({
      models: ["qwen2.5:0.5b"],
      reply: "token is zebra",
      chats,
    });
    const env = {
      ...liveEnv(home, bin),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${local.port}`,
    };
    try {
      const first = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "remember the token zebra",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      const repository = await fixtureRepository();
      const running = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "what token did I name?",
          sessionId: first.id,
          providerId: "opencode",
          modelId: "Agent default",
          changeAgent: true,
          repository,
          detach: true,
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      expect(running.status).toBe("working");
      const deadline = Date.now() + 8_000;
      let latest = running;
      while (Date.now() < deadline) {
        const rows = await Effect.runPromise(
          listAgentChatSessionsEffect({ orgId: "org_live", env })
        );
        latest = rows.find((row) => row.id === first.id) ?? latest;
        if (latest.status === "idle") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(latest.status).toBe("idle");
      const promptParams = JSON.parse(await readFile(capturePrompt, "utf8")) as {
        prompt?: { type?: string; text?: string }[];
      };
      const promptText = (promptParams.prompt ?? []).map((block) => block.text ?? "").join("\n");
      expect(promptText).toContain("remember the token zebra");
      expect(promptText).toContain("token is zebra");
      expect(promptText).toContain("what token did I name?");
      expect(latest.providerId).toBe("opencode");
      expect(latest.modelId).toBe("fake/model");
    } finally {
      await local.close();
    }
  });
});
