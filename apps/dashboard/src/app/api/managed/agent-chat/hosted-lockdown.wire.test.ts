/**
 * T01 — hosted servers never run customer code.
 * Setup copied from agent-chat.wire.test.ts.
 */
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";

import {
  HOSTED_EXECUTION_BLOCKED_CODE,
  HOSTED_EXECUTION_BLOCKED_MESSAGE,
} from "@/lib/managed/live/hosted-execution-guard";
import { addAgentChatRegisteredRepositoryEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import {
  createAgentChatAutomationEffect,
  fireAgentChatAutomationEffect,
} from "@/lib/managed/live/agent-chat-automations";
import { receiveAgentChatGithubWebhookEffect } from "@/lib/managed/live/agent-chat-pr-webhook";
import { runRecordedCommand } from "@/lib/managed/live/agent-chat-command-result";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import { createHmac } from "node:crypto";

import { HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS } from "./hosted-execution-blocked-actions";

const ORG = "org_hosted_lockdown";
const WEBHOOK_SECRET = "hosted-lockdown-webhook-secret";

const childProcessCalls = vi.hoisted(() => [] as string[]);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const track = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: never[]) => {
      childProcessCalls.push(name);
      return fn(...args);
    }) as T;
  return {
    ...actual,
    spawn: track("spawn", actual.spawn),
    exec: track("exec", actual.exec),
    execFile: track("execFile", actual.execFile),
    spawnSync: track("spawnSync", actual.spawnSync),
    execSync: track("execSync", actual.execSync),
    execFileSync: track("execFileSync", actual.execFileSync),
  };
});

