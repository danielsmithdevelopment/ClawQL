/**
 * A customer's paired computer: a git project, the published runner client, and
 * a scripted coding agent installed as `opencode`. It talks to whichever console
 * address it is given, so it holds no console code.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

export const PROJECT_ID = "proj_app";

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

export type ComputerOptions = {
  readonly turns: ScriptedTurns;
  readonly label?: string;
  readonly files?: Readonly<Record<string, string | Buffer>>;
  readonly env?: Readonly<Record<string, string>>;
};

/** A customer's computer with a project, an installed agent and a paired runner. */
export async function setUpComputer(input: {
  readonly scratch: string;
  readonly cloudUrl: string;
  readonly options: ComputerOptions;
  readonly pair: (label: string) => Promise<{ readonly runnerId: string; readonly token: string }>;
}): Promise<ComputerHandle> {
  const { scratch, cloudUrl, options } = input;
  // Loaded here because Playwright reads this file as CommonJS, and the package needs ESM.
  const { runCloudClient, writeRunnerCredentials, writeRunnerProjects } =
    await import("clawql-agents");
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
