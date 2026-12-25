/**
 * Files on a paired computer. The token is never printed.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { runnerHome } from "./customer-workspace.js";

export const RUNNER_OUTBOX_LIMIT_BYTES = 50 * 1024 * 1024;

export type RunnerCredentials = {
  readonly runnerId: string;
  readonly token: string;
  readonly url: string;
  readonly label: string;
};

export type RunnerProject = {
  readonly id: string;
  readonly folder: string;
};

function runnerDir(env: NodeJS.ProcessEnv): string {
  return join(runnerHome(env), "runner");
}

export function ensureRunnerDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = runnerDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "outbox"), { recursive: true, mode: 0o700 });
  return dir;
}

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ensureRunnerDir(env), "credentials.json");
}

export function writeRunnerCredentials(
  credentials: RunnerCredentials,
  env: NodeJS.ProcessEnv = process.env
): void {
  const path = credentialsPath(env);
  writeFileSync(path, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function readRunnerCredentials(
  env: NodeJS.ProcessEnv = process.env
): RunnerCredentials | null {
  const path = join(runnerDir(env), "credentials.json");
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RunnerCredentials>;
  if (!parsed.runnerId || !parsed.token || !parsed.url) return null;
  return {
    runnerId: parsed.runnerId,
    token: parsed.token,
    url: parsed.url,
    label: parsed.label ?? "",
  };
}

export function clearRunnerCredentials(env: NodeJS.ProcessEnv = process.env): void {
  const path = join(runnerDir(env), "credentials.json");
  if (existsSync(path)) rmSync(path);
}

function projectsPath(env: NodeJS.ProcessEnv): string {
  return join(ensureRunnerDir(env), "projects.json");
}

export function readRunnerProjects(env: NodeJS.ProcessEnv = process.env): RunnerProject[] {
  const path = join(runnerDir(env), "projects.json");
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { projects?: RunnerProject[] };
  return Array.isArray(parsed.projects) ? parsed.projects : [];
}

export function writeRunnerProjects(
  projects: readonly RunnerProject[],
  env: NodeJS.ProcessEnv = process.env
): void {
  writeFileSync(projectsPath(env), `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
}

export function newProjectId(): string {
  return `proj_${randomBytes(6).toString("hex")}`;
}

type RunningFile = {
  readonly sessions: Record<string, { seq: number }>;
};

function runningPath(env: NodeJS.ProcessEnv): string {
  return join(ensureRunnerDir(env), "running-sessions.json");
}

export function readRunningSessions(
  env: NodeJS.ProcessEnv = process.env
): Record<string, { seq: number }> {
  const path = join(runnerDir(env), "running-sessions.json");
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, "utf8")) as RunningFile;
  return parsed.sessions ?? {};
}

export function writeRunningSessions(
  sessions: Record<string, { seq: number }>,
  env: NodeJS.ProcessEnv = process.env
): void {
  writeFileSync(runningPath(env), `${JSON.stringify({ sessions }, null, 2)}\n`, { mode: 0o600 });
}

function finishedPath(env: NodeJS.ProcessEnv): string {
  return join(ensureRunnerDir(env), "finished-commands.json");
}

export function readFinishedCommands(env: NodeJS.ProcessEnv = process.env): string[] {
  const path = join(runnerDir(env), "finished-commands.json");
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { commandIds?: string[] };
  return Array.isArray(parsed.commandIds) ? parsed.commandIds : [];
}

export function writeFinishedCommands(
  commandIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): void {
  writeFileSync(
    finishedPath(env),
    `${JSON.stringify({ commandIds: commandIds.slice(-500) }, null, 2)}\n`,
    { mode: 0o600 }
  );
}

export function outboxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const dir = join(ensureRunnerDir(env), "outbox");
  let total = 0;
  for (const name of readdirSync(dir)) {
    total += statSync(join(dir, name)).size;
  }
  return total;
}

export function enqueueOutbox(
  envelope: unknown,
  env: NodeJS.ProcessEnv = process.env,
  limitBytes = RUNNER_OUTBOX_LIMIT_BYTES
): void {
  const body = `${JSON.stringify(envelope)}\n`;
  if (outboxBytes(env) + Buffer.byteLength(body) > limitBytes) {
    throw new Error("Runner outbox is full.");
  }
  const name = `${Date.now()}-${randomBytes(4).toString("hex")}.json`;
  writeFileSync(join(ensureRunnerDir(env), "outbox", name), body, { mode: 0o600 });
}

export function listOutbox(env: NodeJS.ProcessEnv = process.env): { name: string; body: string }[] {
  const dir = join(ensureRunnerDir(env), "outbox");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ name, body: readFileSync(join(dir, name), "utf8") }));
}

export function removeOutbox(name: string, env: NodeJS.ProcessEnv = process.env): void {
  const path = join(ensureRunnerDir(env), "outbox", name);
  if (existsSync(path)) rmSync(path);
}
