/**
 * File changes for a runner turn. Computed on the customer's computer.
 * The hosted server does not run git.
 */
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
  loadStoredWorktreeRecord,
  readSessionIdForWorktree,
  readSessionStartCommit,
  worktreeRecordPath,
} from "./customer-workspace.js";
import {
  runGitBeforeAgent,
  runSafeGit,
  SafeGitError,
  type SafeGitChangedSetting,
} from "./safe-git.js";

export const RUNNER_DIFF_MAX_FILES = 200;
export const RUNNER_DIFF_MAX_FILE_BYTES = 200 * 1024;
export const RUNNER_EVENT_MAX_BYTES = 256 * 1024;
export const RUNNER_DIFF_SHORTENED = "shortened";

export type RunnerWorktreeChange = {
  readonly path: string;
  readonly status: "added" | "removed" | "changed";
  readonly diff: string;
};

export type RunnerWorktreeDiffRefusal = {
  readonly reason: string;
  readonly changedConfigKeys: readonly string[];
  readonly changedSettings: readonly SafeGitChangedSetting[];
  readonly pendingConfigHash: string | null;
};

export type RunnerWorktreeDiffResult = {
  readonly changes: readonly RunnerWorktreeChange[];
  readonly truncated: boolean;
  readonly refused?: RunnerWorktreeDiffRefusal;
};

const DIFF_MAX_BUFFER = 8 * 1024 * 1024;

function git(
  cwd: string,
  args: readonly string[],
  sessionId: string | undefined,
  env: NodeJS.ProcessEnv | undefined
): string {
  const effectiveEnv = env ?? process.env;
  if (sessionId) {
    const record = loadStoredWorktreeRecord(sessionId, effectiveEnv);
    return runSafeGit(record, args, { maxBuffer: DIFF_MAX_BUFFER, configScope: "exec_only" });
  }
  const rememberedSessionId = readSessionIdForWorktree(cwd, effectiveEnv);
  if (rememberedSessionId && existsSync(worktreeRecordPath(rememberedSessionId, effectiveEnv))) {
    const record = loadStoredWorktreeRecord(rememberedSessionId, effectiveEnv);
    return runSafeGit(record, args, { maxBuffer: DIFF_MAX_BUFFER, configScope: "exec_only" });
  }
  return runGitBeforeAgent(cwd, args, { maxBuffer: DIFF_MAX_BUFFER });
}

function gitDiffArgs(startCommit: string, extra: readonly string[]): string[] {
  return ["diff", "--no-ext-diff", "--no-textconv", ...extra, startCommit];
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return candidateReal.startsWith(prefix);
}

function clipUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8");
}

export function clipDiff(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= RUNNER_DIFF_MAX_FILE_BYTES) return text;
  return `${clipUtf8(text, RUNNER_DIFF_MAX_FILE_BYTES)}\n${RUNNER_DIFF_SHORTENED}`;
}

/** Clip a change.upsert diff so the encoded runner event stays under the cloud limit. */
export function clipDiffForEncodedEvent(input: {
  readonly sessionId: string;
  readonly seq: number;
  readonly at: string;
  readonly path: string;
  readonly status: RunnerWorktreeChange["status"];
  readonly diff: string;
}): string {
  const encode = (diff: string): number =>
    Buffer.byteLength(
      JSON.stringify({
        protocolVersion: 1,
        direction: "runner_to_console",
        sessionId: input.sessionId,
        seq: input.seq,
        at: input.at,
        event: {
          type: "change.upsert",
          path: input.path,
          status: input.status,
          diff,
        },
      }),
      "utf8"
    );
  if (encode(input.diff) <= RUNNER_EVENT_MAX_BYTES) return input.diff;
  const suffix = `\n${RUNNER_DIFF_SHORTENED}`;
  let lo = 0;
  let hi = input.diff.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encode(`${input.diff.slice(0, mid)}${suffix}`) <= RUNNER_EVENT_MAX_BYTES) lo = mid;
    else hi = mid - 1;
  }
  return `${input.diff.slice(0, lo)}${suffix}`;
}

function statusOf(code: string): RunnerWorktreeChange["status"] {
  if (code.startsWith("A") || code === "??") return "added";
  if (code.startsWith("D")) return "removed";
  return "changed";
}

