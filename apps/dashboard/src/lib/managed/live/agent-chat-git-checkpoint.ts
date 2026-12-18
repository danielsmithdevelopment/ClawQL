/**
 * Git before-state for Cloud Agent Chat checkpoints (launch gap L2 / Track C3).
 *
 * When the session workspace is a git repo, capture an anonymous stash object
 * (or HEAD when clean) at turn start and restore with `git restore` — not
 * `reset --hard` — so tracked files survive the ≤200-file walk cap.
 * Untracked turn additions stay scoped to checkpoint-recorded added/renamed paths.
 *
 * Git ops run only inside the already-asserted session workspace path (ADR 0020).
 */
import { execFile } from "node:child_process";
import { access, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { Effect } from "effect";

import { isSafeWorkspaceRelativePath } from "@/lib/managed/live/agent-chat-workspace";

const execFileAsync = promisify(execFile);

/** Object name from `git rev-parse` / `git stash create` (40 or 64 hex). */
const GIT_OBJECT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function gitBin(env: NodeJS.ProcessEnv | undefined): string {
  return env?.CLAWQL_AGENT_CHAT_GIT_BIN?.trim() || "git";
}

async function runGit(
  env: NodeJS.ProcessEnv | undefined,
  cwd: string,
  args: readonly string[]
): Promise<{ stdout: string; stderr: string }> {
  const bin = gitBin(env);
  try {
    return await execFileAsync(bin, [...args], {
      cwd,
      env: env ?? process.env,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 60_000,
    });
  } catch (cause) {
    const err = cause as { stdout?: string; stderr?: string; message?: string };
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
    throw new Error(detail || `git ${args.join(" ")} failed`);
  }
}

export async function workspaceHasGitDir(root: string): Promise<boolean> {
  try {
    await access(join(root, ".git"));
    return true;
  } catch {
    return false;
  }
}

export function isSafeGitObjectName(ref: string): boolean {
  return GIT_OBJECT_NAME.test(ref.trim());
}

/**
 * Capture a git object that represents the tracked worktree (+ index) before a turn.
 * Prefers `git stash create` so dirty tracked edits are included without mutating
 * the worktree; falls back to `HEAD` when the tree matches the index/HEAD.
 * Returns null when `.git` is missing or there is no resolvable HEAD yet.
 */
export async function captureGitBeforeRef(
  root: string,
  env?: NodeJS.ProcessEnv
): Promise<string | null> {
  if (!(await workspaceHasGitDir(root))) return null;
  try {
    const stash = (await runGit(env, root, ["stash", "create"])).stdout.trim();
    if (stash && isSafeGitObjectName(stash)) return stash;
    const head = (await runGit(env, root, ["rev-parse", "HEAD"])).stdout.trim();
    if (head && isSafeGitObjectName(head)) return head;
    return null;
  } catch {
    return null;
  }
}

export const captureGitBeforeRefEffect = (
  root: string,
  env?: NodeJS.ProcessEnv
): Effect.Effect<string | null, never> =>
  Effect.promise(() => captureGitBeforeRef(root, env));

export type ApplyGitBeforeRefResult = {
  readonly restoredTracked: boolean;
  readonly removed: number;
  readonly droppedUnsafe: number;
  readonly mode: "git_restore";
};

/**
 * Restore tracked files from a captured object via
 * `git restore --source=<ref> --worktree --staged .`, then unlink only
 * checkpoint-recorded additions / rename targets (never a blind clean).
 */
export async function applyGitBeforeRef(
  root: string,
  beforeGitRef: string,
  options: {
    readonly removeOnly?: ReadonlySet<string> | readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Promise<ApplyGitBeforeRefResult> {
  const ref = beforeGitRef.trim();
  if (!isSafeGitObjectName(ref)) {
    throw new Error("Checkpoint git ref is not a safe object name.");
  }
  if (!(await workspaceHasGitDir(root))) {
    throw new Error("Workspace is not a git repository; cannot restore from beforeGitRef.");
  }

  await runGit(options.env, root, [
    "restore",
    `--source=${ref}`,
    "--worktree",
    "--staged",
    ".",
  ]);

  const removeOnly = options.removeOnly
    ? options.removeOnly instanceof Set
      ? options.removeOnly
      : new Set(options.removeOnly)
    : null;
  let removed = 0;
  let droppedUnsafe = 0;
  if (removeOnly) {
    for (const path of removeOnly) {
      if (!isSafeWorkspaceRelativePath(path, root)) {
        droppedUnsafe += 1;
        continue;
      }
      try {
        await unlink(join(root, path));
        removed += 1;
      } catch {
        // Already gone or never created.
      }
    }
  }

  return {
    restoredTracked: true,
    removed,
    droppedUnsafe,
    mode: "git_restore",
  };
}
