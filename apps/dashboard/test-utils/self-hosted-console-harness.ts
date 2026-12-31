/**
 * A self-hosted console for tests: the real API routes with a scripted coding
 * agent on the server's PATH and a git repository to clone. Hosted mode is off,
 * so the console runs the agent itself.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { Effect } from "effect";

import { GET as getAgentChat, POST as postAgentChat } from "@/app/api/managed/agent-chat/route";
import type { AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import { applyManagedEnv, makeClawqlHome, startSupabaseStub } from "@/test-utils/d6b-wire-harness";
import {
  git,
  readAgentLog,
  scriptedAgentSource,
  waitFor,
  type AgentLogRow,
  type ScriptedTurns,
} from "./paired-computer-harness";

export type SelfHostedConsole = {
  readonly orgId: string;
  readonly home: string;
  /** The repository that threads clone. */
  readonly source: string;
  readonly request: (path: string, body?: Record<string, unknown>, token?: string) => Request;
  readonly chat: (
    body: Record<string, unknown>,
    token?: string
  ) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;
  readonly session: (id: string) => Promise<AgentChatSession>;
  readonly provider: (id: string) => Promise<AgentChatProvider>;
  /** Starts a thread on the repository and waits for its first turn. */
  readonly openThread: (input?: { readonly repositoryId?: string }) => Promise<AgentChatSession>;
  /** Sends a message as the page does, and waits for the turn to end. */
  readonly turn: (sessionId: string, providerId: string) => Promise<AgentChatSession>;
  readonly installAgent: (name: string) => Promise<void>;
  readonly agentLog: () => AgentLogRow[];
  readonly clearAgentLog: () => Promise<void>;
  readonly close: () => Promise<void>;
};

export const ADMIN_TOKEN = "tok-admin";
export const MEMBER_TOKEN = "tok-member";

export async function startSelfHostedConsole(input: {
  readonly orgId: string;
  readonly env?: Record<string, string | undefined>;
  readonly files?: Readonly<Record<string, string>>;
  readonly turns?: ScriptedTurns;
}): Promise<SelfHostedConsole> {
  const savedEnv = { ...process.env };
  const stub = await startSupabaseStub();
  const home = await makeClawqlHome("clawql-self-hosted-");
  const scratch = await mkdtemp(join(tmpdir(), "clawql-self-hosted-bin-"));
  const bin = join(scratch, "bin");
  const source = join(scratch, "source");
  const agentLogPath = join(scratch, "agent.jsonl");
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
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      ...input.env,
    },
  });
  for (const [token, role] of [
    [ADMIN_TOKEN, "Admin"],
    [MEMBER_TOKEN, "Member"],
  ] as const) {
    stub.users.set(token, {
      id: `user-${role.toLowerCase()}`,
      email: `${role.toLowerCase()}@example.test`,
      app_metadata: { role, org_id: input.orgId, org_name: "Self-hosted" },
      user_metadata: {},
    });
  }
  await mkdir(bin);
  await mkdir(source);
  git(source, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(input.files ?? { "README.md": "base\n" })) {
    await mkdir(join(source, path, ".."), { recursive: true });
    await writeFile(join(source, path), content);
  }
  git(source, "add", "-A", "-f");
  git(source, "commit", "-q", "-m", "init");

  const request: SelfHostedConsole["request"] = (path, body, token = ADMIN_TOKEN) =>
    new Request(`http://127.0.0.1:3040${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        host: "127.0.0.1:3040",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const chat: SelfHostedConsole["chat"] = async (body, token) => {
    resetManagedRateLimitBucketsForTests();
    const res = await postAgentChat(request("/api/managed/agent-chat", body, token));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const session: SelfHostedConsole["session"] = async (id) => {
    const res = await getAgentChat(request(`/api/managed/agent-chat?sessionId=${id}`));
    return ((await res.json()) as { session: AgentChatSession }).session;
  };
  const installAgent: SelfHostedConsole["installAgent"] = async (name) => {
    const turns = input.turns ?? { go: `say("agent ran");` };
    await writeFile(join(bin, name), scriptedAgentSource(agentLogPath, turns), "utf8");
    await chmod(join(bin, name), 0o755);
  };
  await installAgent("codex-acp");

  return {
    orgId: input.orgId,
    home,
    source,
    request,
    chat,
    session,
    provider: async (id) => {
      const res = await getAgentChat(request("/api/managed/agent-chat"));
      const found = ((await res.json()) as { providers: AgentChatProvider[] }).providers.find(
        (row) => row.id === id
      );
      if (!found) throw new Error(`no provider ${id}`);
      return found;
    },
    openThread: async (options) => {
      const opened = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "run:go",
          providerId: "codex",
          modelId: "Agent default",
          orgId: input.orgId,
          actor: "admin@example.test",
          actorUserId: "user-admin",
          isAdmin: true,
          repositoryId: options?.repositoryId,
          repository: { fullName: "acme/widgets", ref: "main", cloneUrl: `file://${source}` },
        })
      );
      if (opened.reason) throw new Error(opened.reason);
      return opened;
    },
    turn: async (sessionId, providerId) => {
      const sent = await chat({
        prompt: "run:go",
        sessionId,
        providerId,
        modelId: "Agent default",
        changeAgent: true,
      });
      if (sent.status !== 200) throw new Error(`send: ${sent.status} ${JSON.stringify(sent.body)}`);
      return waitFor("the turn to end", async () => {
        const row = await session(sessionId);
        return row.status === "idle" || row.status === "blocked" ? row : null;
      });
    },
    installAgent,
    agentLog: () => readAgentLog(agentLogPath),
    clearAgentLog: () => rm(agentLogPath, { force: true }),
    close: async () => {
      await stub.close();
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      await rm(scratch, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    },
  };
}
