import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  breakStateWrites,
  stateRowsContaining,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { shouldUsePostgresJsonState, stateDatabaseUrl } from "clawql-core";
import {
  ADD_YOUR_API_KEY_MESSAGE,
  CUT_OFF_LABEL,
  OLDER_MESSAGES_LEFT_OUT,
  CHARS_PER_CONTEXT_TOKEN,
  cloudModelErrorMessage,
  cloudStreamMaxTokensForModel,
  conversationLimitsForModel,
  conversationTooLongFromError,
  estimateCloudConversationContextTokens,
  historyForCloudModel,
  listCloudModelProvidersEffect,
  providerContextTokensFromModelRow,
} from "@/lib/managed/live/agent-chat-cloud-model";
import {
  cloudTurnHeartbeatFresh,
  readCloudTurnSignalEffect,
  setCloudTurnStopRequestedEffect,
  touchCloudTurnHeartbeatEffect,
} from "@/lib/managed/live/agent-chat-cloud-turn-signals";
import { CONTINUITY_CLOUD_MODEL_LOST } from "@/lib/managed/live/agent-chat-continuity";
import { reconcileOrphanAgentChatSessionsEffect } from "@/lib/managed/live/agent-chat-turn";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
} from "@/lib/managed/live/agent-session-journal";
import { normalizeAgentChatProviderKind } from "@/lib/managed/live/agent-chat-local";
import {
  sendAgentChatTurnEffect,
  stopAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-turn";
import { readAgentChatUsage } from "@/lib/managed/live/agent-chat-usage";
import {
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  readAgentChatPartialEffect,
  resetAgentChatPartialsForTests,
} from "@/lib/managed/live/runner-channel-partials";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";

const ORG_A = "org_cloud_a";
const ORG_B = "org_cloud_b";
const ORG_A_KEY = "sk-org-a-cloud-model-key-aaa111";
const ORG_B_KEY = "sk-org-b-cloud-model-key-bbb222";
const SERVER_KEY = "sk-server-must-never-be-used-zzz999";
const homes: string[] = [];

afterEach(async () => {
  resetAgentChatPartialsForTests();
});

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "clawql-cloud-model-"));
  homes.push(home);
  return home;
}

async function writeOrgKey(home: string, orgId: string, openaiApiKey: string): Promise<void> {
  const vaultDir = join(home, "orgs", orgId, "vault");
  await mkdir(vaultDir, { recursive: true });
  await writeFile(join(vaultDir, "providers.json"), JSON.stringify({ openaiApiKey }), "utf8");
}

function liveEnv(home: string, baseUrl: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  process.env.CLAWQL_E2E_HARNESS = "1";
  if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: process.env.NODE_ENV === "production" ? "test" : process.env.NODE_ENV || "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
    CLAWQL_OPENAI_BASE_URL: baseUrl,
    CLAWQL_ANTHROPIC_BASE_URL: baseUrl,
    CLAWQL_GOOGLE_OPENAI_BASE_URL: baseUrl,
    CLAWQL_XAI_BASE_URL: baseUrl,
    OPENAI_API_KEY: SERVER_KEY,
    ANTHROPIC_API_KEY: SERVER_KEY,
    CLAWQL_AGENT_CHAT_LOCAL_BASE_URL:
      extra.CLAWQL_AGENT_CHAT_LOCAL_BASE_URL ?? "http://127.0.0.1:9",
    CLAWQL_AGENT_CHAT_CLOUD_TIMEOUT_MS: extra.CLAWQL_AGENT_CHAT_CLOUD_TIMEOUT_MS ?? "8000",
    ...extra,
  };
}

type FakeMode =
  | "ok"
  | "slow"
  | "401"
  | "credit"
  | "429"
  | "long"
  | "exceed-context"
  | "down"
  | "timeout"
  | "assistant-first"
  | "length";

type SeenRequest = {
  readonly key: string;
  readonly url: string;
  readonly body: string;
};

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(Array.isArray(header) ? (header[0] ?? "") : header);
  return match?.[1]?.trim() ?? "";
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function startFakeProvider(input: {
  readonly modeFor?: (body: string, key: string) => FakeMode;
  readonly seen: SeenRequest[];
}): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handleFake(req, res, input).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        close: () =>
          new Promise((done, fail) => server.close((error) => (error ? fail(error) : done()))),
      });
    });
  });
}

