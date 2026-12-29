/**
 * T42 runner control handlers for workspace files (PR 1), rewind + preview,
 * and diffs (PR 2).
 *
 * Uses T04's `contained-path.ts` for files, `#1939`'s `safe-git.ts` via
 * `git-checkpoint.ts` for rewind/diffs (zero raw git spawns), enforces strict
 * thread-owner checks on the runner, checks returned content for secrets, and
 * enforces strict optimistic concurrency (`ifMatchContentHash`) on saves.
 */
import { createHash, randomBytes } from "node:crypto";

import {
  browseContainedWorkspaceFiles,
  readContainedUtf8File,
  statContainedExistingPath,
  writeContainedUtf8File,
} from "./contained-path.js";
import { acceptSessionWorktreeGitConfig, readSessionStartCommit } from "./customer-workspace.js";
import {
  anchorGitCheckpointRef,
  applyGitCheckpointCommit,
  captureGitCheckpointCommit,
  deleteGitCheckpointRef,
  diffAgainstGitCheckpoint,
  diffGitBranch,
  diffGitUnstaged,
  previewGitCheckpointRewind,
  requireStoredWorktreeRecord,
  resolveStoredWorktreeRecordOrNull,
  type RunnerGitChange,
  type RunnerRewindPreviewResult,
} from "./git-checkpoint.js";
import {
  getRunnerCheckpoint,
  isRunnerCheckpointId,
  pruneRunnerCheckpointsFrom,
  rememberRunnerCheckpoint,
} from "./runner-checkpoint-registry.js";
import {
  clearThreadAcpSessionId,
  readThreadTranscript,
  rememberThreadChangePaths,
  truncateThreadTranscript,
} from "./runner-files.js";
import { SafeGitError } from "./safe-git.js";
import {
  prepareWorktreePullRequest,
  pushWorktreeBranch,
  scrubGitSecrets,
} from "./runner-pr-push.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_CONTROL_ENVELOPE_MAX_BYTES,
  RUNNER_CONTROL_ERROR_MAX_CHARS,
  RUNNER_CONTROL_FILE_MAX_BYTES,
  RUNNER_CONTROL_FILE_MAX_CHARS,
  RUNNER_CONTROL_MAX_FILES,
  type CheckpointCreatedRunnerEvent,
  type ControlInvokeConsoleEvent,
  type ControlResultRunnerEvent,
  type GitAcceptConfigControlCommand,
  type GitChangedSetting,
  type RunnerControlCommand,
  type WorkspaceDiffControlCommand,
  type WorkspaceFileWriteControlCommand,
  type WorkspaceFilesListControlCommand,
  type WorkspaceFilesListResult,
} from "./session-protocol.js";
import { diffSessionWorktree, type RunnerWorktreeChange } from "./worktree-diff.js";
import type { RunnerPreviewController } from "./runner-preview.js";
import type { RunnerTerminalController } from "./runner-terminal.js";

export type RunnerControlSessionView = {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly ownerUserId: string | null;
  readonly turnWorking: boolean;
  readonly orgId?: string;
  readonly env?: NodeJS.ProcessEnv;
  acpSessionId?: string | null;
  closeAcp?: (() => Promise<void>) | null;
  cancelAcp?: (() => Promise<void>) | null;
  lastCheckpointId?: string | null;
};

export type RunnerControlGitConfigRefusal = {
  readonly reason: string;
  readonly pendingConfigHash: string;
  readonly changedSettings: readonly GitChangedSetting[];
};

export type GitAcceptConfigResult = {
  readonly acceptedKeys: readonly string[];
  readonly configHash: string;
  readonly changes?: readonly RunnerWorktreeChange[];
};

export type RunnerControlEnvelopeMeta = {
  readonly sessionId: string;
  readonly seq: number;
  readonly at: string;
  /** Local runner monotonic/wall timestamp when the command batch was received. */
  readonly receivedAtMs?: number;
  readonly nowMs?: number;
  /** Invoked when any control command fails with a SafeGitError carrying a pending git config refusal. */
  readonly onGitConfigRefused?: (refusal: RunnerControlGitConfigRefusal) => void;
  /** Optional extension hook for control commands (e.g. PR push / checkpoints / tests). */
  readonly handleAdditionalCommand?: (
    session: RunnerControlSessionView,
    command: RunnerControlCommand,
    ownerUserId: string
  ) => Promise<unknown>;
};

