/**
 * Folders a paired computer may open for a coding agent.
 * The customer's own checkout is never the working folder.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

export class CustomerWorkspaceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CustomerWorkspaceError";
    this.code = code;
  }
}

export function runnerHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CLAWQL_HOME?.trim();
  if (override) return resolve(override);
  return resolve(homedir(), ".ClawQL");
}

function secretRoots(env: NodeJS.ProcessEnv): string[] {
  const home = homedir();
  return [runnerHome(env), resolve(home, ".ssh"), resolve(home, ".aws"), resolve(home, ".config")];
}

function isInside(parent: string, child: string): boolean {
  const root = parent.endsWith(sep) ? parent : parent + sep;
  return child === parent || child.startsWith(root);
}

/**
 * Refuse home itself, /, a folder that contains home, and anything inside
 * ~/.ClawQL, ~/.ssh, ~/.aws, or ~/.config. A project under home stays allowed.
 */
export function assertProjectFolderAllowed(
  folder: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const resolved = resolve(folder);
  if (!existsSync(resolved)) {
    throw new CustomerWorkspaceError("project_missing", "That folder does not exist.");
  }
  const real = realpathSync(resolved);
  const refused =
    "That folder cannot be a project. Choose a project folder, not your home folder or a secrets folder.";
  const homeResolved = resolve(homedir());
  let home = homeResolved;
  try {
    home = realpathSync(homeResolved);
  } catch {
    // Home may be missing in a stripped environment; the resolved path still applies.
  }
  if (real === home || real === resolve("/") || isInside(real, home)) {
    throw new CustomerWorkspaceError("project_refused", refused);
  }
  for (const blocked of secretRoots(env)) {
    if (real === blocked || isInside(blocked, real)) {
      throw new CustomerWorkspaceError("project_refused", refused);
    }
  }
  return real;
}

export function projectDisplayName(folder: string): string {
  return basename(folder) || "project";
}

function shortSessionId(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12);
  return cleaned || "session";
}

/**
 * Create a git worktree for this session. The customer's branch and uncommitted
 * files stay where they are.
 */
