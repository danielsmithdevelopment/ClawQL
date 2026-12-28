/**
 * A customer's paired computer, end to end, for wire tests.
 *
 * Real parts: the Agent Chat API route, the runner API routes, the published
 * runner client, git worktrees, and a child process that speaks ACP over stdio.
 * Stand-ins: Supabase sign-in and the coding agent itself. The agent is a small
 * script installed as `opencode` on the computer's PATH, so the runner finds and
 * starts it the way it would start the real one.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { runCloudClient, writeRunnerCredentials, writeRunnerProjects } from "clawql-agents";
import { Effect } from "effect";

import { GET as getAgentChat, POST as postAgentChat } from "@/app/api/managed/agent-chat/route";
import { POST as postAgentEnv } from "@/app/api/managed/agent-chat/env/route";
import { GET as streamAgentChat } from "@/app/api/managed/agent-chat/stream/route";
import { GET as pollCommands } from "@/app/api/runner/v1/commands/route";
import { POST as postEvents } from "@/app/api/runner/v1/events/route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import {
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  loadManagedAuditChainRecordsEffect,
  type ManagedAuditChainRecord,
} from "@/lib/managed/live/audit-chain";
import { resetRunnerChannelTimersForTests } from "@/lib/managed/live/runner-channel";
import { resetAgentChatPartialsForTests } from "@/lib/managed/live/runner-channel-partials";
import { consumePairingCodeEffect, issuePairingCodeEffect } from "@/lib/managed/live/runners";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const GIT_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Customer",
  GIT_AUTHOR_EMAIL: "customer@example.test",
  GIT_COMMITTER_NAME: "Customer",
  GIT_COMMITTER_EMAIL: "customer@example.test",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  });
}

/** Every file under `root` with its bytes, so "unchanged" means byte for byte. */
export function readTree(root: string, skip: readonly string[] = [".git"]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (skip.includes(name)) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.set(relative(root, path), readFileSync(path).toString("base64"));
    }
  };
  walk(root);
  return out;
}

/**
 * Body of one scripted turn, run inside the agent process with the worktree as
 * the working directory. In scope: `fs`, `path`, `say(text)`,
 * `tool(title, content)`, `ask(title, rawInput)` (resolves to the option the
 * runner returned) and `mcpServers`.
 */
export type ScriptedTurns = Readonly<Record<string, string>>;

export type AgentLogRow = {
  readonly pid: number;
  readonly event: "start" | "session" | "prompt" | "answer";
  readonly env?: Record<string, string>;
  readonly mcpServers?: readonly {
    readonly name: string;
    readonly url?: string;
    readonly headers?: readonly { readonly name: string; readonly value: string }[];
  }[];
  readonly cwd?: string;
  readonly text?: string;
  readonly option?: string | null;
};

/** ACP agent whose turns are picked by `run:<name>` in the message. */
export function scriptedAgentSource(logPath: string, turns: ScriptedTurns): string {
  const cases = Object.entries(turns)
    .map(([name, body]) => `${JSON.stringify(name)}: async () => {\n${body}\n}`)
    .join(",\n");
  return `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const log = (row) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ pid: process.pid, ...row }) + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const update = (value) => send({ method: "session/update", params: { update: value } });
const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const tool = (title, content) => update({ sessionUpdate: "tool_call_update", title, content });
let nextId = 9000;
const waiting = new Map();
const ask = (title, rawInput) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  send({ id, method: "session/request_permission", params: { prompt: title, toolCall: { title, rawInput } } });
});
let mcpServers = [];
const turns = {
${cases}
};
log({ event: "start", env: process.env, cwd: process.cwd() });
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) void handle(JSON.parse(line));
  }
});
async function handle(msg) {
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === "session/new") {
    mcpServers = msg.params.mcpServers || [];
    log({ event: "session", mcpServers, cwd: msg.params.cwd });
    send({ id: msg.id, result: { sessionId: "acp_" + process.pid } });
  } else if (msg.method === "session/prompt") {
    const text = msg.params.prompt.map((part) => part.text || "").join("\\n");
    log({ event: "prompt", text });
    const names = [...text.matchAll(/run:([a-zA-Z0-9_]+)/g)].map((m) => m[1]);
    const turn = turns[names[names.length - 1]];
    if (turn) await turn();
    else say("ok");
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined && waiting.has(msg.id)) {
    const outcome = msg.result && msg.result.outcome;
    const option = (outcome && outcome.optionId) || null;
    log({ event: "answer", option });
    waiting.get(msg.id)(option);
    waiting.delete(msg.id);
  }
}
`;
}

