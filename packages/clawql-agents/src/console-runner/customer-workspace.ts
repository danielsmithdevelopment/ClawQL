/**
 * Folders a paired computer may open for a coding agent.
 * The customer's own checkout is never the working folder.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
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
  if (existsSync(worktree)) return worktree;
  const branch = `ontologiql/${shortSessionId(sessionId)}`;
  execFileSync("git", ["-C", folder, "worktree", "add", "-b", branch, worktree], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return worktree;
}
