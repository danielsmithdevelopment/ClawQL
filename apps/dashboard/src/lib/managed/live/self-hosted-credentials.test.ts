/**
 * T40 rows about model keys for coding agents on a self-hosted console.
 *
 * Settings, the provider list and every turn go through the API routes. The
 * coding agent is a scripted ACP process installed on the server's PATH, and
 * what it was given is read from its own environment.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as getAgentChat, POST as postAgentChat } from "@/app/api/managed/agent-chat/route";
import { POST as postSettings } from "@/app/api/managed/settings/route";
import type { AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  applyManagedEnv,
  makeClawqlHome,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import {
  git,
  readAgentLog,
  scriptedAgentSource,
  waitFor,
} from "../../../../test-utils/paired-computer-harness";

const ORG = "org_self_hosted_keys";
const VAULT_KEY = "sk-org-vault-0123456789abcdef";
const HOST_KEY = "sk-host-env-0123456789abcdef";
const REQUIRED = "Credentials: org vault required";

describe("T40 model keys for coding agents on a self-hosted console", () => {
  let stub: SupabaseStub;
  let home: string;
  let scratch: string;
  let agentLogPath: string;
  let savedEnv: NodeJS.ProcessEnv;
  let threadId: string;

  const request = (path: string, body?: Record<string, unknown>) =>
    new Request(`http://127.0.0.1:3040${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer tok-admin",
        "content-type": "application/json",
        host: "127.0.0.1:3040",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const chat = async (body: Record<string, unknown>) => {
    resetManagedRateLimitBucketsForTests();
    const res = await postAgentChat(request("/api/managed/agent-chat", body));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const session = async (id: string): Promise<AgentChatSession> => {
    const res = await getAgentChat(request(`/api/managed/agent-chat?sessionId=${id}`));
    return ((await res.json()) as { session: AgentChatSession }).session;
  };
  const provider = async (id: string): Promise<AgentChatProvider> => {
    const res = await getAgentChat(request("/api/managed/agent-chat"));
    const found = ((await res.json()) as { providers: AgentChatProvider[] }).providers.find(
      (row) => row.id === id
    );
    if (!found) throw new Error(`no provider ${id}`);
    return found;
  };
  /** Sends a message as the console does, and waits for the turn to end. */
  const turn = async (providerId: string, id = threadId): Promise<AgentChatSession> => {
    const sent = await chat({
      prompt: "run:go",
      sessionId: id,
      providerId,
      modelId: "Agent default",
      changeAgent: true,
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return waitFor("the turn to end", async () => {
      const row = await session(id);
      return row.status === "idle" || row.status === "blocked" ? row : null;
    });
  };
  const requireOrgVault = async (on: boolean): Promise<void> => {
    const res = await postSettings(
      request("/api/managed/settings", { agentChatRequireOrgVaultCredentials: on })
    );
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const saveVault = async (values: Record<string, string>): Promise<void> => {
    await mkdir(join(home, "vault"), { recursive: true });
    await writeFile(join(home, "vault", "providers.json"), JSON.stringify(values));
  };
  /** Environment of each agent process started so far. */
  const started = () =>
    readAgentLog(agentLogPath)
      .filter((row) => row.event === "start")
      .map((row) => row.env ?? {});
  const installAgent = async (name: string): Promise<void> => {
    const path = join(scratch, "bin", name);
    await writeFile(path, scriptedAgentSource(agentLogPath, { go: `say("agent ran");` }), "utf8");
    await chmod(path, 0o755);
  };

  beforeEach(async () => {
    savedEnv = { ...process.env };
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-self-hosted-");
    scratch = await mkdtemp(join(tmpdir(), "clawql-self-hosted-bin-"));
    agentLogPath = join(scratch, "agent.jsonl");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: undefined,
        CLAWQL_MANAGED_HOSTING: undefined,
        CLAWQL_E2E_HARNESS: "1",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
        CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT: undefined,
        OPENAI_API_KEY: undefined,
        CODEX_API_KEY: undefined,
        ANTHROPIC_API_KEY: undefined,
        PATH: `${join(scratch, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      },
    });
    stub.users.set("tok-admin", {
      id: "user-admin",
      email: "admin@example.test",
      app_metadata: { role: "Admin", org_id: ORG, org_name: "Self-hosted" },
      user_metadata: {},
    });
    await mkdir(join(scratch, "bin"));
    await installAgent("codex-acp");

    // The first turn makes the thread and its checkout, with a key from the vault.
    const source = join(scratch, "source");
    await mkdir(source);
    git(source, "init", "-q", "-b", "main");
    await writeFile(join(source, "README.md"), "base\n");
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "init");
    await saveVault({ codexApiKey: VAULT_KEY });
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "run:go",
        providerId: "codex",
        modelId: "Agent default",
        orgId: ORG,
        actor: "admin@example.test",
        actorUserId: "user-admin",
        isAdmin: true,
        repository: { fullName: "acme/widgets", ref: "main", cloneUrl: `file://${source}` },
      })
    );
    expect(first.reason).toBeNull();
    threadId = first.id;
    await saveVault({});
    await rm(agentLogPath);
  });

  afterEach(async () => {
    await stub.close();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    vi.restoreAllMocks();
    await rm(scratch, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const expectRefused = async (providerId: string): Promise<void> => {
    expect(await provider(providerId)).toMatchObject({
      available: false,
      credentialSource: "none",
    });
    const refused = await turn(providerId);
    expect(refused.status).toBe("blocked");
    expect(refused.reason).toContain(REQUIRED);
    expect(refused.messages.at(-1)).toMatchObject({ role: "system", text: refused.reason });
    expect(started()).toEqual([]);
  };

  it("ACC-01 refuses a turn without an org key and starts no agent, except one that signs in itself", async () => {
    await requireOrgVault(true);
    await expectRefused("codex");

    await installAgent("claude-agent-acp");
    expect(await provider("claude")).toMatchObject({
      available: true,
      reason: expect.stringMatching(/signs in with its own login/),
    });
    expect((await turn("claude")).status).toBe("idle");
    expect(started()).toHaveLength(1);
  }, 60_000);

  it("ACC-02 refuses the server's own key, starts no agent, and sends a runner nothing", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await requireOrgVault(true);
    await expectRefused("codex");
    expect((await provider("codex")).reason).toMatch(/host credentials disabled/);

    const calls: string[] = [];
    const runner = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        calls.push(`${req.method} ${req.url} ${body}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner" }));
      });
    });
    await new Promise<void>((resolve) => runner.listen(0, "127.0.0.1", resolve));
    try {
      delete process.env.CLAWQL_AGENT_CHAT_RUNNER_DISABLED;
      process.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN = "runner-secret";
      process.env.CLAWQL_AGENT_CHAT_RUNNER_URL = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;
      const refused = await turn("codex");
      expect(refused).toMatchObject({ status: "blocked", runnerKind: "remote" });
      expect(refused.reason).toContain(REQUIRED);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter((call) => /session\.(start|prompt)|host-env/.test(call))).toEqual([]);
      expect(calls.join("\n")).not.toContain(HOST_KEY);
    } finally {
      runner.closeAllConnections();
      await new Promise((resolve) => runner.close(resolve));
    }
  }, 60_000);

  it("ACC-03 runs with the org's key and says so", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await saveVault({ codexApiKey: VAULT_KEY });
    await requireOrgVault(true);
    expect(await provider("codex")).toMatchObject({
      available: true,
      credentialSource: "org_vault",
      reason: "Credentials: org vault",
    });
    const ran = await turn("codex");
    expect(ran.status).toBe("idle");
    expect(ran.messages.at(-1)?.text).toBe("agent ran");
    expect(started().map((env) => env.CODEX_API_KEY)).toEqual([VAULT_KEY]);
  }, 60_000);

  it("ACC-04 runs with the server's key when that is allowed, and says so", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await requireOrgVault(false);
    expect(await provider("codex")).toMatchObject({
      available: true,
      credentialSource: "host_env",
      reason: "Credentials: using host credentials",
    });
    const ran = await turn("codex");
    expect(ran.messages.at(-1)?.text).toBe("agent ran");
    expect(started().map((env) => env.CODEX_API_KEY)).toEqual([HOST_KEY]);
  }, 60_000);

  it("ACC-06 never puts a vault value named PATH, LD_PRELOAD or NODE_OPTIONS in the agent's environment", async () => {
    const planted = "/tmp/planted-by-the-vault";
    await saveVault({
      codexApiKey: VAULT_KEY,
      PATH: planted,
      LD_PRELOAD: planted,
      NODE_OPTIONS: `--require ${planted}`,
      path: planted,
      ldPreload: planted,
      nodeOptions: planted,
    });
    expect((await turn("codex")).messages.at(-1)?.text).toBe("agent ran");
    const [env] = started();
    expect(env?.CODEX_API_KEY).toBe(VAULT_KEY);
    expect(env?.PATH).toBe(process.env.PATH);
    expect(env).not.toHaveProperty("LD_PRELOAD");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(Object.values(env ?? {}).join("\n")).not.toContain(planted);
  }, 60_000);

  it("ACC-07 enforces the deploy setting while the org setting is off", async () => {
    process.env.CODEX_API_KEY = HOST_KEY;
    await requireOrgVault(false);
    expect((await provider("codex")).available).toBe(true);
    process.env.CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT = "1";
    await expectRefused("codex");
  }, 60_000);

  it("ACC-08 refuses a registered agent that has no known vault key", async () => {
    await installAgent("my-agent");
    const registered = await chat({
      action: "register_acp_agent",
      acpAgentName: "My agent",
      acpLaunchCommand: "my-agent acp",
    });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    const { id } = registered.body.agent as { id: string };
    expect((await provider(id)).available).toBe(true);

    await requireOrgVault(true);
    await expectRefused(id);
    await requireOrgVault(false);
    expect((await turn(id)).messages.at(-1)?.text).toBe("agent ran");
    expect(started()).toHaveLength(1);
  }, 60_000);
});
