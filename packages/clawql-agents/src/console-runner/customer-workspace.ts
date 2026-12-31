/**
 * Folders a paired computer may open for a coding agent.
 * The customer's own checkout is never the working folder.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Effect } from "effect";

import {
  acceptWorktreeGitConfig,
  isValidSafeGitConfigSnapshot,
  readLocalGitConfigSnapshot,
  runGitBeforeAgent,
  SafeGitError,
  verifyWorktreeGitConfigUnchanged,
  type SafeGitRecord,
  type VerifyWorktreeGitConfigOptions,
} from "./safe-git.js";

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

/** The agent works in a git worktree, so a folder without git cannot be a project. */
export function assertProjectIsGitRepository(folder: string): void {
  try {
    runGitBeforeAgent(folder, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    throw new CustomerWorkspaceError(
      "project_not_git",
      "That project is not a git repository. The runner works only in a git worktree."
    );
  }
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

export function worktreeRecordPath(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(runnerHome(env), "runner", "records", `${assertSessionId(sessionId)}.json`);
}

/** Private repository that holds this thread's rewind checkpoints. See `checkpoint-store.ts`. */
export function checkpointStoreDir(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(runnerHome(env), "runner", "checkpoint-stores", `${assertSessionId(sessionId)}.git`);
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
  let parsed: Partial<SafeGitRecord>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SafeGitRecord>;
  } catch {
    throw new CustomerWorkspaceError(
      "sandbox_record",
      "The runner has no saved worktree record for this thread."
    );
  }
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
  if (!isValidSafeGitConfigSnapshot(parsed.gitConfigSnapshot)) {
    throw new SafeGitError(
      "Refused git outside the sandbox: stored git config snapshot is missing or invalid."
    );
  }
  return {
    workTree: parsed.workTree,
    gitDir: parsed.gitDir,
    commonDir: parsed.commonDir,
    gitFile: parsed.gitFile,
    commonDirFile: parsed.commonDirFile,
    gitDirFile: parsed.gitDirFile,
    gitConfigSnapshot: parsed.gitConfigSnapshot,
  };
}

export const loadStoredWorktreeRecordEffect = (
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<SafeGitRecord, CustomerWorkspaceError | SafeGitError> =>
  Effect.try({
    try: () => loadStoredWorktreeRecord(sessionId, env),
    catch: (error) =>
      error instanceof CustomerWorkspaceError || error instanceof SafeGitError
        ? error
        : new CustomerWorkspaceError(
            "sandbox_record",
            "The runner has no saved worktree record for this thread."
          ),
  });

export function readWorktreeRecord(worktree: string): SafeGitRecord {
  const gitFilePath = join(worktree, ".git");
  if (!existsSync(gitFilePath) || !lstatSync(gitFilePath).isFile()) {
    throw new CustomerWorkspaceError("gitdir", "The worktree .git file is not a gitdir pointer.");
  }
  const gitFile = readFileSync(gitFilePath, "utf8");
  const match = /^gitdir:\s*(.+)\s*$/m.exec(gitFile);
  if (!match?.[1]) {
    throw new CustomerWorkspaceError("gitdir", "The worktree .git file is not a gitdir pointer.");
  }
  const gitDir = resolve(worktree, match[1].trim());
  const commonDirFile = readFileSync(join(gitDir, "commondir"), "utf8");
  const gitDirFile = readFileSync(join(gitDir, "gitdir"), "utf8");
  const commonDir = realpathSync(resolve(gitDir, commonDirFile.trim()));
  const gitConfigSnapshot = readLocalGitConfigSnapshot({ workTree: worktree, gitDir, commonDir });
  return {
    workTree: worktree,
    gitDir,
    commonDir,
    gitFile,
    commonDirFile,
    gitDirFile,
    gitConfigSnapshot,
  };
}

/** Compare live git pointer files and local git config with the copy saved when the thread started. */
export function assertWorktreeMatchesStoredRecord(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: VerifyWorktreeGitConfigOptions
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
  verifyWorktreeGitConfigUnchanged(stored, options);
  return stored;
}

/**
 * Explicitly accept the current local/worktree git config for a thread and
 * persist the refreshed snapshot. Enforces strict thread-owner verification
 * (and org match when provided) and verifies worktree pointer files first.
 */
export function acceptSessionWorktreeGitConfig(input: {
  readonly sessionId: string;
  readonly ownerUserId: string;
  readonly orgId?: string;
  readonly expectedConfigHash?: string;
  readonly env?: NodeJS.ProcessEnv;
}): {
  readonly record: SafeGitRecord;
  readonly acceptedKeys: readonly string[];
  readonly configHash: string;
} {
  const env = input.env ?? process.env;
  const sessionId = assertSessionId(input.sessionId);
  const callerOwner = input.ownerUserId.trim();
  if (!callerOwner) {
    throw new CustomerWorkspaceError(
      "owner_required",
      "Only the thread owner may accept git config changes."
    );
  }
  const sessionRow = readSessionWorktreeRecord({ sessionId, env });
  const storedOwner = sessionRow?.ownerUserId?.trim() || "";
  if (!storedOwner) {
    throw new CustomerWorkspaceError(
      "owner_required",
      "This thread has no recorded owner; git config changes cannot be accepted."
    );
  }
  if (storedOwner !== callerOwner) {
    throw new CustomerWorkspaceError(
      "owner_mismatch",
      "Only the thread owner may accept git config changes."
    );
  }
  const callerOrg = input.orgId?.trim() || "";
  const storedOrg = sessionRow?.orgId?.trim() || "";
  if (callerOrg && storedOrg && callerOrg !== storedOrg) {
    throw new CustomerWorkspaceError("org_mismatch", "Runner org does not match this thread.");
  }
  const stored = loadStoredWorktreeRecord(sessionId, env);
  const accepted = acceptWorktreeGitConfig(stored, {
    expectedConfigHash: input.expectedConfigHash,
  });
  saveWorktreeRecord(sessionId, accepted.record, env);
  return accepted;
}

function persistRecord(sessionId: string, worktree: string, env: NodeJS.ProcessEnv): void {
  saveWorktreeRecord(sessionId, readWorktreeRecord(worktree), env);
}

function ensureStoredWorktreeRecordIfWorktree(
  sessionId: string,
  worktree: string,
  env: NodeJS.ProcessEnv
): void {
  let id: string;
  try {
    id = assertSessionId(sessionId);
  } catch {
    return;
  }
  if (existsSync(worktreeRecordPath(id, env))) return;
  const gitFilePath = join(worktree, ".git");
  try {
    if (!existsSync(gitFilePath) || !lstatSync(gitFilePath).isFile()) return;
  } catch {
    return;
  }
  persistRecord(id, worktree, env);
}

/**
 * Create a git worktree for this session. The customer's branch and uncommitted
 * files stay where they are.
 */
export function ensureProjectWorktree(input: {
  readonly projectFolder: string;
  readonly sessionId: string;
  readonly orgId?: string | null;
  readonly ownerUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const env = input.env ?? process.env;
  const folder = assertProjectFolderAllowed(input.projectFolder, env);
  assertProjectIsGitRepository(folder);
  const sessionId = assertSessionId(input.sessionId);
  const worktree = join(runnerHome(env), "worktrees", sessionId);
  mkdirSync(join(runnerHome(env), "worktrees"), { recursive: true, mode: 0o700 });
  if (existsSync(worktree)) {
    if (!existsSync(worktreeRecordPath(sessionId, env))) persistRecord(sessionId, worktree, env);
    const existing = readSessionWorktrees(env).find((row) => row.sessionId === sessionId);
    if (!existing?.startCommit || input.orgId || input.ownerUserId) {
      rememberSessionWorktree({
        sessionId,
        projectFolder: folder,
        worktree,
        startCommit: existing?.startCommit ?? gitHead(worktree),
        orgId: input.orgId,
        ownerUserId: input.ownerUserId,
        env,
      });
    }
    return worktree;
  }
  const branch = `ontologiql/${shortSessionId(sessionId)}`;
  runGitBeforeAgent(folder, ["worktree", "add", "-b", branch, worktree]);
  persistRecord(sessionId, worktree, env);
  rememberSessionWorktree({
    sessionId,
    projectFolder: folder,
    worktree,
    startCommit: gitHead(worktree),
    ownedBranches: [branch],
    orgId: input.orgId,
    ownerUserId: input.ownerUserId,
    env,
  });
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
    const existing = readSessionWorktrees(env).find((row) => row.sessionId === sessionId);
    if (!existing?.startCommit) {
      rememberSessionWorktree({
        sessionId,
        projectFolder: null,
        worktree,
        startCommit: gitHead(worktree),
        orgId: input.orgId,
        env,
      });
    }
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
  rememberSessionWorktree({
    sessionId,
    projectFolder: null,
    worktree,
    startCommit: gitHead(worktree),
    orgId: input.orgId,
    env,
  });
  return worktree;
}

function gitHead(cwd: string): string | null {
  try {
    return runGitBeforeAgent(cwd, ["rev-parse", "HEAD"]).trim();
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
  readonly ownedBranches?: readonly string[];
  /** Last commit SHA pushed by this thread per owned branch name (enables fast-forward follow-up pushes). */
  readonly pushedBranches?: Readonly<Record<string, string>>;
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
  readonly ownedBranches?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const env = input.env ?? process.env;
  const previous = readSessionWorktrees(env).find((row) => row.sessionId === input.sessionId);
  const next = readSessionWorktrees(env).filter((row) => row.sessionId !== input.sessionId);
  const mergedBranches = [
    ...new Set(
      [...(previous?.ownedBranches ?? []), ...(input.ownedBranches ?? [])]
        .map((b) => b.trim())
        .filter(Boolean)
    ),
  ];
  next.push({
    sessionId: input.sessionId,
    projectFolder: input.projectFolder,
    worktree: input.worktree,
    startCommit: input.startCommit ?? previous?.startCommit ?? gitHead(input.worktree),
    orgId: input.orgId?.trim() || previous?.orgId || null,
    ownerUserId: input.ownerUserId?.trim() || previous?.ownerUserId || null,
    ...(mergedBranches.length > 0 ? { ownedBranches: mergedBranches } : {}),
    ...(previous?.pushedBranches ? { pushedBranches: previous.pushedBranches } : {}),
  });
  writeSessionWorktrees(next, env);
  ensureStoredWorktreeRecordIfWorktree(input.sessionId, input.worktree, env);
}

export function readThreadOwnedBranches(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): readonly string[] {
  const row = readSessionWorktreeRecord({ sessionId, env });
  return row?.ownedBranches ?? [];
}

export function readThreadLastPushedCommit(
  sessionId: string,
  branch: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const row = readSessionWorktreeRecord({ sessionId, env });
  const sha = row?.pushedBranches?.[branch.trim()]?.trim() ?? "";
  return sha || null;
}

export function rememberThreadOwnedBranch(
  sessionId: string,
  branch: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const trimmed = branch.trim();
  if (!trimmed) return;
  const rows = readSessionWorktrees(env);
  const existing = rows.find((row) => row.sessionId === sessionId);
  if (!existing) return;
  const owned = [...new Set([...(existing.ownedBranches ?? []), trimmed])];
  const updated = rows.map((row) =>
    row.sessionId === sessionId ? { ...row, ownedBranches: owned } : row
  );
  writeSessionWorktrees(updated, env);
}

export function rememberThreadPushedBranch(
  sessionId: string,
  branch: string,
  commitHash: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const trimmedBranch = branch.trim();
  const trimmedSha = commitHash.trim();
  if (!trimmedBranch || !trimmedSha) return;
  const rows = readSessionWorktrees(env);
  const existing = rows.find((row) => row.sessionId === sessionId);
  if (!existing) return;
  const owned = [...new Set([...(existing.ownedBranches ?? []), trimmedBranch])];
  const pushedBranches = {
    ...(existing.pushedBranches ?? {}),
    [trimmedBranch]: trimmedSha,
  };
  const updated = rows.map((row) =>
    row.sessionId === sessionId ? { ...row, ownedBranches: owned, pushedBranches } : row
  );
  writeSessionWorktrees(updated, env);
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

export function listSessionWorktreeRecords(
  env: NodeJS.ProcessEnv = process.env
): readonly SessionWorktreeRecord[] {
  return readSessionWorktrees(env);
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

export function readSessionIdForWorktree(
  worktree: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const rows = readSessionWorktrees(env);
  const row = rows.find((item) => item.worktree === worktree);
  return row?.sessionId?.trim() || null;
}

function gitSafe(cwd: string, args: readonly string[]): void {
  runGitBeforeAgent(cwd, args);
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
  if (!isInside(home, worktree) || worktree === home) {
    return { removed: false, detail: "Worktree path is outside the runner home." };
  }
  try {
    // First, so the saved copies go even when the folder itself cannot be removed.
    rmSync(checkpointStoreDir(sessionId, env), { recursive: true, force: true });
    rmSync(join(home, "runner", "checkpoints", `${sessionId}.json`), { force: true });
    const repo =
      record?.projectFolder && existsSync(record.projectFolder)
        ? record.projectFolder
        : join(home, "session-repos", sessionId);
    if (existsSync(repo) && existsSync(worktree)) {
      try {
        gitSafe(repo, ["worktree", "remove", "--force", worktree]);
      } catch {
        rmSync(worktree, { recursive: true, force: true });
        try {
          gitSafe(repo, ["worktree", "prune"]);
        } catch {
          // The customer's checkout stays as it is if prune cannot run.
        }
      }
    } else if (existsSync(worktree)) {
      rmSync(worktree, { recursive: true, force: true });
    }
    if (!record?.projectFolder && isInside(home, repo) && existsSync(repo)) {
      rmSync(repo, { recursive: true, force: true });
    }
    const recordPath = join(home, "runner", "records", `${sessionId}.json`);
    if (existsSync(recordPath)) rmSync(recordPath);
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
