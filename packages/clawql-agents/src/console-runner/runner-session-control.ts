/**
 * T42 runner handlers for rewind, diffs, workspace files, and PR push.
 */
import { createHash, randomBytes } from "node:crypto";

import {
  listContainedWorkspaceFiles,
  readContainedUtf8File,
  statContainedExistingPath,
  writeContainedUtf8File,
} from "./contained-path.js";
import {
  applyGitBeforeRef,
  captureGitBeforeState,
  diffAgainstGitRef,
  diffGitBranch,
  diffGitUnstaged,
  type RunnerGitChange,
} from "./git-checkpoint.js";
import {
  getRunnerCheckpoint,
  isRunnerCheckpointId,
  rememberRunnerCheckpoint,
} from "./runner-checkpoint-registry.js";
import { runGitInDir, runGitPushInDir } from "./safe-git.js";
import type { LiveSession } from "./session-core.js";
import type { ConsoleToRunnerEvent, RunnerToConsoleEvent } from "./session-protocol.js";

type ControlInvokeEvent = Extract<ConsoleToRunnerEvent, { type: "control.invoke" }>;
type RunnerControlCommand = ControlInvokeEvent["command"];
type WorkspaceDiffCommand = Extract<RunnerControlCommand, { kind: "workspace.diff" }>;
type PullRequestPushCommand = Extract<RunnerControlCommand, { kind: "pull_request.push" }>;
type WorkspaceFileWriteCommand = Extract<RunnerControlCommand, { kind: "workspace.file.write" }>;

export const RUNNER_CONTROL_PAYLOAD_MAX_BYTES = 256 * 1024;

export function newRunnerCheckpointId(): string {
  return `ckpt_${randomBytes(6).toString("hex")}`;
}

export function newControlRequestId(): string {
  return `ctrl_${randomBytes(8).toString("hex")}`;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function payloadJson(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, "utf8") > RUNNER_CONTROL_PAYLOAD_MAX_BYTES) {
    throw new Error("Result is too large to send to the console.");
  }
  return encoded;
}

function controlResult(
  requestId: string,
  ok: boolean,
  error: string | null,
  payload: unknown | null
): RunnerToConsoleEvent {
  return {
    type: "control.result",
    requestId,
    ok,
    error,
    payloadJson: payload == null ? null : payloadJson(payload),
  };
}

function assertOwner(session: LiveSession, ownerUserId: string): void {
  const owner = ownerUserId.trim();
  if (!owner) throw new Error("Owner is required.");
  const bound = session.ownerUserId?.trim() ?? "";
  if (!bound || bound !== owner) throw new Error("Only the thread owner may use this control.");
}

export type PendingTurnCheckpoint = {
  readonly checkpointId: string;
  readonly beforeGitRef: string | null;
  readonly beforeUntrackedPaths: readonly string[];
};

export async function beginRunnerTurnCheckpoint(
  session: LiveSession,
  env: NodeJS.ProcessEnv
): Promise<PendingTurnCheckpoint | null> {
  const checkpointId = newRunnerCheckpointId();
  const gitBefore = await captureGitBeforeState(session.workspaceRoot, env);
  if (gitBefore) {
    rememberRunnerCheckpoint({
      sessionId: session.sessionId,
      checkpointId,
      beforeGitRef: gitBefore.beforeGitRef,
      beforeUntrackedPaths: gitBefore.beforeUntrackedPaths,
      at: new Date().toISOString(),
      messageId: null,
      env,
    });
    return {
      checkpointId,
      beforeGitRef: gitBefore.beforeGitRef,
      beforeUntrackedPaths: gitBefore.beforeUntrackedPaths,
    };
  }
  return { checkpointId, beforeGitRef: null, beforeUntrackedPaths: [] };
}

export function finishRunnerTurnCheckpoint(input: {
  readonly session: LiveSession;
  readonly pending: PendingTurnCheckpoint | null;
  readonly changeCount: number;
  readonly changesTruncated: boolean;
  readonly messageId: string | null;
  readonly env: NodeJS.ProcessEnv;
}): RunnerToConsoleEvent | null {
  if (!input.pending) return null;
  if (input.pending.beforeGitRef) {
    rememberRunnerCheckpoint({
      sessionId: input.session.sessionId,
      checkpointId: input.pending.checkpointId,
      beforeGitRef: input.pending.beforeGitRef,
      beforeUntrackedPaths: input.pending.beforeUntrackedPaths,
      at: new Date().toISOString(),
      messageId: input.messageId,
      env: input.env,
    });
  }
  return {
    type: "checkpoint.created",
    checkpointId: input.pending.checkpointId,
    messageId: input.messageId,
    changeCount: input.changeCount,
    changesTruncated: input.changesTruncated,
  };
}