function splitNul(raw: string): string[] {
  if (!raw) return [];
  const parts = raw.split("\0");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

type NameStatusRow = {
  readonly code: string;
  readonly path: string;
  readonly oldPath?: string;
};

function parseNameStatusZ(raw: string): NameStatusRow[] {
  const parts = splitNul(raw);
  const rows: NameStatusRow[] = [];
  let i = 0;
  while (i < parts.length) {
    const code = parts[i] ?? "";
    i += 1;
    if (!code) continue;
    if (code.startsWith("R") || code.startsWith("C")) {
      const oldPath = parts[i] ?? "";
      const path = parts[i + 1] ?? "";
      i += 2;
      if (path) rows.push({ code, path, oldPath });
      continue;
    }
    const path = parts[i] ?? "";
    i += 1;
    if (path) rows.push({ code, path });
  }
  return rows;
}

export function isWorktreeRelativePathSafe(path: string): boolean {
  if (!path || path.includes("\0")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return false;
  return !path.split(/[\\/]/).some((part) => part === ".." || part === ".");
}

/**
 * Every parent folder's real path must stay inside the worktree. A folder link
 * that leaves the worktree is refused. The file itself may be a link.
 */
export function parentsInsideWorktree(workspaceRoot: string, rel: string): boolean {
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return false;
  }
  const parts = rel.split("/").filter(Boolean);
  let current = rootReal;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = join(current, parts[i]!);
    let info;
    try {
      info = lstatSync(current);
    } catch {
      return false;
    }
    if (info.isSymbolicLink()) {
      try {
        const real = realpathSync(current);
        if (!isInsideRoot(rootReal, real)) return false;
        current = real;
      } catch {
        return false;
      }
      continue;
    }
    try {
      const real = realpathSync(current);
      if (!isInsideRoot(rootReal, real)) return false;
    } catch {
      return false;
    }
  }
  const leaf = join(rootReal, rel);
  const leafRel = relative(rootReal, resolve(leaf));
  if (!leafRel || leafRel.startsWith("..") || leafRel.includes(`..${sep}`)) return false;
  try {
    const parentReal = realpathSync(dirname(leaf));
    return isInsideRoot(rootReal, parentReal);
  } catch {
    return false;
  }
}

export function readSafeWorktreeRegularFileBytes(
  workspaceRoot: string,
  rel: string,
  maxBytes = RUNNER_DIFF_MAX_FILE_BYTES
): { readonly bytes: Buffer; readonly truncated: boolean } | null {
  if (!isWorktreeRelativePathSafe(rel) || !parentsInsideWorktree(workspaceRoot, rel)) return null;
  const abs = join(workspaceRoot, rel);
  let info;
  try {
    info = lstatSync(abs);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) return null;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number | null = null;
  try {
    fd = openSync(abs, flags);
    const size = Math.min(info.size, maxBytes);
    const buf = Buffer.alloc(size);
    const read = readSync(fd, buf, 0, size, 0);
    return {
      bytes: buf.subarray(0, read),
      truncated: info.size > maxBytes,
    };
  } catch {
    return null;
  } finally {
    if (fd != null) closeSync(fd);
  }
}

export function readSafeWorktreeUntrackedBody(workspaceRoot: string, rel: string): string | null {
  if (!isWorktreeRelativePathSafe(rel) || !parentsInsideWorktree(workspaceRoot, rel)) return null;
  const abs = join(workspaceRoot, rel);
  let info;
  try {
    info = lstatSync(abs);
  } catch {
    return null;
  }
  if (info.isSymbolicLink()) {
    try {
      return `symlink -> ${readlinkSync(abs)}`;
    } catch {
      return "";
    }
  }
  const read = readSafeWorktreeRegularFileBytes(workspaceRoot, rel, RUNNER_DIFF_MAX_FILE_BYTES);
  if (!read) return null;
  const body = read.bytes.toString("utf8");
  return read.truncated ? `${body}\n${RUNNER_DIFF_SHORTENED}` : body;
}

