/**
 * T40 harness: the real console routes over HTTP, and `ontologiql runner` as a
 * real separate process with its own home folder.
 *
 * The runner reaches the console only through a TCP link that a test can cut,
 * so a network failure looks the same to the runner as it does to a customer.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { Effect } from "effect";

import {
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { waitForHostedTerminalSaves } from "@/lib/managed/live/agent-chat-terminal-store";
import { testRequestSignal } from "@/lib/managed/test-request-signal";
import { resetRunnerChannelTimersForTests } from "@/lib/managed/live/runner-channel";
import { resetAgentChatPartialsForTests } from "@/lib/managed/live/runner-channel-partials";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

/** The CLI customers install. `npm run build` at the repo root writes it. */
export const RUNNER_CLI = join(process.cwd(), "../../dist/onboarding/cli.js");

export type ConsolePerson = {
  readonly name: string;
  readonly orgId: string;
  readonly userId: string;
  readonly email: string;
  readonly token: string;
  readonly role: "Member" | "Admin";
};

export type ConsoleReply = {
  readonly status: number;
  readonly body: any;
  readonly text: string;
};

export type ConsoleRequestLog = {
  readonly at: number;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: string;
  status: number;
};

export type TestConsole = {
  readonly url: string;
  readonly home: string;
  readonly stub: SupabaseStub;
  readonly requests: ConsoleRequestLog[];
  person(input: {
    readonly orgId: string;
    readonly name: string;
    readonly role?: "Member" | "Admin";
  }): Promise<ConsolePerson>;
  call(
    person: ConsolePerson | null,
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>
  ): Promise<ConsoleReply>;
  chat(person: ConsolePerson, body: Record<string, unknown>): Promise<ConsoleReply>;
  thread(orgId: string, id: string): Promise<AgentChatSession>;
  /** A closed thread stays in the journal. */
  deletedThread(orgId: string, id: string): Promise<AgentChatSession>;
  waitForThread(
    orgId: string,
    id: string,
    check: (session: AgentChatSession) => boolean,
    ms?: number
  ): Promise<AgentChatSession>;
  close(): Promise<void>;
};

type RouteModule = Partial<Record<string, (req: Request) => Promise<Response>>>;

