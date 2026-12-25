/**
 * Folders a paired computer may open for a coding agent.
 * The customer's own checkout is never the working folder.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { runGitBeforeAgent, type SafeGitRecord } from "./safe-git.js";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Effect } from "effect";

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

function assertSessionId(sessionId: string): string {
  const id = sessionId.trim();
  if (!id || id.includes("/") || id.includes("..") || id.includes("\\")) {
    throw new CustomerWorkspaceError("session_id", "Session id must be a single path segment.");
  }
  return id;
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function worktreeRecordPath(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(runnerHome(env), "runner", "records", `${assertSessionId(sessionId)}.json`);
}

export function saveWorktreeRecord(
  sessionId: string,
  record: SafeGitRecord,
  env: NodeJS.ProcessEnv = process.env
): void {
  const dir = join(runnerHome(env), "runner", "records");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(worktreeRecordPath(sessionId, env), `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function loadStoredWorktreeRecord(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): SafeGitRecord {
  const path = worktreeRecordPath(sessionId, env);
  if (!existsSync(path)) {
    throw new CustomerWorkspaceError(
      "sandbox_record",
      "The runner has no saved worktree record for this thread."
    );
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SafeGitRecord>;
  if (
    !parsed.workTree ||
    !parsed.gitDir ||
    !parsed.commonDir ||
    parsed.gitFile == null ||
    parsed.commonDirFile == null ||
    parsed.gitDirFile == null
  ) {
    throw new CustomerWorkspaceError(
      "sandbox_record",
      "The runner has no saved worktree record for this thread."
    );
  }
  return {
    workTree: parsed.workTree,
    gitDir: parsed.gitDir,
    commonDir: parsed.commonDir,
    gitFile: parsed.gitFile,
    commonDirFile: parsed.commonDirFile,
    gitDirFile: parsed.gitDirFile,
  };
}

export const loadStoredWorktreeRecordEffect = (
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<SafeGitRecord, CustomerWorkspaceError> =>
  Effect.try({
    try: () => loadStoredWorktreeRecord(sessionId, env),
    catch: (error) =>
      error instanceof CustomerWorkspaceError
        ? error
        : new CustomerWorkspaceError(
            "sandbox_record",
            "The runner has no saved worktree record for this thread."
          ),
  });

/** Compare live git pointer files with the copy saved when the worktree was made. */
export function assertWorktreeMatchesStoredRecord(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): SafeGitRecord {
  const stored = loadStoredWorktreeRecord(sessionId, env);
  let live: SafeGitRecord;
  try {
    live = readWorktreeRecord(stored.workTree);
  } catch {
    throw new CustomerWorkspaceError(
      "sandbox_record",
      "The worktree git files are not the ones the runner saved."
    );
  }
  if (
    live.gitFile !== stored.gitFile ||
    live.commonDirFile !== stored.commonDirFile ||
    live.gitDirFile !== stored.gitDirFile ||
    live.gitDir !== stored.gitDir ||
    live.commonDir !== stored.commonDir
  ) {
    throw new CustomerWorkspaceError(
      "sandbox_record",
      "The worktree git files are not the ones the runner saved."
    );
  }
  return stored;
}

export function sessionThreadTempDir(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const id = assertSessionId(sessionId);
  const root = realPath(env.TMPDIR?.trim() || tmpdir());
  const dir = join(root, "ontologiql-runner", id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realPath(dir);
}

export function sessionNpmCacheDir(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const dir = join(sessionThreadTempDir(sessionId, env), "npm-cache");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realPath(dir);
}

function persistRecord(sessionId: string, worktree: string, env: NodeJS.ProcessEnv): void {
  saveWorktreeRecord(sessionId, readWorktreeRecord(worktree), env);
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
    runGitBeforeAgent(folder, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    throw new CustomerWorkspaceError(
      "project_not_git",
      "That project is not a git repository. The runner works only in a git worktree."
    );
  }
  const sessionId = assertSessionId(input.sessionId);
  const worktree = join(runnerHome(env), "worktrees", sessionId);
  mkdirSync(join(runnerHome(env), "worktrees"), { recursive: true, mode: 0o700 });
  if (existsSync(worktree)) {
    if (!existsSync(worktreeRecordPath(sessionId, env))) persistRecord(sessionId, worktree, env);
    return worktree;
  }
  const branch = `ontologiql/${shortSessionId(sessionId)}`;
  mkdirSync(join(folder, ".git", "refs", "heads", "ontologiql"), { recursive: true });
  mkdirSync(join(folder, ".git", "logs", "refs", "heads", "ontologiql"), { recursive: true });
  runGitBeforeAgent(folder, ["worktree", "add", "-b", branch, worktree]);
  persistRecord(sessionId, worktree, env);
  return worktree;
}

/**
 * A thread without a project gets a repository the runner creates. Git data
 * stays outside the work folder.
 */
export function ensureStandaloneSessionRepo(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly worktree: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const env = input.env ?? process.env;
  const sessionId = assertSessionId(input.sessionId);
  const worktree = input.worktree;
  if (existsSync(join(worktree, ".git")) && existsSync(worktreeRecordPath(sessionId, env))) {
    return worktree;
  }
  const repo = join(runnerHome(env), "session-repos", sessionId);
  mkdirSync(repo, { recursive: true, mode: 0o700 });
  if (!existsSync(join(repo, ".git"))) {
    runGitBeforeAgent(repo, ["init"]);
    runGitBeforeAgent(repo, ["config", "user.email", "runner@ontologiql.local"]);
    runGitBeforeAgent(repo, ["config", "user.name", "Ontologiql runner"]);
    writeFileSync(join(repo, "README.md"), "thread\n");
    runGitBeforeAgent(repo, ["add", "README.md"]);
    runGitBeforeAgent(repo, ["commit", "-m", "init"]);
  }
  mkdirSync(join(repo, ".git", "refs", "heads", "ontologiql"), { recursive: true });
  mkdirSync(join(repo, ".git", "logs", "refs", "heads", "ontologiql"), { recursive: true });
  if (existsSync(worktree) && !existsSync(join(worktree, ".git"))) {
    throw new CustomerWorkspaceError(
      "worktree_incomplete",
      "The thread work folder is missing its .git file. The runner will not delete that folder."
    );
  }
  if (!existsSync(worktree)) {
    mkdirSync(dirname(worktree), { recursive: true, mode: 0o700 });
    const branch = `ontologiql/${shortSessionId(sessionId)}`;
    runGitBeforeAgent(repo, ["worktree", "add", "-b", branch, worktree]);
  }
  persistRecord(sessionId, worktree, env);
  return worktree;
}

export function readWorktreeRecord(worktree: string): SafeGitRecord {
  const gitFile = readFileSync(join(worktree, ".git"), "utf8");
  const match = /^gitdir:\s*(.+)\s*$/m.exec(gitFile);
  if (!match?.[1]) {
    throw new CustomerWorkspaceError("gitdir", "The worktree .git file is not a gitdir pointer.");
  }
  const gitDir = match[1].trim();
  const commonDirFile = readFileSync(join(gitDir, "commondir"), "utf8");
  const gitDirFile = readFileSync(join(gitDir, "gitdir"), "utf8");
  const commonDir = realpathSync(join(gitDir, commonDirFile.trim()));
  return { workTree: worktree, gitDir, commonDir, gitFile, commonDirFile, gitDirFile };
}

export function otherSessionWorkDirs(home: string, sessionId: string): string[] {
  const root = join(home, "worktrees");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => name !== sessionId)
    .map((name) => join(root, name));
}
