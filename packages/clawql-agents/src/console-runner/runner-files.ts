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
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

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

/** Write a file by rename so a crash cannot leave a half-written state file. */
export function writeFileAtomic(path: string, body: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, body, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
  chmodSync(path, mode);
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
  writeFileAtomic(path, `${JSON.stringify(credentials, null, 2)}\n`, 0o600);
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
  const memory = join(runnerDir(env), "thread-memory.json");
  if (existsSync(memory)) rmSync(memory);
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
  writeFileAtomic(projectsPath(env), `${JSON.stringify({ projects }, null, 2)}\n`, 0o600);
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
  writeFileAtomic(runningPath(env), `${JSON.stringify({ sessions }, null, 2)}\n`, 0o600);
}

type LastSeqFile = {
  readonly sessions: Record<string, number>;
};

function lastSeqPath(env: NodeJS.ProcessEnv): string {
  return join(ensureRunnerDir(env), "thread-last-seq.json");
}

export function readThreadLastSeqs(env: NodeJS.ProcessEnv = process.env): Record<string, number> {
  const path = join(runnerDir(env), "thread-last-seq.json");
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, "utf8")) as LastSeqFile;
  return parsed.sessions ?? {};
}

/** Highest seq this computer has already assigned to the thread. */
export function readThreadLastSeq(sessionId: string, env: NodeJS.ProcessEnv = process.env): number {
  let last = readThreadLastSeqs(env)[sessionId] ?? 0;
  const running = readRunningSessions(env)[sessionId];
  if (running) last = Math.max(last, running.seq);
  for (const row of listOutbox(env)) {
    try {
      const envelope = JSON.parse(row.body) as { sessionId?: string; seq?: number };
      if (envelope.sessionId === sessionId && typeof envelope.seq === "number") {
        last = Math.max(last, envelope.seq);
      }
    } catch {
      // A damaged outbox row is skipped; the stored last seq still applies.
    }
  }
  return last;
}

export function rememberThreadLastSeq(
  sessionId: string,
  seq: number,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!sessionId.trim() || !Number.isFinite(seq) || seq < 1) return;
  const sessions = { ...readThreadLastSeqs(env) };
  const previous = sessions[sessionId] ?? 0;
  if (seq <= previous) return;
  sessions[sessionId] = seq;
  writeFileAtomic(lastSeqPath(env), `${JSON.stringify({ sessions }, null, 2)}\n`, 0o600);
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
  writeFileAtomic(
    finishedPath(env),
    `${JSON.stringify({ commandIds: commandIds.slice(-500) }, null, 2)}\n`,
    0o600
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
  const name = `${nextOutboxCounter(env)}.json`;
  writeFileAtomic(join(ensureRunnerDir(env), "outbox", name), body, 0o600);
}

function counterPath(env: NodeJS.ProcessEnv): string {
  return join(ensureRunnerDir(env), "outbox-counter.json");
}

function nextOutboxCounter(env: NodeJS.ProcessEnv): string {
  const path = counterPath(env);
  let next = 1;
  if (existsSync(path)) {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { next?: number };
    if (typeof parsed.next === "number" && Number.isFinite(parsed.next) && parsed.next >= 1) {
      next = parsed.next;
    }
  }
  writeFileAtomic(path, `${JSON.stringify({ next: next + 1 })}\n`, 0o600);
  return String(next).padStart(12, "0");
}

export function quarantineOutboxSession(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): number {
  const dir = join(ensureRunnerDir(env), "outbox");
  const aside = join(ensureRunnerDir(env), "outbox-aside");
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  let moved = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { sessionId?: string };
    if (parsed.sessionId !== sessionId) continue;
    renameSync(path, join(aside, name));
    moved += 1;
  }
  return moved;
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

type ThreadMemoryFile = {
  readonly sessions: Record<
    string,
    {
      readonly acpSessionId?: string | null;
      readonly transcript?: readonly {
        readonly role: "user" | "assistant";
        readonly text: string;
      }[];
      readonly changePaths?: readonly string[];
    }
  >;
};

