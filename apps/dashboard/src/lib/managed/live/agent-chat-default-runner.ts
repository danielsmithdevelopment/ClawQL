/**
 * Start a loopback runner when none is configured, so a fresh console prefers
 * a process that outlives the Next server. An explicit URL still wins.
 * CLAWQL_AGENT_CHAT_RUNNER_DISABLED keeps the local_fallback path.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";

const DEFAULT_PORT = 7734;

function truthy(raw: string | undefined): boolean {
  if (!raw) return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export function defaultAgentChatRunnerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const port = Number(env.CLAWQL_AGENT_CHAT_RUNNER_PORT ?? "") || DEFAULT_PORT;
  return `http://127.0.0.1:${port}`;
}

function rememberRunnerUrl(env: NodeJS.ProcessEnv, url: string): void {
  env.CLAWQL_AGENT_CHAT_RUNNER_URL = url;
  if (env === process.env) process.env.CLAWQL_AGENT_CHAT_RUNNER_URL = url;
}

async function readOrCreateToken(env: NodeJS.ProcessEnv): Promise<string> {
  const existing = env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN?.trim();
  if (existing) return existing;
  const home = env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
  const path = join(home, "Dashboard", "agent-chat-runner.token");
  try {
    const saved = (await readFile(path, "utf8")).trim();
    if (saved) {
      env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN = saved;
      if (env === process.env) process.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN = saved;
      return saved;
    }
  } catch {
    // First start creates the token.
  }
  const token = randomBytes(32).toString("hex");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${token}\n`, { mode: 0o600 });
  env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN = token;
  if (env === process.env) process.env.CLAWQL_AGENT_CHAT_RUNNER_TOKEN = token;
  return token;
}

async function healthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureDefaultAgentChatRunner(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  if (isHostedExecutionBlocked(env)) return null;
  if (truthy(env.CLAWQL_AGENT_CHAT_RUNNER_DISABLED)) return null;
  if (env.CLAWQL_AGENT_CHAT_RUNNER_URL?.trim()) return env.CLAWQL_AGENT_CHAT_RUNNER_URL.trim();
  if (
    env.NODE_ENV === "test" ||
    env.CLAWQL_E2E_HARNESS === "1" ||
    env.VITEST === "true" ||
    process.env.VITEST === "true"
  ) {
    return null;
  }
  const url = defaultAgentChatRunnerUrl(env);
  await readOrCreateToken(env);
  if (await healthy(url)) {
    rememberRunnerUrl(env, url);
    return url;
  }
  const scriptCandidates = [
    join(process.cwd(), "scripts/agent-chat-runner-host.mjs"),
    join(process.cwd(), "apps/dashboard/scripts/agent-chat-runner-host.mjs"),
  ];
  let script = scriptCandidates[0]!;
  for (const candidate of scriptCandidates) {
    try {
      await access(candidate);
      script = candidate;
      break;
    } catch {
      // Try the next layout.
    }
  }
  const child = spawn(process.execPath, [script], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  child.unref();
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (await healthy(url)) {
      rememberRunnerUrl(env, url);
      return url;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}
