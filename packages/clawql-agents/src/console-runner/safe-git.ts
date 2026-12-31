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

export type SafeGitChangedSetting = {
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
};

export type SafeGitRecord = SafeGitWorktreePointers & {
  readonly gitFile: string;
  readonly commonDirFile: string;
  readonly gitDirFile: string;
  readonly gitConfigSnapshot: SafeGitConfigSnapshot;
};

export type VerifyWorktreeGitConfigOptions = {
  readonly configScope?: SafeGitConfigScope;
};

export type AcceptWorktreeGitConfigOptions = {
  readonly expectedConfigHash?: string;
};

export type RunSafeGitOptions = {
  readonly maxBuffer?: number;
  readonly timeout?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly configScope?: SafeGitConfigScope;
  readonly input?: string | Buffer;
};

export type SafeGitErrorDetails = {
  readonly changedKeys?: readonly string[];
  readonly changedSettings?: readonly SafeGitChangedSetting[];
  readonly pendingConfigHash?: string | null;
};

export class SafeGitError extends Error {
  readonly changedKeys: readonly string[];
  readonly changedSettings: readonly SafeGitChangedSetting[];
  readonly pendingConfigHash: string | null;
  constructor(message: string, details?: readonly string[] | SafeGitErrorDetails) {
    super(message);
    this.name = "SafeGitError";
    if (Array.isArray(details)) {
      this.changedKeys = details;
      this.changedSettings = [];
      this.pendingConfigHash = null;
    } else {
      const info = details as SafeGitErrorDetails | undefined;
      this.changedSettings = info?.changedSettings ?? [];
      this.changedKeys = info?.changedKeys ?? this.changedSettings.map((item) => item.key);
      this.pendingConfigHash = info?.pendingConfigHash ?? null;
    }
  }
}

/**
 * Exact local git config keys ignored in BOTH `exec_only` and `full` scopes
 * because `runSafeGit` overrides them on every invocation (`-c core.fsmonitor=false`
 * and `-c core.hooksPath=/dev/null`). Ignoring `core.hooksPath` also avoids false
 * refusals when tools like Husky write `core.hooksPath=.husky` during `npm install`.
 */
export const ALWAYS_IGNORED_GIT_CONFIG_EXACT_KEYS = ["core.hookspath", "core.fsmonitor"] as const;

/**
 * Harmless `core.*` keys additionally ignored for `exec_only` checks (diffs and
 * checkpoints) because they cannot execute external programs.
 */
export const EXEC_ONLY_IGNORED_CORE_KEYS = [
  "core.autocrlf",
  "core.eol",
  "core.safecrlf",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.filemode",
  "core.quotepath",
  "core.bare",
  "core.repositoryformatversion",
] as const;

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
const MAX_DISPLAY_SETTING_CHARS = 400;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

const SENSITIVE_KEY_SUFFIXES = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "apikey",
  "api_key",
  "proxyauth",
  "cookie",
  "privatekey",
]);

