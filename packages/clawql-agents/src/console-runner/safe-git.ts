/**
 * The only git entry the runner uses.
 * Git dir, common dir, and work tree come from the runner record, never from a search.
 * Before git runs outside the sandbox, pointer files and local/worktree git config
 * are verified against the snapshot recorded when the thread started.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SafeGitWorktreePointers = {
  readonly workTree: string;
  readonly gitDir: string;
  readonly commonDir: string;
};

export type SafeGitConfigSnapshot = {
  readonly entries: Readonly<Record<string, readonly (string | null)[]>>;
  readonly sha256: string;
};

export type SafeGitConfigScope = "exec_only" | "full";

export type SafeGitRecord = SafeGitWorktreePointers & {
  readonly gitFile: string;
  readonly commonDirFile: string;
  readonly gitDirFile: string;
  readonly gitConfigSnapshot: SafeGitConfigSnapshot;
};

export type VerifyWorktreeGitConfigOptions = {
  readonly configScope?: SafeGitConfigScope;
};

export type RunSafeGitOptions = {
  readonly maxBuffer?: number;
  readonly timeout?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly configScope?: SafeGitConfigScope;
};

export class SafeGitError extends Error {
  readonly changedKeys: readonly string[];
  constructor(message: string, changedKeys: readonly string[] = []) {
    super(message);
    this.name = "SafeGitError";
    this.changedKeys = changedKeys;
  }
}

export const EXEC_CAPABLE_GIT_CONFIG_PREFIXES = [
  "filter.",
  "diff.",
  "core.",
  "include.",
  "includeif.",
] as const;

const SAFE_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  "-c",
  "diff.external=",
] as const;

const CONFIG_READ_TIMEOUT_MS = 5_000;
const CONFIG_READ_MAX_BUFFER = 4 * 1024 * 1024;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * Harmless local config keys excluded from the thread-start snapshot:
 * `branch.*.remote`, `branch.*.merge`, and `user.*`.
 * Every other local/worktree config key is captured and verified.
 */
export function isIgnoredGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower.startsWith("user.")) return true;
  if (lower.startsWith("branch.")) {
    const firstDot = lower.indexOf(".");
    const lastDot = lower.lastIndexOf(".");
    if (lastDot > firstDot + 1) {
      const field = lower.slice(lastDot + 1);
      if (field === "remote" || field === "merge") return true;
    }
  }
  return false;
}

/** True for every local/worktree config key captured in `SafeGitConfigSnapshot`. */
export function isWatchedGitConfigKey(key: string): boolean {
  return Boolean(key) && !isIgnoredGitConfigKey(key);
}

/**
 * Settings that can execute a program during local git operations such as diffs
 * and checkpoints: `filter.*`, `diff.*`, `core.*`, `include.*`, `includeIf.*`.
 */
