/**
 * Checkpoint commit hashes live under ~/.ClawQL/runner — not writable by the agent.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runnerHome } from "./customer-workspace.js";

export type RunnerCheckpointRecord = {
  readonly checkpointId: string;
  readonly beforeGitRef: string;
  readonly at: string;
  readonly messageId: string | null;
  readonly beforeUntrackedPaths?: readonly string[];
};

export type RunnerCheckpointFile = {
  readonly sessionId: string;
  readonly checkpoints: Record<string, RunnerCheckpointRecord>;
};

const CKPT_ID = /^ckpt_[0-9a-f]{12}$/;

export function isRunnerCheckpointId(id: string): boolean {
  return CKPT_ID.test(id.trim());
}

function registryPath(sessionId: string, env: NodeJS.ProcessEnv): string {
  const dir = join(runnerHome(env), "runner", "checkpoints");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${sessionId}.json`);
}

export function readRunnerCheckpointFile(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): RunnerCheckpointFile {
  try {
    const raw = JSON.parse(
      readFileSync(registryPath(sessionId, env), "utf8")
    ) as RunnerCheckpointFile;
    if (raw?.sessionId === sessionId && raw.checkpoints && typeof raw.checkpoints === "object") {
      return raw;
    }
  } catch {
    // missing
  }
  return { sessionId, checkpoints: {} };
}

export function rememberRunnerCheckpoint(input: {
  readonly sessionId: string;
  readonly checkpointId: string;
  readonly beforeGitRef: string;
  readonly at: string;
  readonly messageId: string | null;
  readonly beforeUntrackedPaths?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}): void {
  if (!isRunnerCheckpointId(input.checkpointId)) {
    throw new Error("Invalid checkpoint id");
  }
  const env = input.env ?? process.env;
  const file = readRunnerCheckpointFile(input.sessionId, env);
  file.checkpoints[input.checkpointId] = {
    checkpointId: input.checkpointId,
    beforeGitRef: input.beforeGitRef,
    at: input.at,
    messageId: input.messageId,
    beforeUntrackedPaths: input.beforeUntrackedPaths ?? [],
  };
  writeFileSync(registryPath(input.sessionId, env), `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

export function getRunnerCheckpoint(
  sessionId: string,
  checkpointId: string,
  env: NodeJS.ProcessEnv = process.env
): RunnerCheckpointRecord | null {
  const id = checkpointId.trim();
  if (!isRunnerCheckpointId(id)) return null;
  const file = readRunnerCheckpointFile(sessionId, env);
  return file.checkpoints[id] ?? null;
}