describe("Agent Chat hosted execution lockdown", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_PENDING_STORE",
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "CLAWQL_WORM_REMOTE",
    "CLAWQL_WORM_RECONCILE_MS",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_AGENT_CHAT_LOCAL_BASE_URL",
    "CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET",
    "CLAWQL_AGENT_CHAT_AUTOMATION_TICKER",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "CLAWQL_GITHUB_TOKEN",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-hosted-lockdown-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
        CLAWQL_AGENT_CHAT_AUTOMATION_TICKER: "0",
      },
    });
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-hosted-lockdown",
      email: "ops@example.com",
    });
    childProcessCalls.length = 0;
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function register(token: string): void {
    stub.users.set(token, {
      id: "user-hosted-lockdown",
      email: "ops@example.com",
      app_metadata: { role: "Admin", org_id: ORG, org_name: "Hosted" },
      user_metadata: {},
    });
  }

  function agentChatRequest(
    token: string | null,
    init: RequestInit & { readonly path?: string } = {}
  ): Request {
    const headers = new Headers(init.headers);
    if (token) headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    const { path, ...rest } = init;
    return new Request(`http://127.0.0.1:3040${path ?? "/api/managed/agent-chat"}`, {
      ...rest,
      headers,
    });
  }

  function expectNoChildProcess(): void {
    expect(childProcessCalls).toEqual([]);
  }

  async function expectBlocked(res: Response): Promise<void> {
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: string; code?: string };
    expect(body.code).toBe(HOSTED_EXECUTION_BLOCKED_CODE);
    expect(body.error).toBe(HOSTED_EXECUTION_BLOCKED_MESSAGE);
  }

  it("returns 401 for a signed-out caller before the hosted 409", async () => {
    const { GET } = await import("./route");
    const res = await GET(
      agentChatRequest(null, {
        method: "GET",
        path: "/api/managed/agent-chat?workspaceFiles=1&sessionId=acs_missing",
      })
    );
    expect(res.status).toBe(401);
  });

  it("returns 409 for every blocked action in hosted mode and never starts a process", async () => {
    const token = "tok-hosted-block";
    register(token);
    const { GET, POST } = await import("./route");

    for (const query of HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS.getQueries) {
      const res = await GET(
        agentChatRequest(token, {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=acs_hosted&${query}=1`,
        })
      );
      await expectBlocked(res);
    }
    for (const scope of HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS.getDiffScopes) {
      const res = await GET(
        agentChatRequest(token, {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=acs_hosted&diffScope=${scope}`,
        })
      );
      await expectBlocked(res);
    }
    for (const action of HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS.postActions) {
      const res = await POST(
        agentChatRequest(token, {
          method: "POST",
          body: JSON.stringify({ action, sessionId: "acs_hosted" }),
        })
      );
      await expectBlocked(res);
    }
    expectNoChildProcess();
  });

  it("does not return 409 for the same actions when hosted mode is off", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "0";
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    const token = "tok-self-hosted";
    register(token);
    const { GET, POST } = await import("./route");

    for (const query of HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS.getQueries) {
      const res = await GET(
        agentChatRequest(token, {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=acs_hosted&${query}=1`,
        })
      );
      expect(res.status).not.toBe(409);
    }
    for (const scope of HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS.getDiffScopes) {
      const res = await GET(
        agentChatRequest(token, {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=acs_hosted&diffScope=${scope}`,
        })
      );
      expect(res.status).not.toBe(409);
    }
    for (const action of HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS.postActions) {
      const res = await POST(
        agentChatRequest(token, {
          method: "POST",
          body: JSON.stringify({ action, sessionId: "acs_hosted" }),
        })
      );
      expect(res.status).not.toBe(409);
    }
  });

  it("does not create a pwned file from a hosted workspace command", async () => {
    const token = "tok-hosted-pwn";
    register(token);
    const pwned = join(await mkdtemp(join(tmpdir(), "clawql-pwn-")), "pwned");
    const { POST } = await import("./route");
    const res = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "run_workspace_command",
          sessionId: "acs_hosted",
          command: `touch ${pwned}`,
        }),
      })
    );
    await expectBlocked(res);
    await expect(access(pwned)).rejects.toThrow();
    expectNoChildProcess();
  });

  it("refuses hosted coding-agent turns before a workspace folder exists", async () => {
    const token = "tok-hosted-turn";
    register(token);
    const hatchDir = join(home, "orgs", ORG, "Dashboard");
    await mkdir(hatchDir, { recursive: true });
    await writeFile(
      join(hatchDir, "acp-agents.json"),
      `${JSON.stringify({
        version: 1,
        agents: [
          {
            id: "acp_abcdef123456",
            name: "Custom",
            command: "custom-acp",
            argv: ["custom-acp"],
            addedBy: "ops@example.com",
            addedAt: "2026-12-23T00:00:00.000Z",
          },
        ],
      })}\n`
    );
    const { POST } = await import("./route");
    for (const providerId of ["claude", "codex", "acp_abcdef123456"]) {
      const res = await POST(
        agentChatRequest(token, {
          method: "POST",
          body: JSON.stringify({
            prompt: "list files",
            providerId,
            modelId: "Agent default",
            repository: { fullName: "acme/widgets", ref: "main" },
          }),
        })
      );
      await expectBlocked(res);
    }
    await expect(
      access(join(home, "orgs", ORG, "Dashboard", "agent-workspaces"))
    ).rejects.toThrow();
    expectNoChildProcess();
  });

  it("refuses a hosted automation and GitHub webhook that would start a coding agent", async () => {
    const env = { ...process.env };
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId: ORG,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "ops@example.com",
        env,
      })
    );
    const automation = await Effect.runPromise(
      createAgentChatAutomationEffect({
        orgId: ORG,
        actor: "ops@example.com",
        kind: "schedule",
        repositoryId: registered.id,
        providerId: "claude",
        modelId: "Agent default",
        prompt: "Run the coding agent",
        intervalMs: 60_000,
        env,
      })
    );
    const trigger = await Effect.runPromise(
      fireAgentChatAutomationEffect({
        orgId: ORG,
        automation,
        source: "schedule",
        env,
      })
    );
    expect(trigger.status).toBe("failed");
    expect(trigger.reason).toBe(HOSTED_EXECUTION_BLOCKED_MESSAGE);

    await mkdir(join(home, "orgs", ORG, "Dashboard"), { recursive: true });
    const session = {
      ...createAgentChatSession({
        title: "Webhook wake",
        codingAgent: "Claude Code",
        providerId: "claude",
        providerLabel: "Claude Code",
        modelId: "Agent default",
      }),
      status: "idle" as const,
      queued: [{ id: "q_wake", text: "continue", at: "2026-12-23T00:00:00.000Z" }],
      pullRequest: {
        url: "https://github.com/example/repo/pull/42",
        number: 42,
        title: "Webhook wake",
        branch: "agent-chat/webhook",
        base: "main",
        body: "body",
        comments: [],
        reviewers: [],
        checks: null,
      },
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: true,
        }),
      })
    );
    const rawBody = Buffer.from(
      JSON.stringify({
        action: "completed",
        check_run: {
          id: 99,
          name: "ci",
          status: "completed",
          conclusion: "failure",
          head_sha: "cafebabe",
          pull_requests: [{ number: 42 }],
        },
        repository: {
          name: "repo",
          full_name: "example/repo",
          owner: { login: "example" },
        },
      })
    );
    const signature = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex")}`;
    await expect(
      Effect.runPromise(
        receiveAgentChatGithubWebhookEffect({
          rawBody,
          headers: { signature256: signature, event: "check_run" },
          env,
        })
      )
    ).rejects.toThrow(HOSTED_EXECUTION_BLOCKED_MESSAGE);
    await expect(
      access(join(home, "orgs", ORG, "Dashboard", "agent-workspaces"))
    ).rejects.toThrow();
    expectNoChildProcess();
  });

  it("returns the hosted repository list without starting gh", async () => {
    const token = "tok-hosted-repos";
    register(token);
    process.env.GH_TOKEN = "ghp_server_token_must_not_be_used";
    process.env.GITHUB_TOKEN = "ghp_server_token_must_not_be_used";
    process.env.CLAWQL_GITHUB_TOKEN = "ghp_server_token_must_not_be_used";
    const { GET } = await import("./route");
    const res = await GET(
      agentChatRequest(token, {
        method: "GET",
        path: "/api/managed/agent-chat?listRepos=1",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      repositories?: Array<{ source?: string; fullName?: string }>;
    };
    expect(body.repositories?.some((row) => row.source === "github")).toBe(false);
    expectNoChildProcess();
  });

  it("records a real command when hosted mode is off", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "0";
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    const result = await runRecordedCommand({
      cwd: home,
      command: "printf hosted-lockdown-control",
      sessionId: "acs_control",
      orgId: ORG,
      env: { ...process.env, CLAWQL_MANAGED_MULTI_TENANT: "0" },
    });
    expect(result.passed).toBe(true);
    expect(result.output).toContain("hosted-lockdown-control");
    expect(childProcessCalls).toContain("spawn");
  });

  it("does not start a runner process after three hosted GETs", async () => {
    const token = "tok-hosted-get";
    register(token);
    const { GET } = await import("./route");
    for (let i = 0; i < 3; i += 1) {
      const res = await GET(agentChatRequest(token, { method: "GET" }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { hostExecution?: boolean };
      expect(body.hostExecution).toBe(false);
    }
    expectNoChildProcess();
  });

  it("still completes a hosted local-model turn", async () => {
    const token = "tok-hosted-local";
    register(token);
    const model = createServer((req, res) => {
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
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("no model port");
    process.env.CLAWQL_AGENT_CHAT_LOCAL_BASE_URL = `http://127.0.0.1:${address.port}`;
    try {
      const { POST } = await import("./route");
      const res = await POST(
        agentChatRequest(token, {
          method: "POST",
          body: JSON.stringify({
            prompt: "ping",
            providerId: "local",
            modelId: "qwen2.5:0.5b",
          }),
        })
      );
      expect(res.status).toBe(200);
      const started = (await res.json()) as { session?: { id?: string } };
      const sessionId = started.session?.id;
      expect(sessionId).toBeTruthy();
      const { GET } = await import("./route");
      let reply = "";
      for (let i = 0; i < 40; i += 1) {
        const loaded = await GET(
          agentChatRequest(token, {
            method: "GET",
            path: `/api/managed/agent-chat?sessionId=${sessionId}`,
          })
        );
        const body = (await loaded.json()) as {
          session?: { messages?: { text: string }[]; status?: string };
        };
        reply =
          body.session?.messages?.find((message) => message.text === "pong from local model")
            ?.text ?? "";
        if (reply || body.session?.status === "blocked") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(reply).toBe("pong from local model");
    } finally {
      await new Promise<void>((resolve, reject) =>
        model.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
