/**
 * T42 runner control handlers for workspace files (list, read, write).
 *
 * Uses T04's `contained-path.ts` inside the session worktree, enforces strict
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
import { SafeGitError } from "./safe-git.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_CONTROL_ENVELOPE_MAX_BYTES,
  RUNNER_CONTROL_ERROR_MAX_CHARS,
  RUNNER_CONTROL_FILE_MAX_BYTES,
  RUNNER_CONTROL_FILE_MAX_CHARS,
  RUNNER_CONTROL_MAX_FILES,
  type ControlInvokeConsoleEvent,
  type ControlResultRunnerEvent,
  type GitAcceptConfigControlCommand,
  type GitChangedSetting,
  type RunnerControlCommand,
  type WorkspaceFileWriteControlCommand,
  type WorkspaceFilesListControlCommand,
  type WorkspaceFilesListResult,
} from "./session-protocol.js";
import { diffSessionWorktree, type RunnerWorktreeChange } from "./worktree-diff.js";

export type RunnerControlSessionView = {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly ownerUserId: string | null;
  readonly turnWorking: boolean;
  readonly orgId?: string;
  readonly env?: NodeJS.ProcessEnv;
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
  const scrubbed = redactRunnerControlSecrets(message).trim();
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
  meta: RunnerControlEnvelopeMeta
): ControlResultRunnerEvent {
  const expectedConfigHash = command.expectedConfigHash.trim();
  if (!expectedConfigHash) {
    throw new Error("expectedConfigHash is required to accept git config changes.");
  }
  const env = session.env ?? process.env;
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

export async function handleRunnerControlInvoke(
  session: RunnerControlSessionView,
  event: ControlInvokeConsoleEvent,
  meta: RunnerControlEnvelopeMeta = {
    sessionId: session.sessionId,
    seq: 1,
    at: new Date().toISOString(),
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
        return acceptGitConfig(session, ownerUserId, command, requestId, meta);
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