export function readAgentLog(path: string): AgentLogRow[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AgentLogRow);
}

export async function waitFor<T>(
  what: string,
  check: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs = 15_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const ENV_KEYS = [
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
  "CLAWQL_MANAGED_HOSTING",
  "CLAWQL_CONSOLE_ORIGIN",
  "CLAWQL_RUNNER_COMMAND_WAIT_MS",
  "CLAWQL_PUBLIC_GATEWAY_URL",
  "CLAWQL_MCP_OAUTH_SIGNING_SECRET",
] as const;

export type ComputerHandle = {
  readonly runnerId: string;
  /** The runner's own folder on the customer's computer. */
  readonly home: string;
  /** The customer's checkout. The runner must never work in it. */
  readonly project: string;
  readonly agentLogPath: string;
  readonly runnerEnv: NodeJS.ProcessEnv;
  readonly worktree: (sessionId: string) => string;
  readonly agentLog: () => AgentLogRow[];
  readonly connect: () => void;
  readonly disconnect: () => Promise<void>;
  /** Posts one event with this computer's token, as a changed runner could. */
  readonly postEvent: (input: {
    readonly sessionId: string;
    readonly seq: number;
    readonly event: Record<string, unknown>;
  }) => Promise<Response>;
};

export type DeliveredCommand = {
  readonly commandId: string;
  readonly sessionId: string;
  /** The event type, or the control kind for a `control.invoke`. */
  readonly kind: string;
  readonly event: Record<string, unknown>;
};

export type PairedConsole = {
  readonly orgId: string;
  readonly home: string;
  readonly ownerToken: string;
  /** Address of the runner and agent API routes. */
  readonly url: string;
  readonly post: (
    body: Record<string, unknown>,
    token?: string
  ) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;
  readonly get: (
    query: Record<string, string>,
    token?: string
  ) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;
  readonly session: (sessionId: string) => Promise<AgentChatSession>;
  /** Opens the live updates of a thread, as one browser does. */
  readonly watch: (sessionId: string) => Promise<{
    /** Every update received so far. */
    readonly updates: readonly Record<string, unknown>[];
    readonly close: () => void;
  }>;
  /** Sends a message as the owner and returns the thread. */
  readonly send: (input: {
    readonly prompt: string;
    readonly sessionId?: string;
    /** Which computer runs a new thread. Defaults to the last one paired. */
    readonly computer?: ComputerHandle;
    /** `null` starts a thread with no project. */
    readonly projectId?: string | null;
  }) => Promise<AgentChatSession>;
  /** Sends a message and waits for the turn to finish. */
  readonly turn: (input: {
    readonly prompt: string;
    readonly sessionId?: string;
    /** Which computer runs a new thread. Defaults to the last one paired. */
    readonly computer?: ComputerHandle;
    /** `null` starts a thread with no project. */
    readonly projectId?: string | null;
  }) => Promise<AgentChatSession>;
  readonly settled: (sessionId: string) => Promise<AgentChatSession>;
  /** The saved thread, including one that was deleted and that the API no longer returns. */
  readonly saved: (sessionId: string) => Promise<AgentChatSession>;
  readonly audit: (action?: string) => Promise<readonly ManagedAuditChainRecord[]>;
  readonly breakAudit: () => Promise<void>;
  readonly restoreAudit: () => Promise<void>;
  /** Runs before commands of this kind reach the computer, while it still waits for them. */
  readonly beforeDelivery: (kind: string, run: () => Promise<void>) => void;
  /** Every command handed to a computer, in order. */
  readonly delivered: () => readonly DeliveredCommand[];
  readonly pairComputer: (input: ComputerOptions) => Promise<ComputerHandle>;
  readonly close: () => Promise<void>;
};

export type ComputerOptions = {
  readonly turns: ScriptedTurns;
  readonly label?: string;
  readonly files?: Readonly<Record<string, string | Buffer>>;
  readonly env?: Readonly<Record<string, string>>;
};

export const PROJECT_ID = "proj_app";
export const PUBLIC_GATEWAY_URL = "https://gateway.example.test";
export const TURN_TOKEN_SECRET = "paired-computer-turn-token-secret-32b!!";

/** A customer's computer with a project, an installed agent and a paired runner. */
export async function setUpComputer(input: {
  readonly scratch: string;
  readonly cloudUrl: string;
  readonly options: ComputerOptions;
  readonly pair: (label: string) => Promise<{ readonly runnerId: string; readonly token: string }>;
}): Promise<ComputerHandle> {
  const { scratch, cloudUrl, options } = input;
  const root = await mkdtemp(join(scratch, "computer-"));
  const computerHome = join(root, "runner-home");
  const project = join(root, "project");
  const bin = join(root, "bin");
  const agentLogPath = join(root, "agent-log.jsonl");
  await mkdir(computerHome, { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(bin, { recursive: true });
  const agent = join(bin, "opencode");
  await writeFile(agent, scriptedAgentSource(agentLogPath, options.turns), "utf8");
  await chmod(agent, 0o755);

  git(project, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(options.files ?? { "README.md": "base\n" })) {
    await mkdir(join(project, path, ".."), { recursive: true });
    await writeFile(join(project, path), content);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "init");

  const runnerEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    HOME: process.env.HOME,
    ...options.env,
    CLAWQL_HOME: computerHome,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  };
  writeRunnerProjects([{ id: PROJECT_ID, folder: project }], runnerEnv);
  const label = options.label ?? "Ana's MacBook";
  const paired = await input.pair(label);
  const credentials = {
    runnerId: paired.runnerId,
    token: paired.token,
    url: cloudUrl,
    label,
  };
  writeRunnerCredentials(credentials, runnerEnv);

  let running: { abort: AbortController; done: Promise<void> } | null = null;
  return {
    runnerId: paired.runnerId,
    home: computerHome,
    project,
    agentLogPath,
    runnerEnv,
    worktree: (sessionId) => join(computerHome, "worktrees", sessionId),
    agentLog: () => readAgentLog(agentLogPath),
    connect: () => {
      if (running) return;
      const abort = new AbortController();
      running = {
        abort,
        done: runCloudClient({
          credentials,
          env: runnerEnv,
          runnerVersion: "8.0.0",
          allowLoopbackHttp: true,
          signal: abort.signal,
          log: () => undefined,
        }).catch(() => undefined),
      };
    },
    disconnect: async () => {
      const current = running;
      running = null;
      current?.abort.abort();
      await current?.done;
    },
    postEvent: (row) =>
      fetch(`${cloudUrl}/api/runner/v1/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          envelopes: [
            {
              protocolVersion: 1,
              direction: "runner_to_console",
              at: new Date().toISOString(),
              ...row,
            },
          ],
        }),
      }),
  };
}

export async function startPairedConsole(input: {
  readonly orgId: string;
  readonly env?: Record<string, string | undefined>;
  /** Console role of the person who owns the computer. */
  readonly ownerRole?: "Member" | "Admin";
}): Promise<PairedConsole> {
  const previous: Record<string, string | undefined> = {};
  const touched = [...new Set([...ENV_KEYS, ...Object.keys(input.env ?? {})])];
  for (const key of touched) previous[key] = process.env[key];

  const stub: SupabaseStub = await startSupabaseStub();
  const home = await makeClawqlHome("clawql-paired-console-");
  const scratch = await mkdtemp(join(tmpdir(), "clawql-paired-computer-"));
  applyManagedEnv({
    home,
    stub,
    extra: {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      CLAWQL_E2E_HARNESS: "1",
      CLAWQL_RUNNER_COMMAND_WAIT_MS: "40",
      CLAWQL_PUBLIC_GATEWAY_URL: PUBLIC_GATEWAY_URL,
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: TURN_TOKEN_SECRET,
      ...input.env,
    },
  });
  await provisionInternalWireOrg(input.orgId);
  const ownerToken = "tok-owner";
  await ensureInternalWireMember({
    orgId: input.orgId,
    userId: "user-owner",
    email: "owner@example.test",
    orgRole: input.ownerRole === "Admin" ? "manager" : "member",
  });
  stub.users.set(ownerToken, {
    id: "user-owner",
    email: "owner@example.test",
    app_metadata: { role: input.ownerRole ?? "Member", org_id: input.orgId, org_name: "Paired" },
    user_metadata: {},
  });
  resetRunnerChannelTimersForTests();
  resetAgentChatPartialsForTests();
  resetManagedRateLimitBucketsForTests();

  const deliveryHooks = new Map<string, () => Promise<void>>();
  const deliveredCommands: DeliveredCommand[] = [];
  const noteDelivery = async (response: Response): Promise<void> => {
    if (response.status !== 200) return;
    const body = (await response.clone().json()) as {
      commands?: {
        commandId: string;
        envelope: { sessionId: string; event: Record<string, unknown> };
      }[];
    };
    for (const row of body.commands ?? []) {
      const event = row.envelope.event;
      const control = event.command as { kind?: string } | undefined;
      const kind = control?.kind ?? String(event.type);
      if (deliveredCommands.some((seen) => seen.commandId === row.commandId)) continue;
      await deliveryHooks.get(kind)?.();
      deliveredCommands.push({
        commandId: row.commandId,
        sessionId: row.envelope.sessionId,
        kind,
        event,
      });
    }
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const request = new Request(url, {
      method: req.method,
      headers,
      body: req.method === "GET" ? undefined : Buffer.concat(chunks),
    });
    let response: Response;
    if (url.pathname === "/api/runner/v1/hello") response = await postHello(request);
    else if (url.pathname === "/api/runner/v1/commands") {
      response = await pollCommands(request);
      await noteDelivery(response);
    } else if (url.pathname === "/api/runner/v1/events") response = await postEvents(request);
    else if (url.pathname === "/api/managed/agent-chat/env") response = await postAgentEnv(request);
    else response = new Response("missing", { status: 404 });
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const cloudUrl = `http://127.0.0.1:${address.port}`;

  const computers: ComputerHandle[] = [];
  const consoleHeaders = (token: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    host: "127.0.0.1:3040",
  });
  const readBody = async (response: Response) => ({
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  });
  const post: PairedConsole["post"] = async (body, token = ownerToken) => {
    resetManagedRateLimitBucketsForTests();
    return readBody(
      await postAgentChat(
        new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
          method: "POST",
          headers: consoleHeaders(token),
          body: JSON.stringify(body),
        })
      )
    );
  };
  const get: PairedConsole["get"] = async (query, token = ownerToken) =>
    readBody(
      await getAgentChat(
        new Request(
          `http://127.0.0.1:3040/api/managed/agent-chat?${new URLSearchParams(query).toString()}`,
          { headers: consoleHeaders(token) }
        )
      )
    );
  const session: PairedConsole["session"] = async (sessionId) => {
    const read = await get({ sessionId });
    if (read.status !== 200) {
      throw new Error(`thread ${sessionId}: ${read.status} ${JSON.stringify(read.body)}`);
    }
    return read.body.session as AgentChatSession;
  };
  const watch: PairedConsole["watch"] = async (sessionId) => {
    const abort = new AbortController();
    const response = await streamAgentChat(
      new Request(`http://127.0.0.1:3040/api/managed/agent-chat/stream?sessionId=${sessionId}`, {
        headers: consoleHeaders(ownerToken),
        signal: abort.signal,
      })
    );
    if (response.status !== 200 || !response.body) throw new Error(`stream ${response.status}`);
    const updates: Record<string, unknown>[] = [];
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    void (async () => {
      let text = "";
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        text += next.value;
        const events = text.split("\n\n");
        text = events.pop() ?? "";
        for (const event of events) {
          if (event.startsWith("data: ")) {
            updates.push(JSON.parse(event.slice(6)) as Record<string, unknown>);
          }
        }
      }
    })().catch(() => undefined);
    return { updates, close: () => abort.abort() };
  };
  const send: PairedConsole["send"] = async (message) => {
    const sent = await post({
      prompt: message.prompt,
      providerId: "opencode",
      modelId: "Agent default",
      ...(message.sessionId
        ? { sessionId: message.sessionId }
        : {
            runnerId: (message.computer ?? computers.at(-1))?.runnerId,
            ...(message.projectId === null ? {} : { projectId: message.projectId ?? PROJECT_ID }),
          }),
    });
    if (sent.status !== 200) throw new Error(`send: ${sent.status} ${JSON.stringify(sent.body)}`);
    return sent.body.session as AgentChatSession;
  };
  const settled: PairedConsole["settled"] = (sessionId) =>
    waitFor(`the turn in ${sessionId} to finish`, async () => {
      const current = await session(sessionId);
      return current.status === "idle" || current.status === "blocked" ? current : null;
    });

  const chainPath = join(home, "orgs", input.orgId, "Dashboard", "audit-chain.jsonl");

  return {
    orgId: input.orgId,
    home,
    ownerToken,
    url: cloudUrl,
    post,
    get,
    session,
    watch,
    send,
    turn: async (message) => settled((await send(message)).id),
    settled,
    saved: async (sessionId) => {
      const row = await Effect.runPromise(
        getAgentChatSessionEffect({ id: sessionId, orgId: input.orgId, includeDeleted: true })
      );
      if (!row) throw new Error(`no saved thread ${sessionId}`);
      return row;
    },
    audit: async (action) => {
      const rows = await Effect.runPromise(
        loadManagedAuditChainRecordsEffect({ orgId: input.orgId })
      );
      return action ? rows.filter((row) => row.action === action) : rows;
    },
    breakAudit: async () => {
      await mkdir(join(chainPath, ".."), { recursive: true });
      if (existsSync(chainPath)) await rename(chainPath, `${chainPath}.kept`);
      await mkdir(chainPath);
    },
    restoreAudit: async () => {
      await rm(chainPath, { recursive: true, force: true });
      if (existsSync(`${chainPath}.kept`)) await rename(`${chainPath}.kept`, chainPath);
    },
    beforeDelivery: (kind, run) => {
      deliveryHooks.set(kind, run);
    },
    delivered: () => deliveredCommands,
    pairComputer: async (options) => {
      const handle = await setUpComputer({
        scratch,
        cloudUrl,
        options,
        pair: async (label) => {
          const issued = await Effect.runPromise(
            issuePairingCodeEffect({ orgId: input.orgId, ownerUserId: "user-owner" })
          );
          return Effect.runPromise(
            consumePairingCodeEffect({
              code: issued.code,
              label,
              platform: "darwin",
              runnerVersion: "8.0.0",
            })
          );
        },
      });
      computers.push(handle);
      handle.connect();
      await waitFor("the computer to appear online", async () => {
        const listed = await get({});
        const providers = (listed.body.providers ?? []) as { id: string; available: boolean }[];
        return providers.some((row) => row.id === "opencode" && row.available);
      });
      return handle;
    },
    close: async () => {
      for (const computer of computers) await computer.disconnect();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await stub.close();
      resetRunnerChannelTimersForTests();
      for (const key of touched) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await rm(scratch, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    },
  };
}