export const RUNNER_CONTROL_SECRET_PATTERNS: ReadonlyArray<{
  readonly id: string;
  readonly source: string;
  readonly flags: string;
  readonly replacement: string;
}> = [
  {
    id: "private-key",
    source: "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
    flags: "g",
    replacement: "[private key omitted]",
  },
  {
    id: "bearer",
    source: "\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}",
    flags: "gi",
    replacement: "[token omitted]",
  },
  {
    id: "sk",
    source: "\\bsk-[A-Za-z0-9_-]{8,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "sk_live",
    source: "\\bsk_live_[A-Za-z0-9]+\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "ghp",
    source: "\\bghp_[A-Za-z0-9]{20,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "gho",
    source: "\\bgho_[A-Za-z0-9]{20,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "github_pat",
    source: "\\bgithub_pat_[A-Za-z0-9_]+\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "akia",
    source: "\\bAKIA[0-9A-Z]{16}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "slack",
    source: "\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "cqk",
    source: "\\bcqk_[A-Za-z0-9_-]+\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "clpair",
    source: "\\bclpair_[^\\s\"'`]+",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "clrnr",
    source: "\\bclrnr_[^\\s\"'`]+",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "aiza",
    source: "\\bAIza[0-9A-Za-z_-]{20,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
];

export function newRunnerCheckpointId(): string {
  return `ckpt_${randomBytes(6).toString("hex")}`;
}

export function newControlRequestId(): string {
  return `ctrl_${randomBytes(8).toString("hex")}`;
}

export function isSafeControlRequestId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

export function containsRunnerControlSecret(text: string): boolean {
  for (const row of RUNNER_CONTROL_SECRET_PATTERNS) {
    if (new RegExp(row.source, row.flags).test(text)) return true;
  }
  return false;
}

export function redactRunnerControlSecrets(text: string): string {
  let next = text;
  for (const row of RUNNER_CONTROL_SECRET_PATTERNS) {
    next = next.replace(new RegExp(row.source, row.flags), row.replacement);
  }
  return next;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function safeErrorText(message: string): string {
  const scrubbed = redactRunnerControlSecrets(scrubGitSecrets(message)).trim();
  const text = scrubbed || "Control failed on your computer.";
  return text.slice(0, RUNNER_CONTROL_ERROR_MAX_CHARS);
}

export function safeGitErrorToConfigRefusal(error: unknown): RunnerControlGitConfigRefusal | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (
      current instanceof SafeGitError &&
      current.pendingConfigHash &&
      current.changedSettings.length > 0
    ) {
      return {
        reason: safeErrorText(current.message),
        pendingConfigHash: current.pendingConfigHash,
        changedSettings: current.changedSettings.map((item) => ({
          key: item.key,
          before: item.before,
          after: item.after,
        })),
      };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : null;
  }
  return null;
}

export function controlErrorResult(
  requestId: string,
  message: string,
  payload?: Record<string, unknown> | null
): ControlResultRunnerEvent {
  return {
    type: "control.result",
    requestId,
    ok: false,
    error: safeErrorText(message),
    payloadJson: payload ? JSON.stringify(payload) : null,
  };
}

function buildSuccessResult(
  requestId: string,
  payload: unknown,
  meta: RunnerControlEnvelopeMeta
): ControlResultRunnerEvent {
  const encodedPayload = JSON.stringify(payload);
  const event: ControlResultRunnerEvent = {
    type: "control.result",
    requestId,
    ok: true,
    error: null,
    payloadJson: encodedPayload,
  };
  const envelopeSize = Buffer.byteLength(
    JSON.stringify({
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: meta.sessionId,
      seq: meta.seq,
      at: meta.at,
      event,
    }),
    "utf8"
  );
  if (envelopeSize > RUNNER_CONTROL_ENVELOPE_MAX_BYTES) {
    return controlErrorResult(requestId, "Result is too large to send to the console.");
  }
  return event;
}

function assertOwner(session: RunnerControlSessionView, ownerUserId: string): void {
  const caller = ownerUserId.trim();
  const bound = session.ownerUserId?.trim() ?? "";
  if (!caller || !bound || caller !== bound) {
    throw new Error("Only the thread owner may use this control.");
  }
}

export type PendingTurnCheckpoint = {
  readonly checkpointId: string;
  readonly beforeGitRef: string;
  readonly beforeHeadSha: string;
  readonly anchorRef: string;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
  readonly preexistingUntrackedPaths: readonly string[];
  readonly preexistingSymlinkPaths: readonly string[];
  readonly preexistingIgnoredPaths: readonly string[];
  readonly transcriptLengthBeforeTurn: number;
};

/**
 * Capture a real git checkpoint commit (tracked + untracked file contents via a
 * temporary GIT_INDEX_FILE) before the turn runs. Returns `null` when the thread
 * has no git repository / stored worktree record — never stores an empty checkpoint.
 */
export function beginRunnerTurnCheckpoint(
  session: RunnerControlSessionView,
  env: NodeJS.ProcessEnv,
  options?: { readonly maxUntrackedBytes?: number }
): PendingTurnCheckpoint | null {
  const record = resolveStoredWorktreeRecordOrNull({
    sessionId: session.sessionId,
    workspaceRoot: session.workspaceRoot,
    env,
  });
  if (!record) return null;

  const checkpointId = newRunnerCheckpointId();
  const transcriptLengthBeforeTurn = readThreadTranscript(session.sessionId, env).length;
  const captured = captureGitCheckpointCommit(record, {
    env,
    maxUntrackedBytes: options?.maxUntrackedBytes,
  });
  // Anchor non-HEAD checkpoint commits immediately; clean HEAD checkpoints are
  // anchored on turn finish to avoid extra git spawns before acp.prompt.
  const anchorRef =
    captured.commitHash !== captured.headSha
      ? anchorGitCheckpointRef(record, checkpointId, captured.commitHash, env)
      : "";

  rememberRunnerCheckpoint({
    sessionId: session.sessionId,
    checkpointId,
    beforeGitRef: captured.commitHash,
    beforeHeadSha: captured.headSha,
    anchorRef: anchorRef || null,
    untrackedTruncated: captured.untrackedTruncated,
    skippedPaths: captured.skippedPaths,
    preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
    preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
    preexistingIgnoredPaths: captured.preexistingIgnoredPaths,
    transcriptLengthBeforeTurn,
    at: new Date().toISOString(),
    messageId: null,
    env,
  });

  return {
    checkpointId,
    beforeGitRef: captured.commitHash,
    beforeHeadSha: captured.headSha,
    anchorRef,
    untrackedTruncated: captured.untrackedTruncated,
    skippedPaths: captured.skippedPaths,
    preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
    preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
    preexistingIgnoredPaths: captured.preexistingIgnoredPaths,
    transcriptLengthBeforeTurn,
  };
}

export function finishRunnerTurnCheckpoint(input: {
  readonly session: RunnerControlSessionView;
  readonly pending: PendingTurnCheckpoint | null;
  readonly changeCount: number;
  readonly changesTruncated: boolean;
  readonly messageId: string | null;
  readonly env: NodeJS.ProcessEnv;
}): CheckpointCreatedRunnerEvent | null {
  if (!input.pending) return null;
  const pending = input.pending;
  let anchorRef: string | null = pending.anchorRef || null;
  if (!anchorRef) {
    const record = resolveStoredWorktreeRecordOrNull({
      sessionId: input.session.sessionId,
      workspaceRoot: input.session.workspaceRoot,
      env: input.env,
    });
    if (record) {
      anchorRef = anchorGitCheckpointRef(
        record,
        pending.checkpointId,
        pending.beforeGitRef,
        input.env
      );
    }
  }
  rememberRunnerCheckpoint({
    sessionId: input.session.sessionId,
    checkpointId: pending.checkpointId,
    beforeGitRef: pending.beforeGitRef,
    beforeHeadSha: pending.beforeHeadSha,
    anchorRef,
    untrackedTruncated: pending.untrackedTruncated,
    skippedPaths: pending.skippedPaths,
    preexistingUntrackedPaths: pending.preexistingUntrackedPaths,
    preexistingSymlinkPaths: pending.preexistingSymlinkPaths,
    preexistingIgnoredPaths: pending.preexistingIgnoredPaths,
    transcriptLengthBeforeTurn: pending.transcriptLengthBeforeTurn,
    at: new Date().toISOString(),
    messageId: input.messageId,
    env: input.env,
  });
  return {
    type: "checkpoint.created",
    checkpointId: pending.checkpointId,
    messageId: input.messageId,
    changeCount: input.changeCount,
    changesTruncated: input.changesTruncated,
    ...(pending.untrackedTruncated
      ? {
          untrackedTruncated: true,
          skippedPaths: [...pending.skippedPaths],
        }
      : {}),
  };
}

async function listFiles(
  session: RunnerControlSessionView,
  command: WorkspaceFilesListControlCommand
): Promise<WorkspaceFilesListResult> {
  return browseContainedWorkspaceFiles(session.workspaceRoot, {
    dir: command.dir,
    query: command.query,
    skipNames: [".git", "node_modules"],
    limit: RUNNER_CONTROL_MAX_FILES,
  });
}

async function readFile(
  session: RunnerControlSessionView,
  rawPath: string
): Promise<{ readonly path: string; readonly content: string; readonly contentHash: string }> {
  const path = rawPath.trim();
  const info = await statContainedExistingPath(session.workspaceRoot, path);
  if (!info.isFile) throw new Error("Not a file.");
  if (info.size > RUNNER_CONTROL_FILE_MAX_BYTES) {
    throw new Error(
      `File is too large to open here. The limit is ${RUNNER_CONTROL_FILE_MAX_BYTES} bytes.`
    );
  }
  const content = await readContainedUtf8File(session.workspaceRoot, path);
  if (
    content.length > RUNNER_CONTROL_FILE_MAX_CHARS ||
    Buffer.byteLength(content, "utf8") > RUNNER_CONTROL_FILE_MAX_BYTES
  ) {
    throw new Error(
      `File is too large to open here. The limit is ${RUNNER_CONTROL_FILE_MAX_CHARS} characters.`
    );
  }
  if (containsRunnerControlSecret(content)) {
    throw new Error("This file appears to contain a secret and cannot be sent to the console.");
  }
  return { path, content, contentHash: sha256Text(content) };
}

async function writeFile(
  session: RunnerControlSessionView,
  command: WorkspaceFileWriteControlCommand
): Promise<{ readonly path: string; readonly contentHash: string }> {
  if (session.turnWorking) {
    throw new Error("Stop the turn before editing files.");
  }
  const path = command.path.trim();
  const expected = command.ifMatchContentHash.trim();
  if (!expected) {
    throw new Error(
      "ifMatchContentHash is required to save a file. Reload the file and try again."
    );
  }
  if (
    command.content.length > RUNNER_CONTROL_FILE_MAX_CHARS ||
    Buffer.byteLength(command.content, "utf8") > RUNNER_CONTROL_FILE_MAX_BYTES
  ) {
    throw new Error(
      `File is too large to edit here. The limit is ${RUNNER_CONTROL_FILE_MAX_CHARS} characters.`
    );
  }
  const info = await statContainedExistingPath(session.workspaceRoot, path);
  if (!info.isFile) throw new Error("Not a file.");
  if (info.size > RUNNER_CONTROL_FILE_MAX_BYTES) {
    throw new Error(
      `File is too large to edit here. The limit is ${RUNNER_CONTROL_FILE_MAX_BYTES} bytes.`
    );
  }
  const existing = await readContainedUtf8File(session.workspaceRoot, path);
  const currentHash = sha256Text(existing);
  if (currentHash !== expected) {
    throw new Error("This file changed since it was opened. Reload and try again.");
  }
  await writeContainedUtf8File(session.workspaceRoot, path, command.content);
  return { path, contentHash: sha256Text(command.content) };
}

function acceptGitConfig(
  session: RunnerControlSessionView,
  ownerUserId: string,
  command: GitAcceptConfigControlCommand,
  requestId: string,
  meta: RunnerControlEnvelopeMeta,
  fallbackEnv: NodeJS.ProcessEnv
): ControlResultRunnerEvent {
  const expectedConfigHash = command.expectedConfigHash.trim();
  if (!expectedConfigHash) {
    throw new Error("expectedConfigHash is required to accept git config changes.");
  }
  const env = session.env ?? fallbackEnv;
  const accepted = acceptSessionWorktreeGitConfig({
    sessionId: session.sessionId,
    ownerUserId,
    orgId: session.orgId,
    expectedConfigHash,
    env,
  });
  const startCommit = readSessionStartCommit({
    sessionId: session.sessionId,
    worktree: session.workspaceRoot,
    env,
  });
  const diff = diffSessionWorktree(session.workspaceRoot, startCommit, env, session.sessionId);
  const fullPayload: GitAcceptConfigResult = {
    acceptedKeys: accepted.acceptedKeys,
    configHash: accepted.configHash,
    ...(diff.refused ? {} : { changes: diff.changes }),
  };
  const withChanges = buildSuccessResult(requestId, fullPayload, meta);
  if (withChanges.ok) return withChanges;
  return buildSuccessResult(
    requestId,
    {
      acceptedKeys: accepted.acceptedKeys,
      configHash: accepted.configHash,
    } satisfies GitAcceptConfigResult,
    meta
  );
}

function previewCheckpoint(
  session: RunnerControlSessionView,
  checkpointId: string,
  env: NodeJS.ProcessEnv
): RunnerRewindPreviewResult {
  if (!isRunnerCheckpointId(checkpointId)) throw new Error("Invalid checkpoint id.");
  const row = getRunnerCheckpoint(session.sessionId, checkpointId, env);
  if (!row) throw new Error("Checkpoint not found on this computer.");
  const record = requireStoredWorktreeRecord({
    sessionId: session.sessionId,
    workspaceRoot: session.workspaceRoot,
    env,
  });
  return previewGitCheckpointRewind(record, {
    checkpointId: row.checkpointId,
    checkpointCommit: row.beforeGitRef,
    anchorRef: row.anchorRef,
    untrackedTruncated: row.untrackedTruncated,
    skippedPaths: row.skippedPaths,
    preexistingUntrackedPaths: row.preexistingUntrackedPaths,
    preexistingSymlinkPaths: row.preexistingSymlinkPaths,
    preexistingIgnoredPaths: row.preexistingIgnoredPaths,
    env,
  });
}

async function rewindCheckpoint(
  session: RunnerControlSessionView,
  checkpointId: string,
  env: NodeJS.ProcessEnv
): Promise<{
  readonly paths: readonly string[];
  readonly sessionReset: true;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
}> {
  if (session.turnWorking) {
    throw new Error("Stop the turn before rewinding.");
  }
  if (!isRunnerCheckpointId(checkpointId)) throw new Error("Invalid checkpoint id.");
  const row = getRunnerCheckpoint(session.sessionId, checkpointId, env);
  if (!row) throw new Error("Checkpoint not found on this computer.");
  const record = requireStoredWorktreeRecord({
    sessionId: session.sessionId,
    workspaceRoot: session.workspaceRoot,
    env,
  });

  const applied = applyGitCheckpointCommit(record, {
    checkpointId: row.checkpointId,
    checkpointCommit: row.beforeGitRef,
    beforeHeadSha: row.beforeHeadSha,
    anchorRef: row.anchorRef,
    skippedPaths: row.skippedPaths,
    preexistingUntrackedPaths: row.preexistingUntrackedPaths,
    preexistingSymlinkPaths: row.preexistingSymlinkPaths,
    preexistingIgnoredPaths: row.preexistingIgnoredPaths,
    env,
  });

  // Reset live and persisted ACP session so the next turn starts a fresh ACP
  // session with only the shortened conversation history.
  if (session.closeAcp) {
    await session.closeAcp().catch(() => undefined);
  }
  session.closeAcp = null;
  session.cancelAcp = null;
  session.acpSessionId = null;
  clearThreadAcpSessionId(session.sessionId, env);
  truncateThreadTranscript(session.sessionId, row.transcriptLengthBeforeTurn, env);

  const pruned = pruneRunnerCheckpointsFrom(session.sessionId, checkpointId, env);
  for (const removedId of pruned.removedIds) {
    deleteGitCheckpointRef(record, removedId, env);
  }
  session.lastCheckpointId = pruned.previousCheckpointId;

  const startCommit = readSessionStartCommit({
    sessionId: session.sessionId,
    worktree: session.workspaceRoot,
    env,
  });
  const afterDiff = diffSessionWorktree(session.workspaceRoot, startCommit, env, session.sessionId);
  rememberThreadChangePaths(
    session.sessionId,
    afterDiff.changes.map((change) => change.path),
    env
  );

  return {
    paths: applied.paths,
    sessionReset: true,
    untrackedTruncated: row.untrackedTruncated,
    skippedPaths: row.skippedPaths,
  };
}

function workspaceDiff(
  session: RunnerControlSessionView,
  command: WorkspaceDiffControlCommand,
  env: NodeJS.ProcessEnv
): { readonly changes: readonly RunnerGitChange[]; readonly truncated: boolean } {
  const record = requireStoredWorktreeRecord({
    sessionId: session.sessionId,
    workspaceRoot: session.workspaceRoot,
    env,
  });
  const scope = command.scope;
  const hideWhitespace = command.hideWhitespace === true;
  if (scope === "uncommitted") {
    const result = diffGitUnstaged(record, { env, hideWhitespace });
    return { changes: result.changes, truncated: result.truncated };
  }
  if (scope === "branch") {
    const result = diffGitBranch(record, { sessionId: session.sessionId, env, hideWhitespace });
    return { changes: result.changes, truncated: result.truncated };
  }
  const checkpointId = command.checkpointId?.trim() ?? session.lastCheckpointId?.trim() ?? "";
  if (!checkpointId) throw new Error("checkpointId is required for turn diff.");
  const row = getRunnerCheckpoint(session.sessionId, checkpointId, env);
  if (!row) throw new Error("Checkpoint not found on this computer.");
  const result = diffAgainstGitCheckpoint(record, row.beforeGitRef, {
    env,
    hideWhitespace,
  });
  return { changes: result.changes, truncated: result.truncated };
}

export async function handleRunnerControlInvoke(
  session: RunnerControlSessionView,
  event: ControlInvokeConsoleEvent,
  meta: RunnerControlEnvelopeMeta = {
    sessionId: session.sessionId,
    seq: 1,
    at: new Date().toISOString(),
  },
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly terminal?: RunnerTerminalController;
    readonly preview?: RunnerPreviewController;
  }
): Promise<ControlResultRunnerEvent> {
  const { requestId, ownerUserId, ttlRemainingMs, command } = event;
  try {
    // Enforce relative remaining TTL against the runner's own receive timestamp so
    // customer computer wall-clock skew never rejects valid commands.
    if (ttlRemainingMs !== undefined) {
      const nowMs = meta.nowMs ?? Date.now();
      const receivedAtMs = meta.receivedAtMs ?? nowMs;
      const localDeadlineMs = receivedAtMs + ttlRemainingMs;
      if (!Number.isFinite(ttlRemainingMs) || ttlRemainingMs <= 0 || nowMs >= localDeadlineMs) {
        return controlErrorResult(
          requestId,
          "command_expired: This request expired before your computer could run it."
        );
      }
    }
    assertOwner(session, ownerUserId);
    if (meta.handleAdditionalCommand) {
      const custom = await meta.handleAdditionalCommand(session, command, ownerUserId);
      if (custom !== undefined) {
        return buildSuccessResult(requestId, custom, meta);
      }
    }
    switch (command.kind) {
      case "workspace.files.list":
        return buildSuccessResult(requestId, await listFiles(session, command), meta);
      case "workspace.file.read":
        return buildSuccessResult(requestId, await readFile(session, command.path), meta);
      case "workspace.file.write":
        return buildSuccessResult(requestId, await writeFile(session, command), meta);
      case "git.accept_config":
        return acceptGitConfig(session, ownerUserId, command, requestId, meta, env);
      case "checkpoint.preview":
        return buildSuccessResult(
          requestId,
          previewCheckpoint(session, command.checkpointId, env),
          meta
        );
      case "checkpoint.rewind":
        return buildSuccessResult(
          requestId,
          await rewindCheckpoint(session, command.checkpointId, env),
          meta
        );
      case "workspace.diff":
        return buildSuccessResult(requestId, workspaceDiff(session, command, env), meta);
      case "pull_request.prepare":
        if (session.turnWorking) {
          throw new Error("Stop the turn before preparing a pull request.");
        }
        return buildSuccessResult(
          requestId,
          prepareWorktreePullRequest({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            branch: command.branch,
            commitMessage: command.commitMessage,
            baseBranch: command.baseBranch ?? null,
            expectedRepository: command.expectedRepository ?? null,
            env,
          }),
          meta
        );
      case "pull_request.push":
        if (session.turnWorking) {
          throw new Error("Stop the turn before pushing a pull request.");
        }
        return buildSuccessResult(
          requestId,
          pushWorktreeBranch({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            branch: command.branch,
            commitHash: command.commitHash,
            treeHash: command.treeHash,
            baseBranch: command.baseBranch ?? null,
            expectedRepository: command.expectedRepository ?? null,
            expectedFiles: command.expectedFiles,
            expectedSkippedSymlinks: command.expectedSkippedSymlinks,
            env,
          }),
          meta
        );
      case "terminal.open": {
        if (!options?.terminal) {
          return controlErrorResult(requestId, "Terminal is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          options.terminal.open({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            cols: command.cols,
            rows: command.rows,
          }),
          meta
        );
      }
      case "terminal.input": {
        if (!options?.terminal) {
          return controlErrorResult(requestId, "Terminal is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          options.terminal.input({
            sessionId: session.sessionId,
            data: command.data,
          }),
          meta
        );
      }
      case "terminal.resize": {
        if (!options?.terminal) {
          return controlErrorResult(requestId, "Terminal is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          options.terminal.resize({
            sessionId: session.sessionId,
            cols: command.cols,
            rows: command.rows,
          }),
          meta
        );
      }
      case "terminal.close": {
        if (!options?.terminal) {
          return controlErrorResult(requestId, "Terminal is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          options.terminal.close({
            sessionId: session.sessionId,
            reason: command.reason,
          }),
          meta
        );
      }
      case "preview.status": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          await options.preview.status({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            requestFrame: command.requestFrame,
          }),
          meta
        );
      }
      case "preview.start": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          await options.preview.start({
            orgId: session.orgId ?? "default",
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            viewportWidth: command.viewportWidth,
            viewportHeight: command.viewportHeight,
          }),
          meta
        );
      }
      case "preview.dev_server.start": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        const expectedCommandHash = command.expectedCommandHash?.trim() ?? "";
        if (!expectedCommandHash) {
          return controlErrorResult(
            requestId,
            "command_hash_required: expectedCommandHash is required to start the dev server."
          );
        }
        return buildSuccessResult(
          requestId,
          await options.preview.startDevServer({
            orgId: session.orgId ?? "default",
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            command: command.command,
            expectedCommandHash,
          }),
          meta
        );
      }
      case "preview.navigate": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          await options.preview.navigate({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            url: command.url,
            port: command.port,
          }),
          meta
        );
      }
      case "preview.input": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          await options.preview.input({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            input: command.input,
          }),
          meta
        );
      }
      case "preview.resize": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          await options.preview.resize({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            width: command.width,
            height: command.height,
          }),
          meta
        );
      }
      case "preview.capture": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          await options.preview.capture({
            sessionId: session.sessionId,
            workspaceRoot: session.workspaceRoot,
            x: command.x,
            y: command.y,
            frameWidth: command.frameWidth,
            frameHeight: command.frameHeight,
          }),
          meta
        );
      }
      case "preview.close": {
        if (!options?.preview) {
          return controlErrorResult(requestId, "Preview browser is not enabled on this runner.");
        }
        return buildSuccessResult(
          requestId,
          await options.preview.close({
            sessionId: session.sessionId,
            target: command.target,
            reason: command.reason,
          }),
          meta
        );
      }
      default:
        return controlErrorResult(requestId, "Unsupported control command.");
    }
  } catch (error) {
    const refusal = safeGitErrorToConfigRefusal(error);
    if (refusal) {
      meta.onGitConfigRefused?.(refusal);
      return controlErrorResult(requestId, refusal.reason, {
        gitConfigRefused: refusal,
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    return controlErrorResult(requestId, message);
  }
}