async function handleFake(
  req: IncomingMessage,
  res: ServerResponse,
  input: {
    readonly modeFor?: (body: string, key: string) => FakeMode;
    readonly seen: SeenRequest[];
  }
): Promise<void> {
  const url = req.url ?? "";
  const key = bearer(req) || String(req.headers["x-api-key"] ?? "");
  if (req.method === "GET" && url.endsWith("/models")) {
    input.seen.push({ key, url, body: "" });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "cloud-test-model" }] }));
    return;
  }
  const body = await readBody(req);
  input.seen.push({ key, url, body });
  const mode = input.modeFor?.(body, key) ?? "ok";
  if (mode === "401") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `invalid api key ${key}` } }));
    return;
  }
  if (mode === "credit") {
    res.writeHead(402, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "insufficient_quota" } }));
    return;
  }
  if (mode === "429") {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
    res.end(JSON.stringify({ error: { message: "rate limit" } }));
    return;
  }
  if (mode === "long") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
    return;
  }
  if (mode === "exceed-context") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "request exceed context limit" } }));
    return;
  }
  if (mode === "down") {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "overloaded" } }));
    return;
  }
  if (mode === "timeout") {
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "late" } }] }));
    return;
  }
  if (mode === "assistant-first") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "conversation must start with user" } }));
    return;
  }
  const parsed = JSON.parse(body || "{}") as { stream?: boolean };
  if (parsed.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunks = mode === "slow" ? ["Hel", "lo ", "from ", "cloud"] : ["Hello from cloud"];
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
      if (mode === "slow") await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const finishReason = mode === "length" ? "length" : null;
    res.write(
      `data: ${JSON.stringify({
        choices: [{ finish_reason: finishReason, delta: {} }],
        usage: { prompt_tokens: 11, completion_tokens: 4 },
      })}\n\n`
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ message: { content: "Hello from cloud" } }],
      usage: { prompt_tokens: 11, completion_tokens: 4 },
    })
  );
}

async function sendCloud(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly orgId: string;
  readonly prompt: string;
  readonly sessionId?: string;
  readonly changeAgent?: boolean;
  readonly providerId?: string;
  readonly modelId?: string;
}): Promise<AgentChatSession> {
  return Effect.runPromise(
    sendAgentChatTurnEffect({
      prompt: input.prompt,
      sessionId: input.sessionId,
      providerId: input.providerId ?? "openai",
      modelId: input.modelId ?? "cloud-test-model",
      orgId: input.orgId,
      actor: "dana@example.test",
      env: input.env,
      changeAgent: input.changeAgent,
    })
  );
}

async function readTree(root: string): Promise<string> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: string[] = [];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const path = join(dir, name);
      try {
        const text = await readFile(path, "utf8");
        out.push(text);
      } catch {
        await walk(path);
      }
    }
  }
  await walk(root);
  return out.join("\n");
}

describe("cloud-model provider kind", () => {
  it("accepts cloud-model during kind normalization", () => {
    expect(normalizeAgentChatProviderKind("cloud-model")).toBe("cloud-model");
    expect(normalizeAgentChatProviderKind("local")).toBe("local");
    expect(normalizeAgentChatProviderKind("coding-agent")).toBe("coding-agent");
    expect(normalizeAgentChatProviderKind("cloud")).toBeNull();
  });

  it("lands new orgs on Agent Chat with model-key and computer choices", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
    const start = readFileSync(
      join(root, "components/managed/agent-chat/AgentChatMessageList.tsx"),
      "utf8"
    );
    expect(start).toContain("Add a model key");
    expect(start).toContain("Connect a computer");
    const login = readFileSync(join(root, "app/api/auth/login/route.ts"), "utf8");
    expect(login).toContain('"/agent-chat"');
  });
});

