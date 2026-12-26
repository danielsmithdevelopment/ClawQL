/**
 * The only git entry the runner uses.
 * Git dir, common dir, and work tree come from the runner record, never from a search.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SafeGitRecord = {
  readonly workTree: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly gitFile: string;
  readonly commonDirFile: string;
  readonly gitDirFile: string;
};

export class SafeGitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeGitError";
  }
}

const SAFE_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "diff.external=",
];

export function readGitPointerFiles(record: SafeGitRecord): void {
  const gitFile = join(record.workTree, ".git");
  if (!existsSync(gitFile) || readFileSync(gitFile, "utf8") !== record.gitFile) {
    throw new SafeGitError("The worktree .git file is not the one the runner wrote.");
  }
  const common = join(record.gitDir, "commondir");
  if (!existsSync(common) || readFileSync(common, "utf8") !== record.commonDirFile) {
    throw new SafeGitError("The worktree commondir is not the one the runner wrote.");
  }
  const gitdir = join(record.gitDir, "gitdir");
  if (!existsSync(gitdir) || readFileSync(gitdir, "utf8") !== record.gitDirFile) {
    throw new SafeGitError("The worktree gitdir is not the one the runner wrote.");
  }
}

export function runSafeGit(
  record: SafeGitRecord,
  args: readonly string[],
  options?: { readonly allowOutsideSandbox?: boolean; readonly maxBuffer?: number }
): string {
  if (!options?.allowOutsideSandbox) readGitPointerFiles(record);
  return execFileSync("git", [...SAFE_ARGS, ...args], {
    cwd: record.workTree,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_DIR: record.gitDir,
      GIT_COMMON_DIR: record.commonDir,
      GIT_WORK_TREE: record.workTree,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "commit.gpgsign",
      GIT_CONFIG_VALUE_0: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: options?.maxBuffer,
  });
}

/** Create the worktree before any agent starts. This is the one git step outside the sandbox. */
export function runGitBeforeAgent(
  cwd: string,
  args: readonly string[],
  options?: { readonly maxBuffer?: number }
): string {
  return execFileSync("git", ["-C", cwd, ...SAFE_ARGS, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: options?.maxBuffer,
  });
}

/** Git env the sandboxed agent needs because the profile blocks reading the worktree `.git` file. */
export function agentGitEnv(record: SafeGitRecord): NodeJS.ProcessEnv {
  return {
    GIT_DIR: record.gitDir,
    GIT_COMMON_DIR: record.commonDir,
    GIT_WORK_TREE: record.workTree,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
  };
}