export function ensureProjectWorktree(input: {
  readonly projectFolder: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const env = input.env ?? process.env;
  const folder = assertProjectFolderAllowed(input.projectFolder, env);
  try {
    execFileSync("git", ["-C", folder, "rev-parse", "--is-inside-work-tree"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new CustomerWorkspaceError(
      "project_not_git",
      "That project is not a git repository. The runner works only in a git worktree."
    );
  }
  const sessionId = input.sessionId.trim();
  if (
    !sessionId ||
    sessionId.includes("/") ||
    sessionId.includes("..") ||
    sessionId.includes("\\")
  ) {
    throw new CustomerWorkspaceError("session_id", "Session id must be a single path segment.");
  }
  const worktree = join(runnerHome(env), "worktrees", sessionId);
  mkdirSync(join(runnerHome(env), "worktrees"), { recursive: true, mode: 0o700 });
  if (existsSync(worktree)) {
    const existing = readSessionWorktrees(env).find((row) => row.sessionId === sessionId);
    if (!existing?.startCommit) {
      rememberSessionWorktree({
        sessionId,
        projectFolder: folder,
        worktree,
        startCommit: gitHead(worktree),
        env,
      });
    }
    return worktree;
  }
  const branch = `ontologiql/${shortSessionId(sessionId)}`;
  execFileSync("git", ["-C", folder, "worktree", "add", "-b", branch, worktree], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  rememberSessionWorktree({
    sessionId,
    projectFolder: folder,
    worktree,
    startCommit: gitHead(worktree),
    env,
  });
  return worktree;
}

function gitHead(cwd: string): string | null {
  try {
    return execFileSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-C",
        cwd,
        "rev-parse",
        "HEAD",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
  } catch {
    return null;
  }
}

export type SessionWorktreeRecord = {
  readonly sessionId: string;
  readonly projectFolder: string | null;
  readonly worktree: string;
  readonly startCommit?: string | null;
  readonly orgId?: string | null;
  readonly ownerUserId?: string | null;
};

function sessionWorktreePath(env: NodeJS.ProcessEnv): string {
  return join(runnerHome(env), "runner", "session-worktrees.json");
}

function readSessionWorktrees(env: NodeJS.ProcessEnv): SessionWorktreeRecord[] {
  const path = sessionWorktreePath(env);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { sessions?: SessionWorktreeRecord[] };
    return Array.isArray(parsed.sessions) ? parsed.sessions : [];
  } catch {
    return [];
  }
}

function writeSessionWorktrees(
  rows: readonly SessionWorktreeRecord[],
  env: NodeJS.ProcessEnv
): void {
  mkdirSync(join(runnerHome(env), "runner"), { recursive: true, mode: 0o700 });
  writeFileSync(sessionWorktreePath(env), `${JSON.stringify({ sessions: rows }, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function rememberSessionWorktree(input: {
  readonly sessionId: string;
  readonly projectFolder: string | null;
  readonly worktree: string;
  readonly startCommit?: string | null;
  readonly orgId?: string | null;
  readonly ownerUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const env = input.env ?? process.env;
  const previous = readSessionWorktrees(env).find((row) => row.sessionId === input.sessionId);
  const next = readSessionWorktrees(env).filter((row) => row.sessionId !== input.sessionId);
  next.push({
    sessionId: input.sessionId,
    projectFolder: input.projectFolder,
    worktree: input.worktree,
    startCommit: input.startCommit ?? previous?.startCommit ?? gitHead(input.worktree),
    orgId: input.orgId?.trim() || previous?.orgId || null,
    ownerUserId: input.ownerUserId?.trim() || previous?.ownerUserId || null,
  });
  writeSessionWorktrees(next, env);
}

export function readSessionWorktreeRecord(input: {
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): SessionWorktreeRecord | null {
  const env = input.env ?? process.env;
  const id = input.sessionId.trim();
  if (!id) return null;
  return readSessionWorktrees(env).find((item) => item.sessionId === id) ?? null;
}

export function readSessionStartCommit(input: {
  readonly sessionId?: string;
  readonly worktree?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string | null {
  const env = input.env ?? process.env;
  const rows = readSessionWorktrees(env);
  const row = input.sessionId
    ? rows.find((item) => item.sessionId === input.sessionId)
    : rows.find((item) => item.worktree === input.worktree);
  return row?.startCommit?.trim() || null;
}

function gitSafe(args: readonly string[]): void {
  execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Remove this thread's worktree and empty session folder. Never touches the
 * customer's own checkout besides dropping the extra git worktree registration.
 */
export function removeSessionWorktree(input: {
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly removed: boolean; readonly detail: string | null } {
  const env = input.env ?? process.env;
  const sessionId = input.sessionId.trim();
  if (
    !sessionId ||
    sessionId.includes("/") ||
    sessionId.includes("..") ||
    sessionId.includes("\\")
  ) {
    return { removed: false, detail: "Session id must be a single path segment." };
  }
  const record = readSessionWorktrees(env).find((row) => row.sessionId === sessionId);
  const worktree = record?.worktree ?? join(runnerHome(env), "worktrees", sessionId);
  const home = runnerHome(env);
  if (!worktree.startsWith(home)) {
    return { removed: false, detail: "Worktree path is outside the runner home." };
  }
  try {
    if (record?.projectFolder && existsSync(record.projectFolder) && existsSync(worktree)) {
      try {
        gitSafe(["-C", record.projectFolder, "worktree", "remove", "--force", worktree]);
      } catch {
        rmSync(worktree, { recursive: true, force: true });
        try {
          gitSafe(["-C", record.projectFolder, "worktree", "prune"]);
        } catch {
          // The customer's checkout stays as it is if prune cannot run.
        }
      }
    } else if (existsSync(worktree)) {
      rmSync(worktree, { recursive: true, force: true });
    }
    writeSessionWorktrees(
      readSessionWorktrees(env).filter((row) => row.sessionId !== sessionId),
      env
    );
    if (existsSync(worktree)) {
      return { removed: false, detail: "The folder could not be removed." };
    }
    return { removed: true, detail: null };
  } catch (error) {
    return {
      removed: false,
      detail: error instanceof Error ? error.message : "The folder could not be removed.",
    };
  }
}
