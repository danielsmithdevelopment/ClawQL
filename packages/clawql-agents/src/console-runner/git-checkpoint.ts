/**
 * Git checkpoints, rewind previews, and diff scopes for runner worktrees (T42 PR 2).
 *
 * Security & durability invariants:
 * - Every git invocation goes exclusively through `#1939`'s `runSafeGit` using the
 *   stored `SafeGitRecord` from `loadStoredWorktreeRecord` (zero raw git spawns;
 *   pointer files and watched local `.git/config` keys are verified before git runs).
 * - Untracked file contents are captured INSIDE each checkpoint commit using a
 *   temporary `GIT_INDEX_FILE` so the customer's real `.git/index` is never touched,
 *   `.gitignore` is respected, symlinks are refused, and total untracked size is capped.
 * - Checkpoint objects and refs live in a private repository in the runner's data
 *   folder (`checkpoint-store.ts`), never in the customer's repository.
 * - Untracked file diffs never call `readFile` (which follows symlinks); all worktree
 *   file reads use `worktree-diff.ts`'s `lstatSync` + `O_NOFOLLOW | O_NONBLOCK` helpers.
 */
import { existsSync, lstatSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import {
  CHECKPOINT_FILES_MISSING,
  checkpointReadEnv,
  checkpointWriteEnv,
  deleteCheckpointFromStore,
  isCheckpointStoreRef,
  requireCheckpointStoreDir,
  resolveStoreRef,
  returnCommitToRepository,
  saveCheckpointInStore,
  storeHasObjects,
  withThrowawayObjects,
} from "./checkpoint-store.js";
import {
  loadStoredWorktreeRecord,
  readSessionIdForWorktree,
  readSessionStartCommit,
  worktreeRecordPath,
} from "./customer-workspace.js";
import { runSafeGit, SafeGitError, type SafeGitRecord } from "./safe-git.js";
import {
  isWorktreeRelativePathSafe,
  parentsInsideWorktree,
  readSafeWorktreeUntrackedBody,
} from "./worktree-diff.js";

export type RunnerGitChange = {
  readonly path: string;
  readonly status: "added" | "removed" | "changed";
  readonly diff: string;
  readonly authoredBy?: "agent" | "operator";
};

export type RunnerRewindPreviewFile = {
  readonly path: string;
  readonly action: "restore" | "delete";
};

export type RunnerRewindPreviewResult = {
  readonly checkpointId: string;
  readonly files: readonly RunnerRewindPreviewFile[];
  readonly truncated: boolean;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
  readonly warning: string | null;
};

/** Object name from `git rev-parse` / `git commit-tree` (40 or 64 hex). */
const GIT_OBJECT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const CHECKPOINT_ID_RE = /^ckpt_[0-9a-f]+$/i;

/** Soft display cap for git-backed change lists. */
export const GIT_DIFF_MAX_CHANGES = 500;

/** Default total byte cap for untracked files stored inside a checkpoint tree (25 MiB). */
export const RUNNER_CHECKPOINT_UNTRACKED_MAX_BYTES = 25 * 1024 * 1024;

const MAX_DIFF_BYTES = 64_000;
const DIFF_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_ADD_CHUNK_SIZE = 100;

/**
 * Diffs and checkpoints use `configScope: "exec_only"` so adding a non-exec
 * setting (such as a new remote) never breaks diffs/checkpoints, while
 * execution-capable settings (`filter.*`, `diff.*`, `core.*`, `include.*`,
 * `includeIf.*`) remain refused.
 */
function runCheckpointSafeGit(
  record: SafeGitRecord,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  input?: string
): string {
  return runSafeGit(record, args, {
    env,
    input,
    maxBuffer: DIFF_MAX_BUFFER,
    configScope: "exec_only",
  });
}

export function isSafeGitObjectName(ref: string): boolean {
  return GIT_OBJECT_NAME.test(ref.trim());
}

export function isSafeCheckpointRefId(checkpointId: string): boolean {
  return CHECKPOINT_ID_RE.test(checkpointId.trim());
}

export function isSafeWorkspaceRelativePath(path: string, root: string): boolean {
  if (!isWorktreeRelativePathSafe(path)) return false;
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  return Boolean(rel) && !rel.startsWith("..") && !rel.includes(`..${sep}`);
}

export function resolveStoredWorktreeRecordOrNull(input: {
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}): SafeGitRecord | null {
  const env = input.env ?? process.env;
  const sessionId =
    input.sessionId?.trim() ||
    (input.workspaceRoot ? readSessionIdForWorktree(input.workspaceRoot, env) : null);
  if (!sessionId) return null;
  if (!existsSync(worktreeRecordPath(sessionId, env))) return null;
  return loadStoredWorktreeRecord(sessionId, env);
}

export function requireStoredWorktreeRecord(input: {
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}): SafeGitRecord {
  const env = input.env ?? process.env;
  const sessionId =
    input.sessionId?.trim() ||
    (input.workspaceRoot ? readSessionIdForWorktree(input.workspaceRoot, env) : null);
  if (!sessionId) {
    throw new Error("The runner has no saved git worktree record for this thread.");
  }
  return loadStoredWorktreeRecord(sessionId, env);
}

function splitGitNul(stdout: string): string[] {
  if (!stdout) return [];
  const parts = stdout.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

export function parseGitNameStatusZ(stdout: string): Array<{
  readonly code: string;
  readonly path: string;
  readonly renamedFrom: string | null;
}> {
  const tokens = splitGitNul(stdout);
  const out: Array<{ code: string; path: string; renamedFrom: string | null }> = [];
  for (let i = 0; i < tokens.length;) {
    const code = tokens[i++] ?? "";
    if (!code) continue;
    if (code.startsWith("R") || code.startsWith("C")) {
      const from = tokens[i++] ?? "";
      const to = tokens[i++] ?? "";
      if (to) out.push({ code, path: to, renamedFrom: from || null });
      continue;
    }
    const path = tokens[i++] ?? "";
    if (path) out.push({ code, path, renamedFrom: null });
  }
  return out;
}

/** Save the checkpoint in the thread's private store and return the ref that names it there. */
export function anchorGitCheckpointRef(
  record: SafeGitRecord,
  checkpointId: string,
  commitHash: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const sha = commitHash.trim();
  if (!isSafeGitObjectName(sha)) {
    throw new Error("Checkpoint git ref is not a safe object name.");
  }
  if (!isSafeCheckpointRefId(checkpointId)) {
    throw new Error("Checkpoint id is not safe for a git ref name.");
  }
  return saveCheckpointInStore(record, { checkpointId: checkpointId.trim(), commit: sha, env });
}

export function deleteGitCheckpointRef(
  record: SafeGitRecord,
  checkpointId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!isSafeCheckpointRefId(checkpointId)) return;
  deleteCheckpointFromStore(record, checkpointId.trim(), env);
}

type CheckpointState = "ok" | "changed" | "missing";

function checkpointState(
  record: SafeGitRecord,
  expectedHash: string,
  options: { readonly anchorRef?: string | null; readonly env: NodeJS.ProcessEnv }
): CheckpointState {
  const sha = expectedHash.trim();
  if (!isSafeGitObjectName(sha)) return "changed";
  const { env } = options;
  const anchor = options.anchorRef?.trim();
  const store = requireCheckpointStoreDir(record, env);
  const resolveInWorktree = (name: string): string | null => {
    try {
      return runCheckpointSafeGit(record, ["rev-parse", "--verify", name], env).trim();
    } catch (error) {
      if (error instanceof SafeGitError) throw error;
      return null;
    }
  };
  if (anchor) {
    const anchored = isCheckpointStoreRef(anchor)
      ? resolveStoreRef(store, anchor)
      : resolveInWorktree(anchor);
    if (!anchored) return "missing";
    if (anchored.toLowerCase() !== sha.toLowerCase()) return "changed";
  }
  if (storeHasObjects(store, [`${sha}^{commit}`, `${sha}^{tree}`])) return "ok";
  return resolveInWorktree(`${sha}^{commit}`) && resolveInWorktree(`${sha}^{tree}`)
    ? "ok"
    : "missing";
}

/**
 * Verify that `expectedHash` is still the exact commit that was saved, and (when
 * an anchor ref was recorded) that the anchor still points to it. Refuses
 * tampered or missing checkpoints.
 */
export function verifyGitCheckpointHash(
  record: SafeGitRecord,
  expectedHash: string,
  options?: { readonly anchorRef?: string | null; readonly env?: NodeJS.ProcessEnv }
): boolean {
  return (
    checkpointState(record, expectedHash, {
      anchorRef: options?.anchorRef,
      env: options?.env ?? process.env,
    }) === "ok"
  );
}

function requireIntactCheckpoint(
  record: SafeGitRecord,
  sha: string,
  options: { readonly anchorRef?: string | null; readonly env: NodeJS.ProcessEnv }
): void {
  const state = checkpointState(record, sha, options);
  if (state === "changed") {
    throw new Error("This checkpoint hash no longer matches the worktree and cannot be rewound.");
  }
  if (state === "missing") throw new Error(CHECKPOINT_FILES_MISSING);
}

type TempTreeSnapshot = {
  readonly headSha: string;
  readonly treeHash: string;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
  readonly preexistingUntrackedPaths: readonly string[];
  readonly preexistingSymlinkPaths: readonly string[];
};

/**
 * List untracked symlinks inside the worktree using `lstatSync` (never following
 * link targets or escaping symlinked parent directories).
 */
export function listSafeUntrackedSymlinkPaths(
  record: SafeGitRecord,
  env?: NodeJS.ProcessEnv
): string[] {
  const raw = runCheckpointSafeGit(
    record,
    ["ls-files", "--others", "--exclude-standard", "-z"],
    env
  );
  const out: string[] = [];
  for (const rel of splitGitNul(raw)) {
    if (!rel || !isSafeWorkspaceRelativePath(rel, record.workTree)) continue;
    if (!parentsInsideWorktree(record.workTree, rel)) continue;
    try {
      if (lstatSync(join(record.workTree, rel)).isSymbolicLink()) {
        out.push(rel);
      }
    } catch {
      // Disappeared concurrently.
    }
  }
  return out;
}

/**
 * Build a git tree object representing the entire worktree state (tracked files
 * + non-ignored regular untracked files up to `maxUntrackedBytes`) using a
 * temporary `GIT_INDEX_FILE` so the real `.git/index` is never mutated.
 */
function buildTempWorktreeTree(
  record: SafeGitRecord,
  options: {
    readonly env: NodeJS.ProcessEnv;
    /** `env`, plus where git may write the tree's objects. Never the customer's repository. */
    readonly objectEnv: NodeJS.ProcessEnv;
    readonly maxUntrackedBytes?: number;
  }
): TempTreeSnapshot {
  const { env } = options;
  const maxUntrackedBytes = options.maxUntrackedBytes ?? RUNNER_CHECKPOINT_UNTRACKED_MAX_BYTES;
  const headSha = runCheckpointSafeGit(
    record,
    ["rev-parse", "--verify", "HEAD^{commit}"],
    env
  ).trim();
  if (!isSafeGitObjectName(headSha)) {
    throw new Error("Worktree HEAD is not a valid commit.");
  }

  const tempDir = mkdtempSync(join(tmpdir(), "clawql-ckpt-idx-"));
  const tempIndex = join(tempDir, "index");
  const idxEnv: NodeJS.ProcessEnv = { ...options.objectEnv, GIT_INDEX_FILE: tempIndex };
  try {
    runCheckpointSafeGit(record, ["read-tree", headSha], idxEnv);
    runCheckpointSafeGit(record, ["add", "-u"], idxEnv);

    const untrackedRaw = runCheckpointSafeGit(
      record,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      env
    );
    const stageable: string[] = [];
    const skippedPaths: string[] = [];
    const preexistingUntrackedPaths: string[] = [];
    const preexistingSymlinkPaths: string[] = [];
    let untrackedTruncated = false;
    let totalUntrackedBytes = 0;

    for (const rel of splitGitNul(untrackedRaw)) {
      if (!rel || !isSafeWorkspaceRelativePath(rel, record.workTree)) continue;
      if (!parentsInsideWorktree(record.workTree, rel)) continue;
      const abs = join(record.workTree, rel);
      let info;
      try {
        info = lstatSync(abs);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) {
        // Record pre-existing symlinks without following or staging their targets.
        preexistingSymlinkPaths.push(rel);
        continue;
      }
      if (!info.isFile()) continue;
      // Record EVERY pre-existing untracked regular file (including oversized files
      // skipped due to the 25 MiB cap) so rewind NEVER deletes customer files.
      preexistingUntrackedPaths.push(rel);
      if (totalUntrackedBytes + info.size > maxUntrackedBytes) {
        untrackedTruncated = true;
        skippedPaths.push(rel);
        continue;
      }
      totalUntrackedBytes += info.size;
      stageable.push(rel);
    }

    for (let i = 0; i < stageable.length; i += GIT_ADD_CHUNK_SIZE) {
      const chunk = stageable.slice(i, i + GIT_ADD_CHUNK_SIZE);
      runCheckpointSafeGit(record, ["add", "--", ...chunk], idxEnv);
    }

    const treeHash = runCheckpointSafeGit(record, ["write-tree"], idxEnv).trim();
    if (!isSafeGitObjectName(treeHash)) {
      throw new Error("Could not write checkpoint tree.");
    }
    return {
      headSha,
      treeHash,
      untrackedTruncated,
      skippedPaths,
      preexistingUntrackedPaths,
      preexistingSymlinkPaths,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export type CapturedGitCheckpoint = {
  readonly commitHash: string;
  readonly headSha: string;
  readonly treeHash: string;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
  readonly preexistingUntrackedPaths: readonly string[];
  readonly preexistingSymlinkPaths: readonly string[];
  readonly preexistingIgnoredPaths: readonly string[];
};

function parsePorcelainWithIgnoredZ(
  stdout: string,
  workTree: string
): {
  readonly hasNonIgnoredChanges: boolean;
  readonly preexistingIgnoredPaths: readonly string[];
} {
  const tokens = splitGitNul(stdout);
  let hasNonIgnoredChanges = false;
  const ignored: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i] ?? "";
    if (!entry) continue;
    if (entry.startsWith("!! ")) {
      const rawPath = entry.slice(3);
      if (!rawPath) continue;
      const trimmed = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
      if (!trimmed || !isSafeWorkspaceRelativePath(trimmed, workTree)) continue;
      ignored.push(rawPath.endsWith("/") ? `${trimmed}/` : trimmed);
      continue;
    }
    hasNonIgnoredChanges = true;
    const x = entry[0] ?? "";
    const y = entry[1] ?? "";
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
    }
  }
  return {
    hasNonIgnoredChanges,
    preexistingIgnoredPaths: [...new Set(ignored)].sort(),
  };
}

function isProtectedByPreexistingIgnored(
  path: string,
  preexistingIgnoredPaths: readonly string[] | undefined
): boolean {
  if (!preexistingIgnoredPaths || preexistingIgnoredPaths.length === 0) return false;
  for (const entry of preexistingIgnoredPaths) {
    if (!entry) continue;
    if (entry.endsWith("/")) {
      if (path.startsWith(entry) || path === entry.slice(0, -1)) return true;
    } else if (path === entry || path.startsWith(`${entry}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Capture the complete worktree state (tracked edits + non-ignored untracked
 * regular file contents) into an immutable git commit object without mutating
 * the real `.git/index`. Always records `preexistingIgnoredPaths` (via
 * `--ignored=matching`) even on the clean-worktree fast path so a turn that
 * edits `.gitignore` can never cause rewind to delete pre-existing ignored files.
 */
export function captureGitCheckpointCommit(
  record: SafeGitRecord,
  options?: { readonly env?: NodeJS.ProcessEnv; readonly maxUntrackedBytes?: number }
): CapturedGitCheckpoint {
  const env = options?.env ?? process.env;
  const headSha = runCheckpointSafeGit(
    record,
    ["rev-parse", "--verify", "HEAD^{commit}"],
    env
  ).trim();
  if (!isSafeGitObjectName(headSha)) {
    throw new Error("Worktree HEAD is not a valid commit.");
  }
  const porcelain = runCheckpointSafeGit(
    record,
    ["status", "--porcelain=v1", "--ignored=matching", "-uall", "-z"],
    env
  );
  const parsed = parsePorcelainWithIgnoredZ(porcelain, record.workTree);
  if (!parsed.hasNonIgnoredChanges) {
    return {
      commitHash: headSha,
      headSha,
      treeHash: headSha,
      untrackedTruncated: false,
      skippedPaths: [],
      preexistingUntrackedPaths: [],
      preexistingSymlinkPaths: [],
      preexistingIgnoredPaths: parsed.preexistingIgnoredPaths,
    };
  }
  const objectEnv = checkpointWriteEnv(record, env);
  const snap = buildTempWorktreeTree(record, {
    env,
    objectEnv,
    maxUntrackedBytes: options?.maxUntrackedBytes,
  });
  const commitEnv: NodeJS.ProcessEnv = {
    ...objectEnv,
    GIT_AUTHOR_NAME: "Ontologiql Runner",
    GIT_AUTHOR_EMAIL: "runner@ontologiql.local",
    GIT_COMMITTER_NAME: "Ontologiql Runner",
    GIT_COMMITTER_EMAIL: "runner@ontologiql.local",
  };
  const commitHash = runCheckpointSafeGit(
    record,
    ["commit-tree", snap.treeHash, "-p", snap.headSha, "-m", "clawql checkpoint"],
    commitEnv
  ).trim();
  if (!isSafeGitObjectName(commitHash)) {
    throw new Error("Could not create checkpoint commit.");
  }
  return {
    commitHash,
    headSha: snap.headSha,
    treeHash: snap.treeHash,
    untrackedTruncated: snap.untrackedTruncated,
    skippedPaths: snap.skippedPaths,
    preexistingUntrackedPaths: snap.preexistingUntrackedPaths,
    preexistingSymlinkPaths: snap.preexistingSymlinkPaths,
    preexistingIgnoredPaths: parsed.preexistingIgnoredPaths,
  };
}

export function buildUntrackedTruncatedWarning(skippedPaths: readonly string[]): string {
  const limitMb = Math.round(RUNNER_CHECKPOINT_UNTRACKED_MAX_BYTES / (1024 * 1024));
  const preview = skippedPaths.slice(0, 5).join(", ");
  const extra = skippedPaths.length > 5 ? ` and ${skippedPaths.length - 5} more` : "";
  return skippedPaths.length > 0
    ? `Some untracked files exceeded the ${limitMb} MB checkpoint limit and were not saved in this checkpoint (${preview}${extra}). Rewinding will not restore those skipped files.`
    : `Some untracked files exceeded the ${limitMb} MB checkpoint limit and were not saved in this checkpoint.`;
}

/** `diff-tree --raw -z` between the live tree and a checkpoint. */
function parseRawDiffTreeZ(stdout: string): Array<{
  readonly code: string;
  readonly path: string;
  /** The file content a restore needs. Null for a delete or a submodule. */
  readonly restoredBlob: string | null;
}> {
  const tokens = splitGitNul(stdout);
  const out: Array<{ code: string; path: string; restoredBlob: string | null }> = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [, mode = "", , blob = "", code = ""] = (tokens[i] ?? "").split(" ");
    const path = tokens[i + 1] ?? "";
    const isFile = !code.startsWith("D") && mode !== "160000";
    out.push({ code, path, restoredBlob: isFile ? blob : null });
  }
  return out;
}

function hasAllObjects(
  record: SafeGitRecord,
  names: readonly string[],
  env: NodeJS.ProcessEnv
): boolean {
  if (names.length === 0) return true;
  const raw = runCheckpointSafeGit(
    record,
    ["cat-file", "--batch-check=%(objecttype)"],
    env,
    `${names.join("\n")}\n`
  );
  return !/ missing$/m.test(raw);
}

/**
 * Compute the exact list of files that rewinding to `checkpointCommit` will
 * restore or delete, including untracked files whose contents were saved in the
 * checkpoint commit.
 */
export function previewGitCheckpointRewind(
  record: SafeGitRecord,
  input: {
    readonly checkpointId: string;
    readonly checkpointCommit: string;
    readonly anchorRef?: string | null;
    readonly untrackedTruncated?: boolean;
    readonly skippedPaths?: readonly string[];
    readonly preexistingUntrackedPaths?: readonly string[];
    readonly preexistingSymlinkPaths?: readonly string[];
    readonly preexistingIgnoredPaths?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly maxChanges?: number;
  }
): RunnerRewindPreviewResult {
  const sha = input.checkpointCommit.trim();
  const env = input.env ?? process.env;
  requireIntactCheckpoint(record, sha, { anchorRef: input.anchorRef, env });

  const protectedPaths = new Set<string>([
    ...(input.preexistingUntrackedPaths ?? []),
    ...(input.skippedPaths ?? []),
  ]);
  const preexistingSymlinks = new Set<string>(input.preexistingSymlinkPaths ?? []);
  const preexistingIgnored = input.preexistingIgnoredPaths ?? [];
  const isProtectedFromDelete = (path: string): boolean =>
    protectedPaths.has(path) || isProtectedByPreexistingIgnored(path, preexistingIgnored);

  const raw = withThrowawayObjects(record, env, (objectEnv) => {
    const live = buildTempWorktreeTree(record, { env, objectEnv });
    return runCheckpointSafeGit(
      record,
      ["diff-tree", "-r", "--raw", "--no-abbrev", "-z", "--no-renames", live.treeHash, sha],
      objectEnv
    );
  });

  const files: RunnerRewindPreviewFile[] = [];
  const seen = new Set<string>();
  const rows = parseRawDiffTreeZ(raw);
  const needed = rows.flatMap((row) => (row.restoredBlob ? [row.restoredBlob] : []));
  if (!hasAllObjects(record, needed, checkpointReadEnv(record, env))) {
    throw new Error(CHECKPOINT_FILES_MISSING);
  }
  for (const row of rows) {
    if (!row.path || !isSafeWorkspaceRelativePath(row.path, record.workTree)) continue;
    if (row.code.startsWith("D")) {
      // NEVER list or delete a file that already existed before the checkpoint
      // (whether skipped by the 25 MiB limit or previously ignored by .gitignore!).
      if (isProtectedFromDelete(row.path)) continue;
      files.push({ path: row.path, action: "delete" });
      seen.add(row.path);
    } else if (row.code.startsWith("A") || row.code.startsWith("M") || row.code.startsWith("T")) {
      files.push({ path: row.path, action: "restore" });
      seen.add(row.path);
    }
  }

  // Detect symlinks created after the checkpoint (via lstat, never following targets)
  // so rewind unlinks the symlink itself without touching its target.
  for (const symlinkPath of listSafeUntrackedSymlinkPaths(record, env)) {
    if (seen.has(symlinkPath)) continue;
    if (preexistingSymlinks.has(symlinkPath) || isProtectedFromDelete(symlinkPath)) continue;
    files.push({ path: symlinkPath, action: "delete" });
    seen.add(symlinkPath);
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const maxChanges = input.maxChanges ?? GIT_DIFF_MAX_CHANGES;
  const truncated = files.length > maxChanges;
  const skippedPaths = input.skippedPaths ?? [];
  const untrackedTruncated = input.untrackedTruncated === true;
  return {
    checkpointId: input.checkpointId,
    files: files.slice(0, maxChanges),
    truncated,
    untrackedTruncated,
    skippedPaths,
    warning: untrackedTruncated ? buildUntrackedTruncatedWarning(skippedPaths) : null,
  };
}

export type ApplyGitCheckpointResult = {
  readonly paths: readonly string[];
  readonly restored: number;
  readonly deleted: number;
  readonly droppedUnsafe: number;
};

/**
 * Restore the worktree to `checkpointCommit` (both tracked and untracked files
 * captured in the checkpoint tree) WITHOUT mutating the customer's `.git/index`
 * when HEAD has not moved. Never deletes pre-existing untracked or ignored files
 * (including oversized skipped files or files un-ignored by `.gitignore` edits),
 * and unlinks turn-created symlinks without touching their targets.
 */
export function applyGitCheckpointCommit(
  record: SafeGitRecord,
  input: {
    readonly checkpointId: string;
    readonly checkpointCommit: string;
    readonly beforeHeadSha?: string | null;
    readonly anchorRef?: string | null;
    readonly skippedPaths?: readonly string[];
    readonly preexistingUntrackedPaths?: readonly string[];
    readonly preexistingSymlinkPaths?: readonly string[];
    readonly preexistingIgnoredPaths?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  }
): ApplyGitCheckpointResult {
  const sha = input.checkpointCommit.trim();
  const env = input.env ?? process.env;

  const protectedPaths = new Set<string>([
    ...(input.preexistingUntrackedPaths ?? []),
    ...(input.skippedPaths ?? []),
  ]);
  const preexistingIgnored = input.preexistingIgnoredPaths ?? [];
  const isProtectedFromDelete = (path: string): boolean =>
    protectedPaths.has(path) || isProtectedByPreexistingIgnored(path, preexistingIgnored);

  const preview = previewGitCheckpointRewind(record, {
    checkpointId: input.checkpointId,
    checkpointCommit: sha,
    anchorRef: input.anchorRef,
    skippedPaths: input.skippedPaths,
    preexistingUntrackedPaths: input.preexistingUntrackedPaths,
    preexistingSymlinkPaths: input.preexistingSymlinkPaths,
    preexistingIgnoredPaths: input.preexistingIgnoredPaths,
    env: input.env,
    maxChanges: Number.MAX_SAFE_INTEGER,
  });

  // If the agent committed on the worktree branch during the rewound turn, move
  // HEAD back to beforeHeadSha before restoring working-tree files.
  const beforeHead = input.beforeHeadSha?.trim() ?? "";
  if (beforeHead && isSafeGitObjectName(beforeHead)) {
    const currentHead = runCheckpointSafeGit(
      record,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      input.env
    ).trim();
    if (currentHead.toLowerCase() !== beforeHead.toLowerCase()) {
      if (!returnCommitToRepository(record, beforeHead, env)) {
        throw new Error(
          "The commit this thread was on before that turn is no longer in the project. Nothing was changed."
        );
      }
      runCheckpointSafeGit(record, ["reset", "--mixed", beforeHead], input.env);
    }
  }

  const restorePaths: string[] = [];
  const deletePaths: string[] = [];
  let droppedUnsafe = 0;

  for (const item of preview.files) {
    if (!isSafeWorkspaceRelativePath(item.path, record.workTree)) {
      droppedUnsafe += 1;
      continue;
    }
    if (item.action === "restore") {
      restorePaths.push(item.path);
    } else {
      if (isProtectedFromDelete(item.path)) continue;
      deletePaths.push(item.path);
    }
  }

  // `git restore --source=<sha> --worktree -- <paths>` writes ONLY to the
  // working tree and never mutates `.git/index`!
  for (let i = 0; i < restorePaths.length; i += GIT_ADD_CHUNK_SIZE) {
    const chunk = restorePaths.slice(i, i + GIT_ADD_CHUNK_SIZE);
    runCheckpointSafeGit(
      record,
      ["restore", `--source=${sha}`, "--worktree", "--", ...chunk],
      checkpointReadEnv(record, env)
    );
  }

  let deleted = 0;
  for (const rel of deletePaths) {
    if (isProtectedFromDelete(rel) || !parentsInsideWorktree(record.workTree, rel)) {
      droppedUnsafe += 1;
      continue;
    }
    try {
      // `unlinkSync` removes a regular file or the symlink itself without touching its target.
      unlinkSync(join(record.workTree, rel));
      deleted += 1;
    } catch {
      // Already gone.
    }
  }

  return {
    paths: preview.files.map((f) => f.path),
    restored: restorePaths.length,
    deleted,
    droppedUnsafe,
  };
}

function truncateDiffText(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_DIFF_BYTES) return text;
  return `[diff truncated — exceeds ${MAX_DIFF_BYTES} bytes]`;
}

function synthesizeSafeUntrackedDiff(root: string, path: string): string | null {
  const body = readSafeWorktreeUntrackedBody(root, path);
  if (body == null) return null;
  const lines = body
    .split("\n")
    .map((line) => `+${line}`)
    .join("\n");
  return truncateDiffText(`--- /dev/null\n+++ b/${path}\n${lines}`);
}

function gitDiffWorktreeText(input: {
  readonly record: SafeGitRecord;
  readonly path: string;
  readonly baseRef?: string | null;
  readonly hideWhitespace?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const diffArgs = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    ...(input.hideWhitespace ? ["-w"] : []),
    ...(input.baseRef ? [input.baseRef] : []),
    "--",
    input.path,
  ];
  try {
    const stdout = runCheckpointSafeGit(input.record, diffArgs, input.env);
    if (stdout.trim()) return truncateDiffText(stdout);
    const synthesized = synthesizeSafeUntrackedDiff(input.record.workTree, input.path);
    return synthesized ?? `(no diff for ${input.path})`;
  } catch {
    return `(binary or unreadable: ${input.path})`;
  }
}

function mapGitStatusCode(code: string): RunnerGitChange["status"] | null {
  if (code.startsWith("A")) return "added";
  if (code.startsWith("D")) return "removed";
  if (
    code.startsWith("M") ||
    code.startsWith("T") ||
    code.startsWith("R") ||
    code.startsWith("C")
  ) {
    return "changed";
  }
  return null;
}

export type GitDiffResult = {
  readonly changes: readonly RunnerGitChange[];
  readonly truncated: boolean;
};

function listSafeUntrackedPaths(record: SafeGitRecord, env?: NodeJS.ProcessEnv): string[] {
  try {
    const stdout = runCheckpointSafeGit(
      record,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      env
    );
    return splitGitNul(stdout).filter(
      (path) => path && !path.endsWith("/") && isSafeWorkspaceRelativePath(path, record.workTree)
    );
  } catch {
    return [];
  }
}

function collectGitNameStatusChanges(input: {
  readonly record: SafeGitRecord;
  readonly nameStatus: string;
  readonly authoredBy: RunnerGitChange["authoredBy"];
  readonly baseRef?: string | null;
  readonly hideWhitespace?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): RunnerGitChange[] {
  const changes: RunnerGitChange[] = [];
  for (const row of parseGitNameStatusZ(input.nameStatus)) {
    const status = mapGitStatusCode(row.code);
    if (!status) continue;
    const path = row.path;
    if (!path || !isSafeWorkspaceRelativePath(path, input.record.workTree)) continue;
    if (status !== "removed" && !parentsInsideWorktree(input.record.workTree, path)) continue;
    const diff = gitDiffWorktreeText({
      record: input.record,
      path,
      baseRef: input.baseRef,
      hideWhitespace: input.hideWhitespace,
      env: input.env,
    });
    changes.push({
      path,
      status,
      diff: status === "removed" && diff === `(no diff for ${path})` ? `(removed ${path})` : diff,
      authoredBy: input.authoredBy,
    });
  }
  return changes;
}

function appendUntrackedChanges(
  record: SafeGitRecord,
  untrackedPaths: readonly string[],
  authoredBy: RunnerGitChange["authoredBy"],
  changes: RunnerGitChange[]
): void {
  const seen = new Set(changes.map((row) => row.path));
  for (const path of untrackedPaths) {
    if (seen.has(path)) continue;
    if (!parentsInsideWorktree(record.workTree, path)) continue;
    const diff = synthesizeSafeUntrackedDiff(record.workTree, path);
    if (diff == null) continue;
    changes.push({ path, status: "added", diff, authoredBy });
  }
}

function capGitChanges(
  changes: RunnerGitChange[],
  maxChanges = GIT_DIFF_MAX_CHANGES
): GitDiffResult {
  const truncated = changes.length > maxChanges;
  return { changes: changes.slice(0, maxChanges), truncated };
}

/**
 * Diff the live worktree (including untracked files) against a captured
 * checkpoint commit (turn scope).
 */
export function diffAgainstGitCheckpoint(
  record: SafeGitRecord,
  checkpointCommit: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly authoredBy?: RunnerGitChange["authoredBy"];
    readonly maxChanges?: number;
    readonly hideWhitespace?: boolean;
  } = {}
): GitDiffResult {
  const ref = checkpointCommit.trim();
  if (!isSafeGitObjectName(ref)) {
    throw new Error("Checkpoint git ref is not a safe object name.");
  }
  const env = options.env ?? process.env;
  requireIntactCheckpoint(record, ref, { env });
  return withThrowawayObjects(record, env, (objectEnv) =>
    diffLiveTreeAgainst(record, ref, { ...options, env, objectEnv })
  );
}

function diffLiveTreeAgainst(
  record: SafeGitRecord,
  ref: string,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly objectEnv: NodeJS.ProcessEnv;
    readonly authoredBy?: RunnerGitChange["authoredBy"];
    readonly maxChanges?: number;
    readonly hideWhitespace?: boolean;
  }
): GitDiffResult {
  const authoredBy = options.authoredBy ?? "agent";
  const live = buildTempWorktreeTree(record, options);
  const nameStatus = runCheckpointSafeGit(
    record,
    [
      "diff-tree",
      "-r",
      "--name-status",
      "-z",
      "--find-renames",
      "--no-ext-diff",
      "--no-textconv",
      ref,
      live.treeHash,
    ],
    options.objectEnv
  );
  const changes: RunnerGitChange[] = [];
  for (const row of parseGitNameStatusZ(nameStatus)) {
    const status = mapGitStatusCode(row.code);
    if (!status) continue;
    const path = row.path;
    if (!path || !isSafeWorkspaceRelativePath(path, record.workTree)) continue;
    if (status !== "removed" && !parentsInsideWorktree(record.workTree, path)) continue;
    let diff: string;
    try {
      const stdout = runCheckpointSafeGit(
        record,
        [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          ...(options.hideWhitespace ? ["-w"] : []),
          ref,
          live.treeHash,
          "--",
          path,
        ],
        options.objectEnv
      );
      diff = stdout.trim() ? truncateDiffText(stdout) : `(no diff for ${path})`;
    } catch {
      diff = `(binary or unreadable: ${path})`;
    }
    changes.push({
      path,
      status,
      diff: status === "removed" && diff === `(no diff for ${path})` ? `(removed ${path})` : diff,
      authoredBy,
    });
  }
  // Surface symlink untracked entries safely (showing `symlink -> target`, never reading target).
  const seen = new Set(changes.map((c) => c.path));
  for (const rel of listSafeUntrackedPaths(record, options.env)) {
    if (seen.has(rel)) continue;
    const abs = join(record.workTree, rel);
    try {
      if (!lstatSync(abs).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const diff = synthesizeSafeUntrackedDiff(record.workTree, rel);
    if (diff != null) changes.push({ path: rel, status: "added", diff, authoredBy });
  }
  return capGitChanges(changes, options.maxChanges);
}

/** Uncommitted worktree edits (staged + unstaged vs HEAD) plus untracked files. */
export function diffGitUnstaged(
  record: SafeGitRecord,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly authoredBy?: RunnerGitChange["authoredBy"];
    readonly hideWhitespace?: boolean;
    readonly maxChanges?: number;
  } = {}
): GitDiffResult {
  const authoredBy = options.authoredBy ?? "agent";
  let headRef: string | null = null;
  try {
    const resolved = runCheckpointSafeGit(
      record,
      ["rev-parse", "--verify", "HEAD"],
      options.env
    ).trim();
    if (resolved && isSafeGitObjectName(resolved)) headRef = resolved;
  } catch {
    headRef = null;
  }
  const nameStatus = runCheckpointSafeGit(
    record,
    [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      "--no-ext-diff",
      "--no-textconv",
      ...(headRef ? [headRef] : []),
    ],
    options.env
  );
  const changes = collectGitNameStatusChanges({
    record,
    nameStatus,
    authoredBy,
    baseRef: headRef,
    hideWhitespace: options.hideWhitespace,
    env: options.env,
  });
  appendUntrackedChanges(record, listSafeUntrackedPaths(record, options.env), authoredBy, changes);
  return capGitChanges(changes, options.maxChanges);
}

function resolveBranchBaseRef(
  record: SafeGitRecord,
  sessionId: string | undefined,
  env?: NodeJS.ProcessEnv
): string | null {
  const candidates = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];
  for (const candidate of candidates) {
    try {
      const sha = runCheckpointSafeGit(record, ["rev-parse", "--verify", candidate], env).trim();
      if (sha && isSafeGitObjectName(sha)) {
        try {
          const merge = runCheckpointSafeGit(record, ["merge-base", "HEAD", sha], env).trim();
          if (merge && isSafeGitObjectName(merge)) return merge;
        } catch {
          return sha;
        }
      }
    } catch {
      // Try next candidate.
    }
  }
  const startCommit = readSessionStartCommit({
    sessionId,
    worktree: record.workTree,
    env,
  });
  if (startCommit && isSafeGitObjectName(startCommit)) return startCommit;
  try {
    const head = runCheckpointSafeGit(record, ["rev-parse", "HEAD"], env).trim();
    return head && isSafeGitObjectName(head) ? head : null;
  } catch {
    return null;
  }
}

/** Whole-branch changes vs merge-base, plus untracked files. */
export function diffGitBranch(
  record: SafeGitRecord,
  options: {
    readonly sessionId?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly authoredBy?: RunnerGitChange["authoredBy"];
    readonly hideWhitespace?: boolean;
    readonly maxChanges?: number;
  } = {}
): GitDiffResult {
  const authoredBy = options.authoredBy ?? "agent";
  const base = resolveBranchBaseRef(record, options.sessionId, options.env);
  if (!base) {
    throw new Error("Could not resolve a branch base ref.");
  }
  const nameStatus = runCheckpointSafeGit(
    record,
    ["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", base],
    options.env
  );
  const changes = collectGitNameStatusChanges({
    record,
    nameStatus,
    authoredBy,
    baseRef: base,
    hideWhitespace: options.hideWhitespace,
    env: options.env,
  });
  appendUntrackedChanges(record, listSafeUntrackedPaths(record, options.env), authoredBy, changes);
  return capGitChanges(changes, options.maxChanges);
}