function threadMemoryPath(env: NodeJS.ProcessEnv): string {
  return join(ensureRunnerDir(env), "thread-memory.json");
}

function readThreadMemory(env: NodeJS.ProcessEnv): ThreadMemoryFile {
  const path = join(runnerDir(env), "thread-memory.json");
  if (!existsSync(path)) return { sessions: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ThreadMemoryFile;
    return parsed?.sessions ? parsed : { sessions: {} };
  } catch {
    return { sessions: {} };
  }
}

function writeThreadMemory(file: ThreadMemoryFile, env: NodeJS.ProcessEnv): void {
  writeFileAtomic(threadMemoryPath(env), `${JSON.stringify(file, null, 2)}\n`, 0o600);
}

export function readThreadAcpSessionId(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  return readThreadMemory(env).sessions[sessionId]?.acpSessionId?.trim() || null;
}

export function rememberThreadAcpSessionId(
  sessionId: string,
  acpSessionId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const file = readThreadMemory(env);
  const previous = file.sessions[sessionId] ?? {};
  writeThreadMemory(
    {
      sessions: {
        ...file.sessions,
        [sessionId]: { ...previous, acpSessionId },
      },
    },
    env
  );
}

export function clearThreadAcpSessionId(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const file = readThreadMemory(env);
  const previous = file.sessions[sessionId];
  if (!previous) return;
  writeThreadMemory(
    {
      sessions: {
        ...file.sessions,
        [sessionId]: { ...previous, acpSessionId: null },
      },
    },
    env
  );
}

export function truncateThreadTranscript(
  sessionId: string,
  maxLength: number,
  env: NodeJS.ProcessEnv = process.env
): void {
  const file = readThreadMemory(env);
  const previous = file.sessions[sessionId];
  if (!previous) return;
  const clamped = Math.max(0, Math.floor(maxLength));
  const transcript = (previous.transcript ?? []).slice(0, clamped);
  writeThreadMemory(
    {
      sessions: {
        ...file.sessions,
        [sessionId]: { ...previous, transcript },
      },
    },
    env
  );
}

export function readThreadTranscript(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): readonly { readonly role: "user" | "assistant"; readonly text: string }[] {
  return readThreadMemory(env).sessions[sessionId]?.transcript ?? [];
}

export function appendThreadTranscript(
  sessionId: string,
  role: "user" | "assistant",
  text: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const file = readThreadMemory(env);
  const previous = file.sessions[sessionId] ?? {};
  let transcript = [...(previous.transcript ?? []), { role, text: trimmed }];
  const maxStoredChars = 48_000;
  while (transcript.length > 1) {
    const size = transcript.reduce((sum, row) => sum + row.text.length, 0);
    if (size <= maxStoredChars) break;
    transcript = transcript.slice(1);
  }
  writeThreadMemory(
    {
      sessions: {
        ...file.sessions,
        [sessionId]: { ...previous, transcript },
      },
    },
    env
  );
}

export function forgetThreadMemory(sessionId: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = readThreadMemory(env);
  if (!file.sessions[sessionId]) return;
  const { [sessionId]: _removed, ...sessions } = file.sessions;
  writeThreadMemory({ sessions }, env);
}

export function clearThreadMemory(env: NodeJS.ProcessEnv = process.env): void {
  const path = threadMemoryPath(env);
  if (existsSync(path)) rmSync(path);
}

export function readThreadChangePaths(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): readonly string[] {
  return readThreadMemory(env).sessions[sessionId]?.changePaths ?? [];
}

export function rememberThreadChangePaths(
  sessionId: string,
  changePaths: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): void {
  const file = readThreadMemory(env);
  const previous = file.sessions[sessionId] ?? {};
  writeThreadMemory(
    {
      sessions: {
        ...file.sessions,
        [sessionId]: { ...previous, changePaths: [...changePaths] },
      },
    },
    env
  );
}