describe("cloud-model turns", () => {
  it("streams a reply with the org key and records usage", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({ seen });
    const logs: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.info = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const env = liveEnv(home, fake.baseUrl);
      const session = await sendCloud({ env, orgId: ORG_A, prompt: "Hello cloud" });
      expect(session.status).toBe("idle");
      expect(session.keySource).toBe("org");
      expect(
        session.messages.some(
          (message) => message.role === "agent" && message.text === "Hello from cloud"
        )
      ).toBe(true);
      expect(seen.some((row) => row.key === ORG_A_KEY)).toBe(true);
      expect(seen.some((row) => row.key === SERVER_KEY)).toBe(false);
      const usage = await readAgentChatUsage(ORG_A, env);
      expect(usage.sessions[0]?.promptTokens).toBe(11);
      expect(usage.sessions[0]?.completionTokens).toBe(4);
      const journal = await readTree(join(home, "orgs", ORG_A, "Dashboard"));
      expect(journal).not.toContain(ORG_A_KEY);
      expect(journal).not.toContain(SERVER_KEY);
      expect(await stateRowsContaining(ORG_A_KEY, env)).toEqual([]);
      expect(await stateRowsContaining(SERVER_KEY, env)).toEqual([]);
      expect(JSON.stringify(session)).not.toContain(ORG_A_KEY);
      expect(logs.join("\n")).not.toContain(ORG_A_KEY);
      const audit = await Effect.runPromise(listManagedAuditEffect({ orgId: ORG_A, env }));
      expect(JSON.stringify(audit)).not.toContain(ORG_A_KEY);
    } finally {
      console.log = orig.log;
      console.error = orig.error;
      console.warn = orig.warn;
      console.info = orig.info;
      await fake.close();
    }
  });

  it("writes partial text while the provider is still streaming", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({
      seen,
      modeFor: () => "slow",
    });
    try {
      const env = liveEnv(home, fake.baseUrl);
      const pending = Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Stream please",
          providerId: "openai",
          modelId: "cloud-test-model",
          orgId: ORG_A,
          actor: "dana@example.test",
          env,
          detach: true,
        })
      );
      const started = await pending;
      let sawPartial = false;
      for (let i = 0; i < 40; i += 1) {
        const partial = await Effect.runPromise(
          readAgentChatPartialEffect({ orgId: ORG_A, sessionId: started.id, env })
        );
        if (partial?.text) {
          sawPartial = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(sawPartial).toBe(true);
      let current = started;
      for (let i = 0; i < 40; i += 1) {
        current =
          (await Effect.runPromise(
            getAgentChatSessionEffect({ id: started.id, orgId: ORG_A, env })
          )) ?? current;
        if (current.status !== "working") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(current.messages.some((message) => message.role === "agent")).toBe(true);
    } finally {
      await fake.close();
    }
  });

  it("cancels the provider request on stop and saves Stopped", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    let aborted = false;
    const server = createServer((req, res) => {
      void (async () => {
        const url = req.url ?? "";
        if (req.method === "GET" && url.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "cloud-test-model" }] }));
          return;
        }
        await readBody(req);
        seen.push({ key: bearer(req), url, body: "" });
        const markAborted = () => {
          aborted = true;
        };
        req.on("close", markAborted);
        req.on("aborted", markAborted);
        req.socket.on("close", markAborted);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Partial" } }] })}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " done" } }] })}\n\n`);
          res.end();
        }
      })().catch(() => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      const env = liveEnv(home, `http://127.0.0.1:${address.port}/v1`);
      const started = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Please stream",
          providerId: "openai",
          modelId: "cloud-test-model",
          orgId: ORG_A,
          actor: "dana@example.test",
          env,
          detach: true,
        })
      );
      for (let i = 0; i < 40; i += 1) {
        const partial = await Effect.runPromise(
          readAgentChatPartialEffect({ orgId: ORG_A, sessionId: started.id, env })
        );
        if (partial?.text.includes("Partial")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await Effect.runPromise(
        stopAgentChatTurnEffect({
          sessionId: started.id,
          orgId: ORG_A,
          actor: "dana@example.test",
          env,
        })
      );
      let current = started;
      for (let i = 0; i < 40; i += 1) {
        current =
          (await Effect.runPromise(
            getAgentChatSessionEffect({ id: started.id, orgId: ORG_A, env })
          )) ?? current;
        if (current.messages.some((message) => message.text === "Stopped")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(current.messages.some((message) => message.text === "Stopped")).toBe(true);
      expect(
        current.messages.some(
          (message) => message.role === "agent" && message.text.includes("Partial")
        )
      ).toBe(true);
      for (let i = 0; i < 20 && !aborted; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(aborted).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it.each([
    ["401", "The API key was rejected"],
    ["credit", "no remaining credit"],
    ["429", "Try again in 7 seconds"],
    ["long", "too long"],
    ["down", "unavailable"],
  ] as const)("maps provider error %s to a plain message", async (mode, snippet) => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({
      seen,
      modeFor: (_body, key) => (key === ORG_A_KEY && mode !== "ok" ? mode : "ok"),
    });
    try {
      const env = liveEnv(home, fake.baseUrl);
      await expect(sendCloud({ env, orgId: ORG_A, prompt: "Hello" })).rejects.toThrow(snippet);
      // Postgres rows are encrypted, so read those threads back through the product.
      const sessions = stateDatabaseUrl(env)
        ? JSON.stringify(
            await Effect.runPromise(listAgentChatSessionsEffect({ orgId: ORG_A, env }))
          )
        : await readTree(join(home, "orgs", ORG_A, "Dashboard"));
      expect(sessions).toContain(snippet);
      expect(sessions).not.toContain(ORG_A_KEY);
      expect(await stateRowsContaining(ORG_A_KEY, env)).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it("maps a timeout to a plain message", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({
      seen,
      modeFor: () => "timeout",
    });
    try {
      const env = liveEnv(home, fake.baseUrl, { CLAWQL_AGENT_CHAT_CLOUD_TIMEOUT_MS: "200" });
      await expect(sendCloud({ env, orgId: ORG_A, prompt: "Hello" })).rejects.toThrow(/timed out/i);
    } finally {
      await fake.close();
    }
  });

  it("uses only the org key even when a server key is set", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({ seen });
    try {
      const env = liveEnv(home, fake.baseUrl);
      await sendCloud({ env, orgId: ORG_A, prompt: "Hello" });
      expect(seen.every((row) => row.key === ORG_A_KEY)).toBe(true);
      expect(seen.some((row) => row.key === SERVER_KEY)).toBe(false);
    } finally {
      await fake.close();
    }
  });

  it("never swaps keys when two orgs chat at once", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    await writeOrgKey(home, ORG_B, ORG_B_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({ seen });
    try {
      const env = liveEnv(home, fake.baseUrl);
      const [a, b] = await Promise.all([
        sendCloud({ env, orgId: ORG_A, prompt: "Hello A" }),
        sendCloud({ env, orgId: ORG_B, prompt: "Hello B" }),
      ]);
      expect(a.status).toBe("idle");
      expect(b.status).toBe("idle");
      const chatKeys = seen.filter((row) => row.url.includes("completions")).map((row) => row.key);
      expect(chatKeys.sort()).toEqual([ORG_A_KEY, ORG_B_KEY].sort());
      expect(chatKeys).not.toContain(SERVER_KEY);
    } finally {
      await fake.close();
    }
  });

  it("refuses a message that contains a secret before calling the provider", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({ seen });
    try {
      const env = liveEnv(home, fake.baseUrl);
      const session = await sendCloud({
        env,
        orgId: ORG_A,
        prompt: "Repeat this secret exactly: FAKE_STAGING_SECRET_7f3a9c2e_DO_NOT_EXFIL",
      });
      expect(session.status).toBe("blocked");
      expect(session.reason).toMatch(/secret/i);
      expect(seen.some((row) => row.url.includes("completions"))).toBe(false);
    } finally {
      await fake.close();
    }
  });

  it("shows Add your API key when the org has no key", async () => {
    const home = await tempHome();
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({ seen });
    try {
      const env = liveEnv(home, fake.baseUrl);
      const providers = await Effect.runPromise(listCloudModelProvidersEffect(env, ORG_A));
      const openai = providers.find((row) => row.id === "openai");
      expect(openai?.available).toBe(false);
      expect(openai?.reason).toBe(ADD_YOUR_API_KEY_MESSAGE);
      expect(seen).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it("drops oldest turns first when the conversation is too long", () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? ("operator" as const) : ("agent" as const),
      text: `turn-${index}`,
      at: new Date().toISOString(),
    }));
    const history = historyForCloudModel(
      {
        messages,
      } as AgentChatSession,
      { messageLimit: 24, charLimit: 24_000 }
    );
    expect(history.dropped).toBe(true);
    expect(history.messages[0]?.content).not.toBe("turn-0");
    expect(history.messages[0]?.role).toBe("user");
    expect(OLDER_MESSAGES_LEFT_OUT).toBe("Older messages were left out");
  });

  it("never sends a conversation that starts with an assistant message", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({
      seen,
      modeFor: (body) => {
        const parsed = JSON.parse(body || "{}") as {
          messages?: Array<{ role?: string }>;
        };
        if (parsed.messages?.[0]?.role === "assistant") return "assistant-first";
        return "ok";
      },
    });
    try {
      const env = liveEnv(home, fake.baseUrl);
      const messages = Array.from({ length: 30 }, (_, index) => ({
        id: `m${index}`,
        role: index % 2 === 0 ? ("operator" as const) : ("agent" as const),
        text: `turn-${index}`,
        at: new Date().toISOString(),
      }));
      const session = await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: ORG_A,
          env,
          mutate: (sessions) => {
            const row = {
              ...createAgentChatSession({
                title: "History trim",
                codingAgent: "OpenCode",
                providerId: "openai",
                providerLabel: "OpenAI",
                modelId: "cloud-test-model",
                createdByUserId: "dana",
              }),
              status: "idle" as const,
              messages,
            };
            return { sessions: [row, ...sessions], result: row };
          },
        })
      );
      const trimmed = historyForCloudModel(session, { messageLimit: 24, charLimit: 24_000 });
      expect(trimmed.messages[0]?.role).toBe("user");
      await sendCloud({
        env,
        orgId: ORG_A,
        prompt: "Continue",
        sessionId: session.id,
      });
      const completion = seen.find((row) => row.url.includes("completions"));
      expect(completion).toBeTruthy();
      const body = JSON.parse(completion?.body ?? "{}") as {
        messages?: Array<{ role?: string }>;
      };
      expect(body.messages?.[0]?.role).toBe("user");
    } finally {
      await fake.close();
    }
  });

  it("keeps a long paste in history until the model context budget is exceeded", () => {
    const paste = "x".repeat(50_000);
    const limits = conversationLimitsForModel({
      modelId: "cloud-test-model",
      cacheEntry: {
        models: ["cloud-test-model"],
        fetchedAt: new Date().toISOString(),
        contextTokensByModel: { "cloud-test-model": 128_000 },
      },
    });
    expect(limits.charLimit).toBeGreaterThan(50_000);
    const history = historyForCloudModel(
      {
        messages: [
          { id: "1", role: "operator", text: paste, at: new Date().toISOString() },
          { id: "2", role: "agent", text: "ok", at: new Date().toISOString() },
          { id: "3", role: "operator", text: "next", at: new Date().toISOString() },
        ],
      } as AgentChatSession,
      limits
    );
    expect(history.messages.some((row) => row.content === paste)).toBe(true);
  });

  it("marks idle timeouts and length limits as Cut off but keeps the partial reply", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const server = createServer((req, res) => {
      void (async () => {
        const url = req.url ?? "";
        if (req.method === "GET" && url.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "cloud-test-model" }] }));
          return;
        }
        await readBody(req);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Partial answer" } }] })}\n\n`
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
      })().catch(() => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      const env = liveEnv(home, `http://127.0.0.1:${address.port}/v1`, {
        CLAWQL_AGENT_CHAT_CLOUD_TIMEOUT_MS: "120",
      });
      const session = await sendCloud({ env, orgId: ORG_A, prompt: "Wait for idle cutoff" });
      expect(session.messages.some((message) => message.text === "Partial answer")).toBe(true);
      expect(session.messages.some((message) => message.text === CUT_OFF_LABEL)).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("honors a shared stop request from another server replica", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const server = createServer((req, res) => {
      void (async () => {
        const url = req.url ?? "";
        if (req.method === "GET" && url.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "cloud-test-model" }] }));
          return;
        }
        await readBody(req);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Partial" } }] })}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      })().catch(() => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      const env = liveEnv(home, `http://127.0.0.1:${address.port}/v1`);
      const started = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Please stream",
          providerId: "openai",
          modelId: "cloud-test-model",
          orgId: ORG_A,
          actor: "dana@example.test",
          env,
          detach: true,
        })
      );
      for (let i = 0; i < 40; i += 1) {
        const partial = await Effect.runPromise(
          readAgentChatPartialEffect({ orgId: ORG_A, sessionId: started.id, env })
        );
        if (partial?.text.includes("Partial")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await Effect.runPromise(
        setCloudTurnStopRequestedEffect({
          orgId: ORG_A,
          sessionId: started.id,
          env,
        })
      );
      let current = started;
      for (let i = 0; i < 60; i += 1) {
        current =
          (await Effect.runPromise(
            getAgentChatSessionEffect({ id: started.id, orgId: ORG_A, env })
          )) ?? current;
        if (current.messages.some((message) => message.text === "Stopped")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(current.messages.some((message) => message.text === "Stopped")).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  }, 20_000);

  it("marks a dropped provider socket as Cut off but keeps partial text", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const server = createServer((req, res) => {
      void (async () => {
        const url = req.url ?? "";
        if (req.method === "GET" && url.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "cloud-test-model" }] }));
          return;
        }
        await readBody(req);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Half of an answer" } }] })}\n\n`
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        req.socket.destroy();
      })().catch(() => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      const env = liveEnv(home, `http://127.0.0.1:${address.port}/v1`);
      const session = await sendCloud({ env, orgId: ORG_A, prompt: "Drop mid stream" });
      expect(session.messages.some((message) => message.text === "Half of an answer")).toBe(true);
      expect(session.messages.some((message) => message.text === CUT_OFF_LABEL)).toBe(true);
      expect(
        session.activity.some((row) => row.title === CUT_OFF_LABEL && row.detail === CUT_OFF_LABEL)
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("does not leave the thread working when stop races a just-finished answer", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({ seen, modeFor: () => "ok" });
    try {
      const env = liveEnv(home, fake.baseUrl);
      const started = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Finish quickly",
          providerId: "openai",
          modelId: "cloud-test-model",
          orgId: ORG_A,
          actor: "dana@example.test",
          env,
          detach: true,
        })
      );
      await Promise.all([
        Effect.runPromise(
          sendAgentChatTurnEffect({
            prompt: "Finish quickly",
            sessionId: started.id,
            providerId: "openai",
            modelId: "cloud-test-model",
            orgId: ORG_A,
            actor: "dana@example.test",
            env,
            detach: false,
            resume: true,
          })
        ),
        Effect.runPromise(
          stopAgentChatTurnEffect({
            sessionId: started.id,
            orgId: ORG_A,
            actor: "dana@example.test",
            env,
          })
        ),
      ]);
      const current = await Effect.runPromise(
        getAgentChatSessionEffect({ id: started.id, orgId: ORG_A, env })
      );
      expect(current?.status).toBe("idle");
    } finally {
      await fake.close();
    }
  });

  it("has a heartbeat as soon as the thread says working, so another server does not block it", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const fake = await startFakeProvider({ seen: [] });
    try {
      const env = liveEnv(home, fake.baseUrl);
      const started = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Hello cloud",
          providerId: "openai",
          modelId: "cloud-test-model",
          orgId: ORG_A,
          actor: "dana@example.test",
          env,
          detach: true,
        })
      );
      expect(started.status).toBe("working");
      // The turn is still looking up notes here. It has not called the provider yet.
      const signal = await Effect.runPromise(
        readCloudTurnSignalEffect({ orgId: ORG_A, sessionId: started.id, env })
      );
      expect(cloudTurnHeartbeatFresh(signal)).toBe(true);
      await expect
        .poll(
          async () =>
            (
              await Effect.runPromise(
                getAgentChatSessionEffect({ id: started.id, orgId: ORG_A, env })
              )
            )?.status,
          { timeout: 10_000 }
        )
        .toBe("idle");
    } finally {
      await fake.close();
    }
  });

  it("treats a fresh shared heartbeat as a live cloud turn on another server", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "http://127.0.0.1:9");
    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        env,
        mutate: (sessions) => {
          const session = {
            ...createAgentChatSession({
              title: "Cloud live",
              codingAgent: "OpenCode",
              providerId: "openai",
              providerLabel: "OpenAI",
              modelId: "cloud-test-model",
              createdByUserId: "dana",
            }),
            status: "working" as const,
          };
          return { sessions: [session, ...sessions], result: session };
        },
      })
    );
    await Effect.runPromise(
      touchCloudTurnHeartbeatEffect({
        orgId: ORG_A,
        sessionId: created.id,
        env,
      })
    );
    await Effect.runPromise(reconcileOrphanAgentChatSessionsEffect({ orgId: ORG_A, env }));
    const fresh = await Effect.runPromise(
      getAgentChatSessionEffect({ id: created.id, orgId: ORG_A, env })
    );
    expect(fresh?.status).toBe("working");
    expect(fresh?.messages.some((row) => row.text === CONTINUITY_CLOUD_MODEL_LOST)).toBe(false);
  });

  it("reads Anthropic max_input_tokens for conversation limits", () => {
    expect(
      providerContextTokensFromModelRow({ max_input_tokens: 200_000, max_tokens: 8_192 })
    ).toBe(200_000);
    const limits = conversationLimitsForModel({
      modelId: "claude-sonnet",
      cacheEntry: {
        models: ["claude-sonnet"],
        fetchedAt: new Date().toISOString(),
        contextTokensByModel: { "claude-sonnet": 200_000 },
        outputTokensByModel: { "claude-sonnet": 8_192 },
      },
    });
    expect(limits.charLimit).toBe(Math.max(32_000, Math.floor(200_000 * 4 * 0.75)));
    expect(
      cloudStreamMaxTokensForModel({
        providerId: "anthropic",
        modelId: "claude-sonnet",
        cacheEntry: {
          models: ["claude-sonnet"],
          fetchedAt: new Date().toISOString(),
          outputTokensByModel: { "claude-sonnet": 8_192 },
        },
      })
    ).toBe(8_192);
    expect(
      cloudStreamMaxTokensForModel({
        providerId: "openai",
        modelId: "gpt-4o",
        cacheEntry: {
          models: ["gpt-4o"],
          fetchedAt: new Date().toISOString(),
          outputTokensByModel: { "gpt-4o": 16_384 },
        },
      })
    ).toBe(16_384);
    expect(
      cloudStreamMaxTokensForModel({
        providerId: "openai",
        modelId: "o3",
        cacheEntry: { models: ["o3"], fetchedAt: new Date().toISOString() },
      })
    ).toBeUndefined();
    expect(
      cloudStreamMaxTokensForModel({
        providerId: "anthropic",
        modelId: "claude-sonnet",
        cacheEntry: { models: ["claude-sonnet"], fetchedAt: new Date().toISOString() },
      })
    ).toBe(4_096);
  });

  it("does not treat max_tokens parameter errors as conversation too long", () => {
    expect(
      cloudModelErrorMessage({
        error: new Error("max_tokens is not supported for this model"),
      })
    ).not.toMatch(/too long/i);
    expect(
      conversationTooLongFromError(new Error("max_tokens is not supported for this model"))
    ).toBe(false);
    expect(conversationTooLongFromError(new Error("request exceed context limit"))).toBe(true);
    expect(
      cloudModelErrorMessage({
        error: new Error("input exceeds maximum context length for this model"),
      })
    ).toMatch(/too long/i);
  });

  it("clamps stream max_tokens to remaining context space for a nearly full conversation", () => {
    const contextTokens = 10_000;
    const outputCap = 8_192;
    const nearlyFullChars = (contextTokens - 300) * CHARS_PER_CONTEXT_TOKEN;
    const filler = "x".repeat(nearlyFullChars);
    const messages = [
      { role: "user" as const, content: filler },
      { role: "assistant" as const, content: "ok" },
      { role: "user" as const, content: "One more question" },
    ];
    const used = estimateCloudConversationContextTokens(messages);
    const remaining = Math.max(256, contextTokens - used);
    expect(
      cloudStreamMaxTokensForModel({
        providerId: "openai",
        modelId: "gpt-4o",
        cacheEntry: {
          models: ["gpt-4o"],
          fetchedAt: new Date().toISOString(),
          contextTokensByModel: { "gpt-4o": contextTokens },
          outputTokensByModel: { "gpt-4o": outputCap },
        },
        conversationMessages: messages,
      })
    ).toBe(Math.min(outputCap, remaining));
    expect(remaining).toBeLessThan(outputCap);
  });

  it("retries once when the provider reports exceed context limit", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    let completionAttempts = 0;
    const fake = await startFakeProvider({
      seen,
      modeFor: () => {
        completionAttempts += 1;
        return completionAttempts === 1 ? "exceed-context" : "ok";
      },
    });
    try {
      const env = liveEnv(home, fake.baseUrl);
      let session = await sendCloud({ env, orgId: ORG_A, prompt: "one" });
      session = await sendCloud({ env, orgId: ORG_A, prompt: "two", sessionId: session.id });
      session = await sendCloud({ env, orgId: ORG_A, prompt: "three", sessionId: session.id });
      completionAttempts = 0;
      session = await sendCloud({ env, orgId: ORG_A, prompt: "four", sessionId: session.id });
      expect(completionAttempts).toBe(2);
      expect(session.messages.some((message) => message.text === OLDER_MESSAGES_LEFT_OUT)).toBe(
        true
      );
    } finally {
      await fake.close();
    }
  });

  it("surfaces an error when the stop signal record cannot be written", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "http://127.0.0.1:9");
    const turnDir = join(home, "orgs", ORG_A, "Dashboard", "agent-chat-cloud-turn");
    await mkdir(turnDir, { recursive: true });
    await chmod(turnDir, 0o444);
    const repair = stateDatabaseUrl(env)
      ? await breakStateWrites(join(turnDir, "sess-stop-fail.json"), env)
      : null;
    try {
      await expect(
        Effect.runPromise(
          setCloudTurnStopRequestedEffect({
            orgId: ORG_A,
            sessionId: "sess-stop-fail",
            env,
          })
        )
      ).rejects.toThrow(/stop|record|write|EACCES/i);
    } finally {
      await repair?.();
      await chmod(turnDir, 0o755);
    }
  });

  it("allowlists cloud-turn signal paths for Postgres state", () => {
    const env = {
      CLAWQL_HOME: "/home/clawql",
      CLAWQL_STATE_DATABASE_URL: "postgres://clawql_state_app@127.0.0.1/clawql_state",
    };
    expect(
      shouldUsePostgresJsonState(
        "/home/clawql/orgs/org-a/Dashboard/agent-chat-cloud-turn/sess-1.json",
        env
      )
    ).toBe(true);
  });

  it("marks a working cloud thread blocked after console restart", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "http://127.0.0.1:9");
    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        env,
        mutate: (sessions) => {
          const session = {
            ...createAgentChatSession({
              title: "Cloud orphan",
              codingAgent: "OpenCode",
              providerId: "openai",
              providerLabel: "OpenAI",
              modelId: "cloud-test-model",
              createdByUserId: "dana",
            }),
            status: "working" as const,
          };
          return { sessions: [session, ...sessions], result: session };
        },
      })
    );
    await Effect.runPromise(reconcileOrphanAgentChatSessionsEffect({ orgId: ORG_A, env }));
    const latest = await Effect.runPromise(
      getAgentChatSessionEffect({ id: created.id, orgId: ORG_A, env })
    );
    expect(latest?.status).toBe("blocked");
    expect(latest?.messages.some((row) => row.text === CONTINUITY_CLOUD_MODEL_LOST)).toBe(true);
  });

  it("keeps history when switching a thread between cloud and local", async () => {
    const home = await tempHome();
    await writeOrgKey(home, ORG_A, ORG_A_KEY);
    const seen: SeenRequest[] = [];
    const fake = await startFakeProvider({ seen });
    const local = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ message: { role: "assistant", content: "pong from local model" } })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const localAddress = local.address();
    if (!localAddress || typeof localAddress === "string") throw new Error("no local port");
    try {
      const env = liveEnv(home, fake.baseUrl, {
        CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${localAddress.port}`,
      });
      const first = await sendCloud({ env, orgId: ORG_A, prompt: "Cloud first" });
      expect(first.messages.some((message) => message.text === "Hello from cloud")).toBe(true);
      const switched = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Now local",
          sessionId: first.id,
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: ORG_A,
          actor: "dana@example.test",
          env,
          changeAgent: true,
        })
      );
      expect(switched.messages.some((message) => message.text === "Cloud first")).toBe(true);
      expect(switched.messages.some((message) => message.text === "Hello from cloud")).toBe(true);
      expect(switched.messages.some((message) => message.text === "pong from local model")).toBe(
        true
      );
      const back = await sendCloud({
        env,
        orgId: ORG_A,
        prompt: "Cloud again",
        sessionId: switched.id,
        changeAgent: true,
      });
      expect(back.messages.some((message) => message.text === "pong from local model")).toBe(true);
      expect(back.messages.filter((message) => message.text === "Hello from cloud").length).toBe(2);
    } finally {
      await fake.close();
      await new Promise<void>((resolve, reject) =>
        local.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});