export function isExecCapableGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  return EXEC_CAPABLE_GIT_CONFIG_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function stripGitConfigEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (
      key === "GIT_CONFIG" ||
      key === "GIT_CONFIG_PARAMETERS" ||
      key === "GIT_CONFIG_COUNT" ||
      key === "GIT_CONFIG_GLOBAL" ||
      key === "GIT_CONFIG_SYSTEM" ||
      key === "GIT_CONFIG_NOSYSTEM" ||
      key.startsWith("GIT_CONFIG_KEY_") ||
      key.startsWith("GIT_CONFIG_VALUE_")
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

function canonicalizeEntries(
  entries: Readonly<Record<string, readonly (string | null)[]>>
): Record<string, readonly (string | null)[]> {
  const sortedKeys = Object.keys(entries).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: Record<string, readonly (string | null)[]> = {};
  for (const key of sortedKeys) {
    out[key] = [...(entries[key] ?? [])];
  }
  return out;
}

export function computeGitConfigSnapshotHash(
  entries: Readonly<Record<string, readonly (string | null)[]>>
): string {
  const canonical = canonicalizeEntries(entries);
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export function isValidSafeGitConfigSnapshot(value: unknown): value is SafeGitConfigSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { entries?: unknown; sha256?: unknown };
  if (typeof candidate.sha256 !== "string" || !candidate.sha256) return false;
  if (
    !candidate.entries ||
    typeof candidate.entries !== "object" ||
    Array.isArray(candidate.entries)
  ) {
    return false;
  }
  for (const [key, values] of Object.entries(candidate.entries)) {
    if (!key || !Array.isArray(values)) return false;
    for (const item of values) {
      if (item !== null && typeof item !== "string") return false;
    }
  }
  const typedEntries = candidate.entries as Record<string, readonly (string | null)[]>;
  return computeGitConfigSnapshotHash(typedEntries) === candidate.sha256;
}

function parseScopedNullDelimitedConfig(raw: string): SafeGitConfigSnapshot {
  const collected = new Map<string, (string | null)[]>();
  const chunks = raw.split("\0");
  if (chunks.length > 0 && chunks[chunks.length - 1] === "") chunks.pop();
  for (let i = 0; i + 1 < chunks.length; i += 2) {
    const scope = chunks[i];
    const entry = chunks[i + 1];
    if ((scope !== "local" && scope !== "worktree") || !entry) continue;
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? null : entry.slice(newline + 1);
    if (!isWatchedGitConfigKey(key)) continue;
    const list = collected.get(key);
    if (list) list.push(value);
    else collected.set(key, [value]);
  }
  const unsorted: Record<string, readonly (string | null)[]> = {};
  for (const [key, values] of collected.entries()) {
    unsorted[key] = values;
  }
  const entries = canonicalizeEntries(unsorted);
  return {
    entries,
    sha256: computeGitConfigSnapshotHash(entries),
  };
}

/**
 * Read the repository's entire local/worktree git config (plus any files included
 * from it, excluding only `branch.*.remote`, `branch.*.merge`, and `user.*`)
 * without executing filters, hooks, fsmonitor, or other external commands.
 */
export function readLocalGitConfigSnapshot(
  pointers: SafeGitWorktreePointers
): SafeGitConfigSnapshot {
  const env: NodeJS.ProcessEnv = {
    ...stripGitConfigEnv(process.env),
    GIT_DIR: pointers.gitDir,
    GIT_COMMON_DIR: pointers.commonDir,
    GIT_WORK_TREE: pointers.workTree,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_TERMINAL_PROMPT: "0",
  };
  let raw: string;
  try {
    raw = execFileSync(
      "git",
      [
        "--no-pager",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "config",
        "--list",
        "--show-scope",
        "--null",
        "--includes",
      ],
      {
        cwd: pointers.workTree,
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: CONFIG_READ_MAX_BUFFER,
        timeout: CONFIG_READ_TIMEOUT_MS,
      }
    );
  } catch (cause) {
    throw new SafeGitError(
      `Refused git outside the sandbox: could not read local git config (${cause instanceof Error ? cause.message : "unknown error"}).`
    );
  }
  return parseScopedNullDelimitedConfig(raw);
}

function arraysEqual(a: readonly (string | null)[], b: readonly (string | null)[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function diffGitConfigSnapshots(
  expected: SafeGitConfigSnapshot,
  actual: SafeGitConfigSnapshot,
  configScope: SafeGitConfigScope = "full"
): string[] {
  const keys = new Set<string>([...Object.keys(expected.entries), ...Object.keys(actual.entries)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (configScope === "exec_only" && !isExecCapableGitConfigKey(key)) continue;
    const prev = expected.entries[key];
    const next = actual.entries[key];
    if (!prev || !next || !arraysEqual(prev, next)) {
      changed.push(key);
    }
  }
  return changed.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isRegularFileMatching(path: string, expected: string): boolean {
  if (!existsSync(path)) return false;
  try {
    if (!lstatSync(path).isFile()) return false;
    return readFileSync(path, "utf8") === expected;
  } catch {
    return false;
  }
}

export function readGitPointerFiles(record: SafeGitRecord): void {
  const gitFile = join(record.workTree, ".git");
  if (!isRegularFileMatching(gitFile, record.gitFile)) {
    throw new SafeGitError("The worktree .git file is not the one the runner wrote.");
  }
  const common = join(record.gitDir, "commondir");
  if (!isRegularFileMatching(common, record.commonDirFile)) {
    throw new SafeGitError("The worktree commondir is not the one the runner wrote.");
  }
  const gitdir = join(record.gitDir, "gitdir");
  if (!isRegularFileMatching(gitdir, record.gitDirFile)) {
    throw new SafeGitError("The worktree gitdir is not the one the runner wrote.");
  }
}

/**
 * Re-read the repository's local/worktree config and refuse if settings in the
 * requested scope changed since thread start, or if the recorded snapshot is
 * missing/invalid.
 *
 * - `"exec_only"`: refuse only on execution-capable settings (`filter.*`,
 *   `diff.*`, `core.*`, `include.*`, `includeIf.*`), used for diffs/checkpoints.
 * - `"full"` (default): compare the entire local/worktree git config (everything
 *   except `branch.*.remote`, `branch.*.merge`, and `user.*`), used before push.
 */
export function verifyWorktreeGitConfigUnchanged(
  record: SafeGitRecord,
  options?: VerifyWorktreeGitConfigOptions
): void {
  if (!isValidSafeGitConfigSnapshot(record.gitConfigSnapshot)) {
    throw new SafeGitError(
      "Refused git outside the sandbox: stored git config snapshot is missing or invalid."
    );
  }
  const scope: SafeGitConfigScope = options?.configScope ?? "full";
  const live = readLocalGitConfigSnapshot(record);
  const changedKeys = diffGitConfigSnapshots(record.gitConfigSnapshot, live, scope);
  if (changedKeys.length > 0) {
    throw new SafeGitError(
      `Refused git outside the sandbox: local git config changed since thread start (${changedKeys.join(", ")}).`,
      changedKeys
    );
  }
  if (scope === "full" && live.sha256 !== record.gitConfigSnapshot.sha256) {
    throw new SafeGitError(
      "Refused git outside the sandbox: local git config changed since thread start (snapshot hash mismatch)."
    );
  }
}

/**
 * Capture a fresh local/worktree git config snapshot for an existing verified
 * worktree record. Verifies pointer files first so hijacked `.git` pointers are
 * never accepted. Call only after explicit thread-owner confirmation.
 */
export function acceptWorktreeGitConfig(record: SafeGitRecord): {
  readonly record: SafeGitRecord;
  readonly acceptedKeys: readonly string[];
} {
  readGitPointerFiles(record);
  const live = readLocalGitConfigSnapshot(record);
  const acceptedKeys = isValidSafeGitConfigSnapshot(record.gitConfigSnapshot)
    ? diffGitConfigSnapshots(record.gitConfigSnapshot, live, "full")
    : Object.keys(live.entries).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    record: {
      ...record,
      gitConfigSnapshot: live,
    },
    acceptedKeys,
  };
}

export function runSafeGit(
  record: SafeGitRecord,
  args: readonly string[],
  options?: RunSafeGitOptions
): string {
  readGitPointerFiles(record);
  verifyWorktreeGitConfigUnchanged(record, { configScope: options?.configScope });
  const baseEnv = stripGitConfigEnv(options?.env ?? process.env);
  return execFileSync("git", [...SAFE_ARGS, ...args], {
    cwd: record.workTree,
    encoding: "utf8",
    env: {
      ...baseEnv,
      GIT_DIR: record.gitDir,
      GIT_COMMON_DIR: record.commonDir,
      GIT_WORK_TREE: record.workTree,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "commit.gpgsign",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: options?.maxBuffer,
    timeout: options?.timeout,
  });
}

/** Create or remove a worktree before any agent starts. */
export function runGitBeforeAgent(
  cwd: string,
  args: readonly string[],
  options?: { readonly maxBuffer?: number; readonly timeout?: number }
): string {
  return execFileSync("git", ["-C", cwd, ...SAFE_ARGS, ...args], {
    encoding: "utf8",
    env: {
      ...stripGitConfigEnv(process.env),
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "commit.gpgsign",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: options?.maxBuffer,
    timeout: options?.timeout,
  });
}

/** Git env a sandboxed agent needs when its profile blocks reading the worktree `.git` file. */
export function agentGitEnv(record: SafeGitRecord): NodeJS.ProcessEnv {
  return {
    GIT_DIR: record.gitDir,
    GIT_COMMON_DIR: record.commonDir,
    GIT_WORK_TREE: record.workTree,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
  };
}