const ROUTES: Record<string, () => Promise<unknown>> = {
  "/api/managed/agent-chat": () => import("@/app/api/managed/agent-chat/route"),
  "/api/managed/agent-chat/stream": () => import("@/app/api/managed/agent-chat/stream/route"),
  "/api/managed/agent-chat/automations": () =>
    import("@/app/api/managed/agent-chat/automations/route"),
  "/api/managed/runners": () => import("@/app/api/managed/runners/route"),
  "/api/webhooks/github/agent-chat": () => import("@/app/api/webhooks/github/agent-chat/route"),
  "/api/runner/v1/pair": () => import("@/app/api/runner/v1/pair/route"),
  "/api/runner/v1/hello": () => import("@/app/api/runner/v1/hello/route"),
  "/api/runner/v1/commands": () => import("@/app/api/runner/v1/commands/route"),
  "/api/runner/v1/events": () => import("@/app/api/runner/v1/events/route"),
  "/api/runner/v1/preview-frame": () => import("@/app/api/runner/v1/preview-frame/route"),
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(
  what: string,
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  ms = 15_000
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(40);
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function pipeResponse(response: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  res.on("close", () => void reader.cancel().catch(() => undefined));
  for (;;) {
    const next = await reader.read().catch(() => ({ done: true as const, value: undefined }));
    if (next.done) break;
    res.write(next.value);
  }
  res.end();
}

/** Start the console on a loopback port. `hosted: false` is the self-hosted build. */
export async function startTestConsole(input: {
  readonly orgIds: readonly string[];
  readonly hosted?: boolean;
  readonly env?: Record<string, string | undefined>;
}): Promise<TestConsole> {
  const savedEnv = { ...process.env };
  const hosted = input.hosted !== false;
  const stub = await startSupabaseStub();
  const home = await makeClawqlHome("clawql-t40-console-");
  applyManagedEnv({
    home,
    stub,
    extra: {
      CLAWQL_MANAGED_MULTI_TENANT: hosted ? "1" : "0",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      CLAWQL_CONNECTION_SECRETS_KEY: "c".repeat(64),
      CLAWQL_AGENT_CHAT_AUTOMATION_TICKER: "0",
      CLAWQL_CONSOLE_RATE_LIMIT_AGENT_CHAT_PER_MIN: "5000",
      CLAWQL_CONSOLE_RATE_LIMIT_RUNNERS_PER_MIN: "5000",
      CLAWQL_CONSOLE_RATE_LIMIT_RUNNER_PAIR_PER_MIN: "500",
      CLAWQL_CONSOLE_RATE_LIMIT_RUNNER_HELLO_PER_MIN: "500",
      CLAWQL_AGENT_CHAT_RUNNER_URL: undefined,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      CLAWQL_GITHUB_TOKEN: undefined,
      ...input.env,
    },
  });
  await provisionInternalWireOrg(...input.orgIds);
  resetRunnerChannelTimersForTests();
  resetAgentChatPartialsForTests();
  resetManagedRateLimitBucketsForTests();

  const requests: ConsoleRequestLog[] = [];
  const running = new Set<Promise<unknown>>();
  const server: Server = createServer((req, res) => {
    const task = (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1:3040");
      const raw = await readBody(req);
      const log: ConsoleRequestLog = {
        at: Date.now(),
        method: req.method ?? "GET",
        path: url.pathname,
        query: url.search,
        body: raw.toString("utf8"),
        status: 0,
      };
      requests.push(log);
      const load = ROUTES[url.pathname];
      const handler = load ? ((await load()) as RouteModule)[req.method ?? "GET"] : undefined;
      if (!handler) {
        log.status = 404;
        res.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      const abort = new AbortController();
      res.on("close", () => abort.abort());
      const response = await testRequestSignal.run(abort.signal, () =>
        handler(
          new Request(url, {
            method: req.method,
            headers,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(raw),
            signal: abort.signal,
          })
        )
      );
      log.status = response.status;
      await pipeResponse(response, res);
    })().catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(error instanceof Error ? error.message : "route failed");
    });
    running.add(task);
    void task.finally(() => running.delete(task));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The test console has no port.");
  const url = `http://127.0.0.1:${address.port}`;

  const call: TestConsole["call"] = async (person, method, path, body) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(person ? { authorization: `Bearer ${person.token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: response.status, body: parsed, text };
  };

  const thread: TestConsole["thread"] = async (orgId, id) => {
    const session = await Effect.runPromise(getAgentChatSessionEffect({ id, orgId }));
    if (!session) throw new Error(`Thread ${id} is not in the journal.`);
    return session;
  };

  return {
    url,
    home,
    stub,
    requests,
    call,
    chat: (person, body) => call(person, "POST", "/api/managed/agent-chat", body),
    async person({ orgId, name, role = "Member" }) {
      const person: ConsolePerson = {
        name,
        orgId,
        userId: `user_${orgId}_${name}`,
        email: `${name}@${orgId.replaceAll("_", "-")}.test`,
        token: `tok-${orgId}-${name}`,
        role,
      };
      await ensureInternalWireMember({
        orgId,
        userId: person.userId,
        email: person.email,
        orgRole: role === "Admin" ? "billing_admin" : "member",
      });
      stub.users.set(person.token, {
        id: person.userId,
        email: person.email,
        app_metadata: { role, org_id: orgId, org_name: orgId },
        user_metadata: {},
      });
      return person;
    },
    thread,
    async deletedThread(orgId, id) {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id, orgId, includeDeleted: true })
      );
      if (!session?.deletedAt) throw new Error(`Thread ${id} is not deleted.`);
      return session;
    },
    async waitForThread(orgId, id, check, ms = 20_000) {
      let last: AgentChatSession | null = null;
      try {
        return await waitFor(
          `thread ${id}`,
          async () => {
            last = await thread(orgId, id);
            return check(last) ? last : null;
          },
          ms
        );
      } catch (error) {
        const seen = last as AgentChatSession | null;
        throw new Error(
          `${error instanceof Error ? error.message : "wait failed"}: ${JSON.stringify({
            status: seen?.status,
            reason: seen?.reason,
            messages: seen?.messages.map((row) => `${row.role}: ${row.text}`),
            activity: seen?.activity?.map((row) => `${row.title}: ${row.detail}`),
          })}`,
          { cause: error }
        );
      }
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // A request can still be saving after its connection is closed. Wait
      // before CLAWQL_HOME goes back, or that save lands on disk.
      await Promise.allSettled([...running]);
      await waitForHostedTerminalSaves();
      await stub.close();
      resetRunnerChannelTimersForTests();
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) delete process.env[key];
      }
      Object.assign(process.env, savedEnv);
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * A coding agent that speaks ACP and follows the steps written in the prompt.
 * It records what it was started with, so a test can read what really ran.
 */
const FAKE_AGENT = `#!${process.execPath}
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { basename, dirname, join } = require("node:path");
const log = (row) => appendFileSync(join(dirname(__filename), "agent-log.jsonl"), JSON.stringify({ at: Date.now(), pid: process.pid, agent: basename(process.argv[1]), ...row }) + "\\n");
const send = (row) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...row }) + "\\n");
const say = (text) => send({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text } } } });
log({ type: "started", argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort() });
process.on("exit", () => log({ type: "exited" }));
process.on("SIGTERM", () => process.exit(143));
let promptId = null;
let nextAsk = 1000;
let cancelled = false;
const asks = new Map();
async function follow(steps) {
  for (const step of steps) {
    if (cancelled) return;
    if (step.say) say(step.say);
    if (step.wait) await new Promise((resolve) => setTimeout(resolve, step.wait));
    if (step.write) { mkdirSync(dirname(join(process.cwd(), step.write)), { recursive: true }); writeFileSync(join(process.cwd(), step.write), step.content ?? ""); }
    if (step.run) {
      const ran = spawnSync("bash", ["-c", step.run], { cwd: process.cwd(), encoding: "utf8" });
      log({ type: "ran", command: step.run, status: ran.status, stdout: ran.stdout, stderr: ran.stderr });
    }
    if (step.ask) {
      const id = nextAsk++;
      const answer = new Promise((resolve) => asks.set(id, resolve));
      send({ id, method: "session/request_permission", params: { prompt: step.ask, toolCall: { title: step.ask, rawInput: { path: step.path, content: step.content } } } });
      const option = await answer;
      log({ type: "answer", ask: step.ask, option });
      if (option === "allow-once") writeFileSync(join(process.cwd(), step.path), step.content ?? "");
      say("[" + step.ask + ": " + option + "]");
    }
    if (step.hang) await new Promise(() => {});
  }
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
    else if (msg.method === "session/new") { log({ type: "session", cwd: msg.params && msg.params.cwd }); send({ id: msg.id, result: { sessionId: "sess_" + process.pid } }); }
    else if (msg.method === "session/prompt") {
      promptId = msg.id;
      const text = msg.params.prompt.map((part) => part.text || "").join("\\n");
      log({ type: "prompt", text });
      const current = text.slice(text.lastIndexOf("Current message:") + 1);
      const at = current.lastIndexOf("STEPS:");
      const saved = join(dirname(__filename), "answer.json");
      const steps = at >= 0 ? JSON.parse(current.slice(at + 6).split("\\n")[0]) : existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : [{ say: "done" }];
      follow(steps).then(() => { if (!cancelled) { log({ type: "finished" }); send({ id: promptId, result: { stopReason: "end_turn" } }); } });
    } else if (msg.method === "session/cancel") {
      cancelled = true;
      log({ type: "cancelled" });
      send({ id: promptId, result: { stopReason: "cancelled" } });
    } else if (asks.has(msg.id)) {
      const outcome = (msg.result && msg.result.outcome) || {};
      asks.get(msg.id)(outcome.optionId || outcome.outcome || "none");
      asks.delete(msg.id);
    } else if (msg.id !== undefined && msg.method) send({ id: msg.id, result: {} });
  }
});
`;

export type AgentStep =
  | { readonly say: string }
  | { readonly wait: number }
  | { readonly write: string; readonly content: string }
  | { readonly run: string }
  | { readonly ask: string; readonly path: string; readonly content: string }
  | { readonly hang: true };

/** A prompt the test agent follows step by step. */
export function agentPrompt(text: string, steps: readonly AgentStep[]): string {
  return `${text}\nSTEPS:${JSON.stringify(steps)}`;
}

export type AgentLogRow = {
  readonly at: number;
  readonly pid: number;
  readonly agent: string;
  readonly type: string;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly env?: readonly string[];
  readonly text?: string;
  readonly command?: string;
  readonly status?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly ask?: string;
  readonly option?: string;
};

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // A zombie still answers signal 0.
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return true;
  }
}

/** Process ids below `root`, read from /proc. */
export function descendantPids(root: number): number[] {
  const parents = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      parents.set(parent, [...(parents.get(parent) ?? []), Number(name)]);
    } catch {
      // The process ended while /proc was being read.
    }
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    for (const child of parents.get(queue.shift()!) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

export type TestComputer = {
  readonly root: string;
  readonly userHome: string;
  readonly runnerHome: string;
  readonly binDir: string;
  readonly cloudUrl: string;
  /** Everything the runner has printed, from every command. */
  output(): string;
  env(): NodeJS.ProcessEnv;
  installAgent(...binaries: string[]): void;
  agentLog(): AgentLogRow[];
  /** What the agent does with a prompt that has no steps, such as a follow-up. */
  answerWith(steps: readonly AgentStep[] | null): void;
  /** Take programs away, as on a computer that never had them. */
  uninstall(...programs: string[]): void;
  /** Run a command the way the customer would, without blocking the console. */
  shell(command: string): Promise<string>;
  cli(...args: string[]): Promise<{ readonly status: number; readonly output: string }>;
  pair(code: string, label: string): Promise<{ readonly status: number; readonly output: string }>;
  addProject(name: string): Promise<{ readonly id: string; readonly folder: string }>;
  up(): Promise<number>;
  readonly pid: number | null;
  exitCode(): number | null;
  /** Stop the runner the way a crash or a power cut would. */
  kill(signal?: NodeJS.Signals): Promise<void>;
  cutNetwork(): void;
  restoreNetwork(): void;
  close(): Promise<void>;
};

/** Only these variables, so nothing from this machine leaks into a test program. */
export function onlyEnv(values: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

function gitEnv(userHome: string): NodeJS.ProcessEnv {
  return onlyEnv({ PATH: process.env.PATH, HOME: userHome, GIT_CONFIG_NOSYSTEM: "1" });
}

export function git(folder: string, userHome: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: folder, env: gitEnv(userHome), encoding: "utf8" });
}

async function startLink(
  consoleUrl: string
): Promise<{ readonly url: string; setUp(up: boolean): void; close(): Promise<void> }> {
  const target = new URL(consoleUrl);
  const sockets = new Set<Socket>();
  let up = true;
  const server = createTcpServer((client) => {
    if (!up) {
      client.destroy();
      return;
    }
    const upstream = connect(Number(target.port), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The test link has no port.");
  const drop = () => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: `http://127.0.0.1:${address.port}`,
    setUp(next) {
      up = next;
      if (!next) drop();
    },
    async close() {
      drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A customer's computer: its own home folder, PATH, projects, and runner process. */
export async function createTestComputer(
  consoleUrl: string,
  extraEnv: Record<string, string> = {}
): Promise<TestComputer> {
  if (!existsSync(RUNNER_CLI)) {
    throw new Error(`${RUNNER_CLI} is missing. Run \`npm run build\` at the repository root.`);
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clawql-t40-computer-")));
  const userHome = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(userHome);
  mkdirSync(binDir);
  const link = await startLink(consoleUrl);
  let printed = "";
  let child: ChildProcess | null = null;

  const systemDirs = [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"];
  let programDirs = systemDirs;
  const env = (): NodeJS.ProcessEnv =>
    onlyEnv({
      PATH: [binDir, ...programDirs].join(delimiter),
      HOME: userHome,
      LANG: "C.UTF-8",
      USER: "customer",
      ...extraEnv,
    });
  // Never synchronous: the console answers from this same process.
  const cli: TestComputer["cli"] = (...args) =>
    new Promise((resolve, reject) => {
      const command = spawn(process.execPath, [RUNNER_CLI, "runner", ...args], {
        env: env(),
        cwd: userHome,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      const collect = (chunk: Buffer) => {
        output += chunk.toString("utf8");
      };
      command.stdout.on("data", collect);
      command.stderr.on("data", collect);
      command.once("error", reject);
      command.once("close", (status) => {
        printed += output;
        resolve({ status: status ?? 1, output });
      });
    });
  const kill: TestComputer["kill"] = async (signal = "SIGKILL") => {
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const ended = new Promise<void>((resolve) => running.once("exit", () => resolve()));
    running.kill(signal);
    await ended;
  };

  return {
    root,
    userHome,
    runnerHome: join(userHome, ".ClawQL"),
    binDir,
    cloudUrl: link.url,
    output: () => printed,
    env,
    installAgent(...binaries) {
      for (const name of binaries) {
        writeFileSync(join(binDir, name), FAKE_AGENT);
        chmodSync(join(binDir, name), 0o755);
      }
    },
    agentLog() {
      const path = join(binDir, "agent-log.jsonl");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as AgentLogRow);
    },
    uninstall(...programs) {
      const left = join(root, "programs");
      mkdirSync(left);
      for (const dir of systemDirs) {
        for (const name of readdirSync(dir)) {
          // Skip names already linked, and system links that point nowhere.
          if (programs.includes(name) || existsSync(join(left, name))) continue;
          if (!existsSync(join(dir, name))) continue;
          symlinkSync(join(dir, name), join(left, name));
        }
      }
      programDirs = [left];
    },
    answerWith(steps) {
      const path = join(binDir, "answer.json");
      if (steps) writeFileSync(path, JSON.stringify(steps));
      else rmSync(path, { force: true });
    },
    shell: (command) =>
      new Promise((resolve, reject) => {
        const ran = spawn("bash", ["-c", command], { env: env(), cwd: userHome });
        let output = "";
        ran.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
        ran.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
        ran.once("error", reject);
        ran.once("close", (code) =>
          code === 0 ? resolve(output) : reject(new Error(`${command}: ${output}`))
        );
      }),
    cli,
    pair: (code, label) => cli("pair", "--code", code, "--url", link.url, "--label", label),
    async addProject(name) {
      const folder = join(userHome, "code", name);
      mkdirSync(folder, { recursive: true });
      git(folder, userHome, "init", "-q", "-b", "main");
      git(folder, userHome, "config", "user.email", "customer@example.test");
      git(folder, userHome, "config", "user.name", "Customer");
      writeFileSync(join(folder, "README.md"), `${name}\n`);
      git(folder, userHome, "add", "README.md");
      git(folder, userHome, "commit", "-q", "-m", "first");
      const added = await cli("projects", "add", folder);
      const id = /^(proj_[0-9a-f]+)/m.exec(added.output)?.[1];
      if (added.status !== 0 || !id) throw new Error(`Could not add ${name}: ${added.output}`);
      return { id, folder };
    },
    async up() {
      const started = spawn(process.execPath, [RUNNER_CLI, "runner", "up", "--no-sandbox"], {
        env: env(),
        cwd: userHome,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = started;
      started.stdout.on("data", (chunk: Buffer) => (printed += chunk.toString("utf8")));
      started.stderr.on("data", (chunk: Buffer) => (printed += chunk.toString("utf8")));
      if (!started.pid) throw new Error("The runner did not start.");
      return started.pid;
    },
    get pid() {
      return child?.pid ?? null;
    },
    exitCode: () => child?.exitCode ?? null,
    kill,
    cutNetwork: () => link.setUp(false),
    restoreNetwork: () => link.setUp(true),
    async close() {
      const left = child?.pid ? descendantPids(child.pid) : [];
      await kill("SIGTERM");
      for (const pid of left) {
        if (!pidAlive(pid)) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          // The process can exit between the check and the signal.
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      await link.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => undefined
      );
    },
  };
}

/** Pair through the real route and CLI, start the runner, and wait until the console sees it. */
export async function connectComputer(
  console: TestConsole,
  person: ConsolePerson,
  computer: TestComputer,
  label: string
): Promise<{ readonly runnerId: string; readonly code: string }> {
  const issued = await console.call(person, "POST", "/api/managed/runners", {
    action: "issue_code",
  });
  const paired = await computer.pair(issued.body.code, label);
  if (paired.status !== 0) throw new Error(`Pairing failed: ${paired.output}`);
  await computer.up();
  const runnerId = await waitFor("the computer to appear", async () => {
    const listed = await console.call(person, "GET", "/api/managed/runners");
    const row = (
      listed.body.runners as { id: string; label: string; capabilities: { agents: unknown[] } }[]
    ).find((item) => item.label === label && item.capabilities.agents.length > 0);
    return row?.id;
  });
  return { runnerId, code: issued.body.code };
}

/** Every file below `folder`, with its text. */
export function readTree(folder: string): { readonly path: string; readonly text: string }[] {
  const rows: { path: string; text: string }[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const info = statSync(path, { throwIfNoEntry: false });
      if (info?.isDirectory()) walk(path);
      else if (info?.isFile()) rows.push({ path, text: readFileSync(path, "latin1") });
    }
  };
  if (existsSync(folder)) walk(folder);
  return rows;
}

export type OpenSocket = {
  readonly pid: number;
  readonly local: string;
  readonly remote: string;
  readonly listening: boolean;
};

function hexAddress(raw: string): string {
  const [host = "", port = "0"] = raw.split(":");
  const bytes = host.match(/../g) ?? [];
  const words = [];
  for (let at = 0; at < bytes.length; at += 4) words.push(bytes.slice(at, at + 4).reverse());
  const flat = words.flat();
  const ip =
    flat.length === 4
      ? flat.map((byte) => Number.parseInt(byte, 16)).join(".")
      : `[${(flat.join("").match(/.{4}/g) ?? []).join(":")}]`;
  return `${ip}:${Number.parseInt(port, 16)}`;
}

/** Sockets the given processes hold, read from /proc the way `ss -tnp` does. */
export function openSockets(
  pids: readonly number[],
  tables: readonly string[] = ["/proc/net/tcp", "/proc/net/tcp6"]
): OpenSocket[] {
  const owners = new Map<string, number>();
  for (const pid of pids) {
    let fds: string[] = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
        if (inode) owners.set(inode, pid);
      } catch {
        // The descriptor closed while /proc was being read.
      }
    }
  }
  const rows: OpenSocket[] = [];
  for (const table of tables) {
    for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
      const cells = line.trim().split(/\s+/);
      const pid = owners.get(cells[9] ?? "");
      if (pid === undefined) continue;
      rows.push({
        pid,
        local: hexAddress(cells[1]!),
        remote: hexAddress(cells[2]!),
        listening: cells[3] === "0A",
      });
    }
  }
  return rows;
}

export type SelfHostedRunner = {
  readonly binDir: string;
  readonly userHome: string;
  installAgent(...binaries: string[]): void;
  agentLog(): AgentLogRow[];
  readonly pid: number;
  close(): Promise<void>;
};

async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("No free port.");
  return address.port;
}

/**
 * The self-hosted build starts its own runner beside the console. This starts
 * the same program and points the console at it.
 */
export async function startSelfHostedRunner(console: TestConsole): Promise<SelfHostedRunner> {
  const binDir = mkdtempSync(join(tmpdir(), "clawql-t40-agents-"));
  const port = await freePort();
  Object.assign(process.env, {
    PATH: [binDir, process.env.PATH].join(delimiter),
    CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "r".repeat(64),
    CLAWQL_AGENT_CHAT_RUNNER_PORT: String(port),
    CLAWQL_MCP_OAUTH_SIGNING_SECRET: "t40-self-hosted-signing-secret-32b!!",
  });
  const userHome = join(binDir, "home");
  mkdirSync(userHome);
  const child = spawn(process.execPath, ["scripts/agent-chat-runner-host.mjs"], {
    // Its own home folder, so this machine's git settings and logins stay out.
    env: { ...process.env, CLAWQL_HOME: console.home, HOME: userHome },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString("utf8")));
  const url = `http://127.0.0.1:${port}`;
  await waitFor("the self-hosted runner", async () => {
    if (child.exitCode !== null) throw new Error(`The runner stopped: ${errors}`);
    return (await fetch(`${url}/health`).catch(() => null))?.ok;
  });
  process.env.CLAWQL_AGENT_CHAT_RUNNER_URL = url;
  const logPath = join(binDir, "agent-log.jsonl");
  return {
    binDir,
    userHome,
    pid: child.pid!,
    installAgent(...binaries) {
      for (const name of binaries) {
        writeFileSync(join(binDir, name), FAKE_AGENT);
        chmodSync(join(binDir, name), 0o755);
      }
    },
    agentLog: () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as AgentLogRow)
        : [],
    async close() {
      const left = [child.pid!, ...descendantPids(child.pid!)];
      for (const pid of left) {
        if (pidAlive(pid)) process.kill(pid, "SIGKILL");
      }
      await rm(binDir, { recursive: true, force: true });
    },
  };
}