function scrubEmbeddedCredentials(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
    .replace(
      /([?&](?:token|access_token|api_key|apikey|password|passwd|secret|key|auth)=)([^&#\s]+)/gi,
      "$1[redacted]"
    )
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[redacted]"
    )
    .replace(/(Authorization\s*:\s*)(?:(?:Basic|Bearer|Token)\s+)?[^\r\n,;]+/gi, "$1[redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[redacted]")
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, "$1[redacted]")
    .replace(/\b(x-access-token:)[^\s@'"`]+/gi, "$1[redacted]")
    .replace(
      /\b((?:password|passwd|pwd|token|secret|api[_-]?key)\s*[=:]\s*)([^\s'"`;&]+)/gi,
      "$1[redacted]"
    )
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[redacted]")
    .replace(/\bsk-(?:live_)?[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted]")
    .replace(/\bcqk_[A-Za-z0-9_-]+\b/g, "[redacted]")
    .replace(/\b(?:clpair|clrnr)_[^\s"'`]+/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted]");
}

/** Mask credentials embedded inside a git config key name (e.g. `url.https://user:pass@host/.insteadOf`). */
export function maskGitConfigDisplayKey(key: string): string {
  return scrubEmbeddedCredentials(key);
}

/**
 * Mask passwords, tokens, URL logins, and HTTP extra headers in a git config
 * value before displaying it in notices, session journals, or UI cards.
 * Never affects `pendingConfigHash`, which is computed over exact unmasked values.
 */
export function maskGitConfigDisplayValue(key: string, value: string): string {
  const lower = key.toLowerCase();
  const lastDot = lower.lastIndexOf(".");
  const leaf = lastDot >= 0 ? lower.slice(lastDot + 1) : lower;

  if (
    lower === "http.extraheader" ||
    (lower.startsWith("http.") && lower.endsWith(".extraheader"))
  ) {
    const colon = value.indexOf(":");
    if (colon > 0) {
      return `${value.slice(0, colon).trim()}: [redacted]`;
    }
    return "[redacted]";
  }
  if (SENSITIVE_KEY_SUFFIXES.has(leaf)) {
    return "[redacted]";
  }
  return scrubEmbeddedCredentials(value);
}

/**
 * Harmless or unconditionally-overridden local config keys excluded from the
 * thread-start snapshot in both `exec_only` and `full` scopes:
 * `branch.*.remote`, `branch.*.merge`, `user.*`, `core.hooksPath`, `core.fsmonitor`.
 */
export function isIgnoredGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if ((ALWAYS_IGNORED_GIT_CONFIG_EXACT_KEYS as readonly string[]).includes(lower)) {
    return true;
  }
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
 * and checkpoints: `filter.*`, `diff.*`, `core.*` (excluding harmless formatting
 * keys in `EXEC_ONLY_IGNORED_CORE_KEYS`), `include.*`, `includeIf.*`.
 */
export function isExecCapableGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (isIgnoredGitConfigKey(lower)) return false;
  if ((EXEC_ONLY_IGNORED_CORE_KEYS as readonly string[]).includes(lower)) return false;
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
 * from it, excluding `branch.*.remote`, `branch.*.merge`, `user.*`,
 * `core.hooksPath`, and `core.fsmonitor`) without executing external commands.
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

function formatConfigValue(
  key: string,
  values: readonly (string | null)[] | undefined
): string | null {
  if (!values || values.length === 0) return null;
  const text = values
    .map((item) => maskGitConfigDisplayValue(key, item === null ? "true" : item))
    .join(", ");
  if (text.length <= MAX_DISPLAY_SETTING_CHARS) return text;
  return `${text.slice(0, MAX_DISPLAY_SETTING_CHARS)}...`;
}

export function diffGitConfigSettings(
  expected: SafeGitConfigSnapshot,
  actual: SafeGitConfigSnapshot,
  configScope: SafeGitConfigScope = "full"
): SafeGitChangedSetting[] {
  const keys = new Set<string>([...Object.keys(expected.entries), ...Object.keys(actual.entries)]);
  const changed: SafeGitChangedSetting[] = [];
  for (const key of keys) {
    if (isIgnoredGitConfigKey(key)) continue;
    if (configScope === "exec_only" && !isExecCapableGitConfigKey(key)) continue;
    const prev = expected.entries[key];
    const next = actual.entries[key];
    if (!prev || !next || !arraysEqual(prev, next)) {
      changed.push({
        key: maskGitConfigDisplayKey(key),
        before: formatConfigValue(key, prev),
        after: formatConfigValue(key, next),
      });
    }
  }
  return changed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function diffGitConfigSnapshots(
  expected: SafeGitConfigSnapshot,
  actual: SafeGitConfigSnapshot,
  configScope: SafeGitConfigScope = "full"
): string[] {
  return diffGitConfigSettings(expected, actual, configScope).map((item) => item.key);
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
 *   `diff.*`, `core.*` except `EXEC_ONLY_IGNORED_CORE_KEYS`, `include.*`,
 *   `includeIf.*`), used for diffs and checkpoints.
 * - `"full"` (default): compare the entire local/worktree git config (excluding
 *   `branch.*.remote`, `branch.*.merge`, `user.*`, `core.hooksPath`, and
 *   `core.fsmonitor`), used before push.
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
  const triggeredSettings = diffGitConfigSettings(record.gitConfigSnapshot, live, scope);
  if (triggeredSettings.length > 0) {
    // Always surface the FULL set of changed settings so accepting the snapshot
    // never silently approves hidden changes alongside an exec_only trigger.
    const changedSettings =
      scope === "full"
        ? triggeredSettings
        : diffGitConfigSettings(record.gitConfigSnapshot, live, "full");
    const changedKeys = changedSettings.map((item) => item.key);
    throw new SafeGitError(
      `Refused git outside the sandbox: local git config changed since thread start (${changedKeys.join(", ")}).`,
      {
        changedKeys,
        changedSettings,
        pendingConfigHash: live.sha256,
      }
    );
  }
}

/**
 * Capture a fresh local/worktree git config snapshot for an existing verified
 * worktree record. Verifies pointer files first so hijacked `.git` pointers are
 * never accepted. When `expectedConfigHash` is given, refuses if the live config
 * changed again since the owner reviewed it.
 */
export function acceptWorktreeGitConfig(
  record: SafeGitRecord,
  options?: AcceptWorktreeGitConfigOptions
): {
  readonly record: SafeGitRecord;
  readonly acceptedKeys: readonly string[];
  readonly configHash: string;
} {
  readGitPointerFiles(record);
  const live = readLocalGitConfigSnapshot(record);
  if (options?.expectedConfigHash !== undefined) {
    const expected = options.expectedConfigHash.trim();
    if (!expected) {
      throw new SafeGitError("expectedConfigHash is required to accept git config changes.");
    }
    if (live.sha256 !== expected) {
      throw new SafeGitError(
        "Local git config changed since you reviewed it. Reload and review the latest settings before accepting.",
        {
          changedSettings: isValidSafeGitConfigSnapshot(record.gitConfigSnapshot)
            ? diffGitConfigSettings(record.gitConfigSnapshot, live, "full")
            : [],
          pendingConfigHash: live.sha256,
        }
      );
    }
  }
  const acceptedKeys = isValidSafeGitConfigSnapshot(record.gitConfigSnapshot)
    ? diffGitConfigSnapshots(record.gitConfigSnapshot, live, "full")
    : Object.keys(live.entries).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    record: {
      ...record,
      gitConfigSnapshot: live,
    },
    acceptedKeys,
    configHash: live.sha256,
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
    ...(options?.input === undefined
      ? { stdio: ["ignore", "pipe", "pipe"] as const }
      : { stdio: ["pipe", "pipe", "pipe"] as const, input: options.input }),
    maxBuffer: options?.maxBuffer,
    timeout: options?.timeout,
  });
}

const CHECKPOINT_STORE_MAX_BUFFER = 1024 * 1024 * 1024;

export type RunCheckpointStoreGitOptions = {
  readonly input?: string;
  /** Another object directory git may read from, never write to. */
  readonly alternateObjects?: string;
};

/**
 * Run git in a thread's private checkpoint repository. It reads no config from
 * the customer's repository, home folder or system.
 */
export function runCheckpointStoreGit(
  storeDir: string,
  args: readonly string[],
  options?: RunCheckpointStoreGitOptions & { readonly binary?: false }
): string;
export function runCheckpointStoreGit(
  storeDir: string,
  args: readonly string[],
  options: RunCheckpointStoreGitOptions & { readonly binary: true }
): Buffer;
export function runCheckpointStoreGit(
  storeDir: string,
  args: readonly string[],
  options?: RunCheckpointStoreGitOptions & { readonly binary?: boolean }
): string | Buffer {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
  );
  return execFileSync("git", [...SAFE_ARGS, ...args], {
    cwd: storeDir,
    ...(options?.binary ? {} : { encoding: "utf8" as const }),
    env: {
      ...env,
      GIT_DIR: storeDir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: NULL_DEVICE,
      GIT_TERMINAL_PROMPT: "0",
      ...(options?.alternateObjects
        ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: options.alternateObjects }
        : {}),
    },
    input: Buffer.from(options?.input ?? ""),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: CHECKPOINT_STORE_MAX_BUFFER,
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