function headCommit(
  workspaceRoot: string,
  sessionId: string | undefined,
  env: NodeJS.ProcessEnv | undefined
): string | null {
  try {
    const head = git(workspaceRoot, ["rev-parse", "HEAD"], sessionId, env).trim();
    return head || null;
  } catch {
    return null;
  }
}

export function diffSessionWorktree(
  workspaceRoot: string,
  startCommit?: string | null,
  env?: NodeJS.ProcessEnv,
  sessionId?: string
): RunnerWorktreeDiffResult {
  if (!existsSync(workspaceRoot)) return { changes: [], truncated: false };
  try {
    if (
      git(workspaceRoot, ["rev-parse", "--is-inside-work-tree"], sessionId, env).trim() !== "true"
    ) {
      return { changes: [], truncated: false };
    }
  } catch (error) {
    if (error instanceof SafeGitError) {
      return {
        changes: [],
        truncated: false,
        refused: {
          reason: error.message,
          changedConfigKeys: error.changedKeys,
          changedSettings: error.changedSettings,
          pendingConfigHash: error.pendingConfigHash,
        },
      };
    }
    return { changes: [], truncated: false };
  }

  const base =
    startCommit?.trim() ||
    readSessionStartCommit({ sessionId, worktree: workspaceRoot, env }) ||
    headCommit(workspaceRoot, sessionId, env);
  if (!base) return { changes: [], truncated: false };

  const rows: RunnerWorktreeChange[] = [];
  const seen = new Set<string>();
  let nameStatus: string;
  try {
    nameStatus = git(workspaceRoot, gitDiffArgs(base, ["--name-status", "-z"]), sessionId, env);
  } catch (error) {
    if (error instanceof SafeGitError) {
      return {
        changes: [],
        truncated: false,
        refused: {
          reason: error.message,
          changedConfigKeys: error.changedKeys,
          changedSettings: error.changedSettings,
          pendingConfigHash: error.pendingConfigHash,
        },
      };
    }
    throw error;
  }
  for (const row of parseNameStatusZ(nameStatus)) {
    if (!isWorktreeRelativePathSafe(row.path)) continue;
    if (!row.code.startsWith("D") && !parentsInsideWorktree(workspaceRoot, row.path)) continue;
    seen.add(row.path);
    if (row.oldPath) seen.add(row.oldPath);
    let diff = "";
    try {
      const paths = row.oldPath ? [row.oldPath, row.path] : [row.path];
      diff = git(workspaceRoot, [...gitDiffArgs(base, ["-z"]), "--", ...paths], sessionId, env);
    } catch (error) {
      if (error instanceof SafeGitError) {
        return {
          changes: [],
          truncated: false,
          refused: {
            reason: error.message,
            changedConfigKeys: error.changedKeys,
            changedSettings: error.changedSettings,
            pendingConfigHash: error.pendingConfigHash,
          },
        };
      }
      // Keep an empty diff when git cannot describe the path.
    }
    rows.push({ path: row.path, status: statusOf(row.code), diff: clipDiff(diff) });
    if (rows.length >= RUNNER_DIFF_MAX_FILES) return { changes: rows, truncated: true };
  }

  let untracked: string;
  try {
    untracked = git(
      workspaceRoot,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      sessionId,
      env
    );
  } catch (error) {
    if (error instanceof SafeGitError) {
      return {
        changes: [],
        truncated: false,
        refused: {
          reason: error.message,
          changedConfigKeys: error.changedKeys,
          changedSettings: error.changedSettings,
          pendingConfigHash: error.pendingConfigHash,
        },
      };
    }
    throw error;
  }
  for (const path of splitNul(untracked)) {
    const rel = path;
    if (!rel || seen.has(rel) || !isWorktreeRelativePathSafe(rel)) continue;
    const body = readSafeWorktreeUntrackedBody(workspaceRoot, rel);
    if (body == null) continue;
    const added = body
      .replace(/\n$/, "")
      .split("\n")
      .map((line) => `+${line}`)
      .join("\n");
    rows.push({
      path: rel,
      status: "added",
      diff: clipDiff(`--- /dev/null\n+++ b/${rel}\n${added}`),
    });
    if (rows.length >= RUNNER_DIFF_MAX_FILES) return { changes: rows, truncated: true };
  }
  return { changes: rows, truncated: false };
}
