/**
 * Checkpoint commit hashes live under ~/.ClawQL/runner/checkpoints — outside the
 * worktree so the coding agent cannot overwrite or forge them.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runnerHome } from "./customer-workspace.js";
import { writeFileAtomic } from "./runner-files.js";

export type RunnerCheckpointRecord = {
  readonly checkpointId: string;
  readonly beforeGitRef: string;
  readonly beforeHeadSha: string;
  readonly anchorRef: string | null;
  readonly at: string;
  readonly messageId: string | null;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
  /** Every untracked regular file that existed before this turn (including skipped oversized files). */
  readonly preexistingUntrackedPaths: readonly string[];
  /** Every untracked symlink that existed before this turn (never deleted on rewind). */
  readonly preexistingSymlinkPaths: readonly string[];
  /** Ignored files and directory prefixes (`--ignored=matching`) present before this turn (never deleted on rewind). */
  readonly preexistingIgnoredPaths: readonly string[];
  /** Number of transcript messages saved before this turn started. */
  readonly transcriptLengthBeforeTurn: number;
};

export type RunnerCheckpointFile = {
  readonly sessionId: string;
  readonly checkpoints: Record<string, RunnerCheckpointRecord>;
};

const CKPT_ID = /^ckpt_[0-9a-f]{12}$/;

export function isRunnerCheckpointId(id: string): boolean {
  return CKPT_ID.test(id.trim());
}

function assertSafeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new Error("Session id must be a single path segment.");
  }
  return trimmed;
}

export function runnerCheckpointRegistryPath(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const safe = assertSafeSessionId(sessionId);
  const dir = join(runnerHome(env), "runner", "checkpoints");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${safe}.json`);
}

export function readRunnerCheckpointFile(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): RunnerCheckpointFile {
  const safe = assertSafeSessionId(sessionId);
  const path = join(runnerHome(env), "runner", "checkpoints", `${safe}.json`);
  if (!existsSync(path)) return { sessionId: safe, checkpoints: {} };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as RunnerCheckpointFile;
    if (raw?.sessionId === safe && raw.checkpoints && typeof raw.checkpoints === "object") {
      return raw;
    }
  } catch {
    // Missing or corrupt.
  }
  return { sessionId: safe, checkpoints: {} };
}

export function rememberRunnerCheckpoint(input: {
  readonly sessionId: string;
  readonly checkpointId: string;
  readonly beforeGitRef: string;
  readonly beforeHeadSha: string;
  readonly anchorRef?: string | null;
  readonly at: string;
  readonly messageId: string | null;
  readonly untrackedTruncated?: boolean;
  readonly skippedPaths?: readonly string[];
  readonly preexistingUntrackedPaths?: readonly string[];
  readonly preexistingSymlinkPaths?: readonly string[];
  readonly preexistingIgnoredPaths?: readonly string[];
  readonly transcriptLengthBeforeTurn?: number;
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
    beforeHeadSha: input.beforeHeadSha,
    anchorRef: input.anchorRef ?? null,
    at: input.at,
    messageId: input.messageId,
    untrackedTruncated: input.untrackedTruncated === true,
    skippedPaths: input.skippedPaths ? [...input.skippedPaths] : [],
    preexistingUntrackedPaths: input.preexistingUntrackedPaths
      ? [...input.preexistingUntrackedPaths]
      : [],
    preexistingSymlinkPaths: input.preexistingSymlinkPaths
      ? [...input.preexistingSymlinkPaths]
      : [],
    preexistingIgnoredPaths: input.preexistingIgnoredPaths
      ? [...input.preexistingIgnoredPaths]
      : [],
    transcriptLengthBeforeTurn:
      typeof input.transcriptLengthBeforeTurn === "number" &&
      Number.isFinite(input.transcriptLengthBeforeTurn) &&
      input.transcriptLengthBeforeTurn >= 0
        ? Math.floor(input.transcriptLengthBeforeTurn)
        : 0,
  };
  writeFileAtomic(
    runnerCheckpointRegistryPath(input.sessionId, env),
    `${JSON.stringify(file, null, 2)}\n`,
    0o600
  );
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

export function pruneRunnerCheckpointsFrom(
  sessionId: string,
  checkpointId: string,
  env: NodeJS.ProcessEnv = process.env
): { readonly removedIds: readonly string[]; readonly previousCheckpointId: string | null } {
  const id = checkpointId.trim();
  const file = readRunnerCheckpointFile(sessionId, env);
  const target = file.checkpoints[id];
  if (!target) return { removedIds: [], previousCheckpointId: null };
  const targetTime = Date.parse(target.at);
  const remaining: Record<string, RunnerCheckpointRecord> = {};
  const removedIds: string[] = [];
  for (const [key, row] of Object.entries(file.checkpoints)) {
    const rowTime = Date.parse(row.at);
    if (
      key === id ||
      (Number.isFinite(targetTime) && Number.isFinite(rowTime) && rowTime >= targetTime)
    ) {
      removedIds.push(key);
    } else {
      remaining[key] = row;
    }
  }
  writeFileAtomic(
    runnerCheckpointRegistryPath(sessionId, env),
    `${JSON.stringify({ sessionId: file.sessionId, checkpoints: remaining }, null, 2)}\n`,
    0o600
  );
  const sortedRemaining = Object.values(remaining).sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at)
  );
  return {
    removedIds,
    previousCheckpointId: sortedRemaining.at(-1)?.checkpointId ?? null,
  };
}