export async function handleRunnerControlInvoke(
  session: LiveSession,
  event: ControlInvokeEvent,
  env: NodeJS.ProcessEnv
): Promise<RunnerToConsoleEvent> {
  const { requestId, ownerUserId, command } = event;
  try {
    assertOwner(session, ownerUserId);
    if (session.turnWorking) {
      throw new Error("Stop the turn before using this control.");
    }
    switch (command.kind) {
      case "checkpoint.rewind":
        return controlResult(
          requestId,
          true,
          null,
          await rewindCheckpoint(session, command.checkpointId, env)
        );
      case "workspace.diff":
        return controlResult(requestId, true, null, await workspaceDiff(session, command, env));
      case "pull_request.push":
        return controlResult(requestId, true, null, await pushBranch(session, command, env));
      case "workspace.files.list":
        return controlResult(requestId, true, null, await listFiles(session));
      case "workspace.file.read":
        return controlResult(requestId, true, null, await readFile(session, command.path));
      case "workspace.file.write":
        return controlResult(requestId, true, null, await writeFile(session, command));
      default:
        return controlResult(requestId, false, "Unsupported control command", null);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return controlResult(requestId, false, message, null);
  }
}

async function rewindCheckpoint(
  session: LiveSession,
  checkpointId: string,
  env: NodeJS.ProcessEnv
): Promise<{ readonly paths: string[] }> {
  if (!isRunnerCheckpointId(checkpointId)) throw new Error("Invalid checkpoint id.");
  const row = getRunnerCheckpoint(session.sessionId, checkpointId, env);
  if (!row) throw new Error("Checkpoint not found on this computer.");
  try {
    await runGitInDir(session.workspaceRoot, ["cat-file", "-e", row.beforeGitRef], env);
  } catch {
    throw new Error("This checkpoint no longer matches the worktree and cannot be rewound.");
  }
  const beforePaths = await listChangedPathsAgainstRef(
    session.workspaceRoot,
    row.beforeGitRef,
    env
  );
  await applyGitBeforeRef(session.workspaceRoot, row.beforeGitRef, {
    beforeUntrackedPaths: row.beforeUntrackedPaths ?? [],
    env,
  });
  return { paths: beforePaths };
}

async function listChangedPathsAgainstRef(
  root: string,
  ref: string,
  env: NodeJS.ProcessEnv
): Promise<string[]> {
  const diff = await diffAgainstGitRef(root, ref, { env, maxChanges: 500 });
  return diff.changes.map((c) => c.path);
}

async function workspaceDiff(
  session: LiveSession,
  command: WorkspaceDiffCommand,
  env: NodeJS.ProcessEnv
): Promise<{ readonly changes: readonly RunnerGitChange[]; readonly truncated: boolean }> {
  const scope = command.scope;
  if (scope === "uncommitted") {
    const result = await diffGitUnstaged(session.workspaceRoot, { env });
    return { changes: result.changes, truncated: result.truncated };
  }
  if (scope === "branch") {
    const result = await diffGitBranch(session.workspaceRoot, { env });
    return { changes: result.changes, truncated: result.truncated };
  }
  const checkpointId = command.checkpointId?.trim() ?? session.lastCheckpointId?.trim() ?? "";
  if (!checkpointId) throw new Error("checkpointId is required for turn diff.");
  const row = getRunnerCheckpoint(session.sessionId, checkpointId, env);
  if (!row) throw new Error("Checkpoint not found on this computer.");
  const result = await diffAgainstGitRef(session.workspaceRoot, row.beforeGitRef, { env });
  return { changes: result.changes, truncated: result.truncated };
}

async function pushBranch(
  session: LiveSession,
  command: PullRequestPushCommand,
  env: NodeJS.ProcessEnv
): Promise<{ readonly pushed: true; readonly branch: string }> {
  const branch = command.branch.trim();
  if (!branch || branch.includes("..") || branch.startsWith("-")) {
    throw new Error("Branch name is not allowed.");
  }
  const cwd = session.workspaceRoot;
  await runGitInDir(cwd, ["add", "-A"], env);
  const status = (await runGitInDir(cwd, ["status", "--porcelain"], env)).stdout.trim();
  if (status) {
    await runGitInDir(
      cwd,
      ["commit", "-m", command.commitMessage.trim() || "Agent Chat changes"],
      env
    );
  }
  await runGitPushInDir(cwd, ["push", "-u", "origin", branch], env);
  return { pushed: true, branch };
}

async function listFiles(session: LiveSession): Promise<{ readonly paths: readonly string[] }> {
  const paths = await listContainedWorkspaceFiles(session.workspaceRoot, {
    skipNames: [".git", "node_modules"],
    limit: 500,
  });
  return { paths };
}

async function readFile(
  session: LiveSession,
  path: string
): Promise<{ readonly path: string; readonly content: string; readonly contentHash: string }> {
  const content = await readContainedUtf8File(session.workspaceRoot, path);
  return { path, content, contentHash: sha256Text(content) };
}

async function writeFile(
  session: LiveSession,
  command: WorkspaceFileWriteCommand
): Promise<{ readonly path: string; readonly contentHash: string }> {
  const path = command.path.trim();
  const expected = command.ifMatchContentHash.trim();
  try {
    const existing = await readContainedUtf8File(session.workspaceRoot, path);
    const hash = sha256Text(existing);
    if (hash !== expected) {
      throw new Error("This file changed since it was opened. Reload and try again.");
    }
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("changed since")) {
      await statContainedExistingPath(session.workspaceRoot, path).catch(() => null);
    } else {
      throw error;
    }
  }
  await writeContainedUtf8File(session.workspaceRoot, path, command.content);
  return { path, contentHash: sha256Text(command.content) };
}
