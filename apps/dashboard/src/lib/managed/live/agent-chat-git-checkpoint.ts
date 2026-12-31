/**
 * Git before-state for Cloud Agent Chat checkpoints (launch gap L2 / Track C3).
 *
 * When the session workspace is a git repo, capture an anonymous stash object
 * (or HEAD when clean) at turn start and restore with `git restore` — not
 * `reset --hard` — so tracked files survive the ≤200-file walk cap.
 * Untracked turn additions are removed via `git status --porcelain` minus the
 * pre-turn untracked set (never a blind `git clean`).
 *
 * Changes pane: prefer `git diff` against the before-ref so monorepo turns are
 * not capped by the 40-change / 200-file walk.
 *
 * Git ops run only inside the already-asserted session workspace path (ADR 0020).
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, lstat, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { Effect } from "effect";

import { assertHostExecutionAllowed } from "@/lib/managed/live/hosted-execution-guard";

import {
  diffWorkspaceSnapshots,
  isSafeWorkspaceRelativePath,
  type WorkspaceSnapshot,
} from "@/lib/managed/live/agent-chat-workspace";
import type { AgentChatChange } from "@/lib/managed/live/agent-session-journal";

const execFileAsync = promisify(execFile);

/** Object name from `git rev-parse` / `git stash create` (40 or 64 hex). */
const GIT_OBJECT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Soft display cap for git-backed change lists (walk path stays at 40). */
export const GIT_DIFF_MAX_CHANGES = 500;

const MAX_DIFF_BYTES = 64_000;

function gitBin(env: NodeJS.ProcessEnv | undefined): string {
  return env?.CLAWQL_AGENT_CHAT_GIT_BIN?.trim() || "git";
}

async function runGit(
  env: NodeJS.ProcessEnv | undefined,
  cwd: string,
  args: readonly string[]
): Promise<{ stdout: string; stderr: string }> {
  assertHostExecutionAllowed("agentChatGit", env ?? process.env);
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

/**
 * True when `root` has a `.git` entry — either a directory (regular clone / CoW
 * copy) or a **file** (linked `git worktree`).
 *
 * The file case is load-bearing for ADR 0023: session leaves materialized via
 * `git worktree` use a `.git` *file* that points at the org base. Using
 * `access()` (not `isDirectory()`) keeps L2 capture/anchor/revert on the git
 * path. An `isDirectory()` check would silently return false for every
 * worktree session, `captureGitBeforeRef` would return null, and revert would
 * fall back to the capped file-walk path (which refuses on truncation) —
 * revert dead on real shared-base trees with nothing failing loudly.
 */
export async function workspaceHasGitDir(root: string): Promise<boolean> {
  try {
    await access(join(root, ".git"));
    return true;
  } catch {
    return false;
  }
}

/** Linked worktree: `.git` is a file pointing at the common base store. */
export async function isLinkedGitWorktree(root: string): Promise<boolean> {
  try {
    const st = await lstat(join(root, ".git"));
    return st.isFile();
  } catch {
    return false;
  }
}

export function isSafeGitObjectName(ref: string): boolean {
  return GIT_OBJECT_NAME.test(ref.trim());
}

/**
 * Checkpoint ids are `ckpt_` + hex — validated before interpolating into a git
 * ref name (git accepts a wider charset than we want for clawql-owned refs).
 */
const CHECKPOINT_ID_RE = /^ckpt_[0-9a-f]+$/i;

export function isSafeCheckpointRefId(checkpointId: string): boolean {
  return CHECKPOINT_ID_RE.test(checkpointId.trim());
}

/**
 * Reachable ref for a stash-create object so `git gc` cannot prune it.
 *
 * Linked worktrees share the base's common ref store for `refs/clawql/…`, so
 * anchors use `refs/worktree/clawql/checkpoints/<id>` (per-worktree) when
 * `.git` is a file. Plain clones / CoW copies keep `refs/clawql/checkpoints/<id>`
 * in their private store.
 */
export function clawqlCheckpointRefName(
  checkpointId: string,
  options?: { readonly worktreeLocal?: boolean }
): string {
  const id = checkpointId.trim();
  if (!isSafeCheckpointRefId(id)) {
    throw new Error("Checkpoint id is not safe for a git ref name.");
  }
  return options?.worktreeLocal
    ? `refs/worktree/clawql/checkpoints/${id}`
    : `refs/clawql/checkpoints/${id}`;
}

export async function resolveClawqlCheckpointRefName(
  root: string,
  checkpointId: string
): Promise<string> {
  const worktreeLocal = await isLinkedGitWorktree(root);
  return clawqlCheckpointRefName(checkpointId, { worktreeLocal });
}

/**
 * Anchor `beforeGitRef` under a clawql checkpoint ref so the object stays
 * reachable past `gc.pruneExpire` / `gc --auto` (L2 defect on shared bases).
 * A gc started in the shared base does not look at a worktree's own refs, so
 * `ensureBaseCheckout` also sets `gc.pruneExpire=never` there.
 */
export async function anchorGitCheckpointRef(
  root: string,
  checkpointId: string,
  beforeGitRef: string,
  env?: NodeJS.ProcessEnv
): Promise<string> {
  const sha = beforeGitRef.trim();
  if (!isSafeGitObjectName(sha)) {
    throw new Error("Checkpoint git ref is not a safe object name.");
  }
  if (!(await workspaceHasGitDir(root))) {
    throw new Error("Workspace is not a git repository; cannot anchor checkpoint ref.");
  }
  const ref = await resolveClawqlCheckpointRefName(root, checkpointId);
  await runGit(env, root, ["update-ref", ref, sha]);
  return ref;
}

/** Drop the anchor when a checkpoint is pruned. */
export async function deleteGitCheckpointRef(
  root: string,
  checkpointId: string,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  if (!isSafeCheckpointRefId(checkpointId)) return;
  if (!(await workspaceHasGitDir(root))) return;
  const ref = await resolveClawqlCheckpointRefName(root, checkpointId);
  await runGit(env, root, ["update-ref", "-d", ref]).catch(() => undefined);
  // Legacy shared anchors (pre-worktree-local) — drop if present so pruning
  // does not leave orphaned refs in the common store after an upgrade.
  const legacy = clawqlCheckpointRefName(checkpointId, { worktreeLocal: false });
  if (legacy !== ref) {
    await runGit(env, root, ["update-ref", "-d", legacy]).catch(() => undefined);
  }
}

/**
 * List checkpoint ids anchored under `refs/worktree/clawql/checkpoints/` in a
 * linked worktree (or the private store after worktree-local anchoring).
 */
export async function listClawqlWorktreeCheckpointIds(
  root: string,
  env?: NodeJS.ProcessEnv
): Promise<string[]> {
  if (!(await workspaceHasGitDir(root))) return [];
  try {
    const { stdout } = await runGit(env, root, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/worktree/clawql/checkpoints/",
    ]);
    const ids: string[] = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("refs/worktree/clawql/checkpoints/")) continue;
      const id = trimmed.slice("refs/worktree/clawql/checkpoints/".length);
      if (isSafeCheckpointRefId(id)) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

/**
 * Explicitly delete every per-worktree clawql checkpoint anchor in `root`.
 * Call this before `git worktree remove` / prune so anchors are not silently
 * dropped by git — journal rows must be marked unrevertible separately.
 */
export async function deleteAllClawqlWorktreeCheckpointRefs(
  root: string,
  env?: NodeJS.ProcessEnv
): Promise<readonly string[]> {
  const ids = await listClawqlWorktreeCheckpointIds(root, env);
  for (const id of ids) {
    await deleteGitCheckpointRef(root, id, env);
  }
  return ids;
}

/** Paths of linked worktrees registered against a base checkout. */
export async function listGitWorktreePaths(
  baseDir: string,
  env?: NodeJS.ProcessEnv
): Promise<readonly string[]> {
  try {
    const { stdout } = await runGit(env, baseDir, ["worktree", "list", "--porcelain"]);
    const paths: string[] = [];
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        const p = line.slice("worktree ".length).trim();
        if (p && p !== baseDir) paths.push(p);
      }
    }
    return paths;
  } catch {
    return [];
  }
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
  const state = await captureGitBeforeState(root, env);
  return state?.beforeGitRef ?? null;
}

export type GitBeforeState = {
  readonly beforeGitRef: string;
  /** Untracked paths present before the turn (porcelain `??`). */
  readonly beforeUntrackedPaths: readonly string[];
  /** SHA-256 of those untracked files so a later turn diff can spot edits. */
  readonly beforeUntrackedHashes: Readonly<Record<string, string>>;
};

async function hashWorkspaceFile(root: string, path: string): Promise<string | null> {
  try {
    const body = await readFile(join(root, path));
    return createHash("sha256").update(body).digest("hex");
  } catch {
    return null;
  }
}

async function hashUntrackedPaths(
  root: string,
  paths: readonly string[]
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const path of paths) {
    const hash = await hashWorkspaceFile(root, path);
    if (hash) hashes[path] = hash;
  }
  return hashes;
}

function splitGitNul(stdout: string): string[] {
  const parts = stdout.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Parse `git diff --name-status -z`. NUL records keep the raw path, including
 * spaces, tabs, and non-ASCII, so callers never see `core.quotePath` escapes.
 */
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

/** List untracked paths (`??`) via porcelain `-z` — uncapped relative to the change-list soft cap. */
export async function listGitUntrackedPaths(
  root: string,
  env?: NodeJS.ProcessEnv
): Promise<string[]> {
  if (!(await workspaceHasGitDir(root))) return [];
  try {
    const { stdout } = await runGit(env, root, ["status", "--porcelain", "-uall", "-z"]);
    const tokens = splitGitNul(stdout);
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i] ?? "";
      // Rename/copy records carry a second path token.
      if (entry.startsWith("R") || entry.startsWith("C")) {
        i += 1;
        continue;
      }
      if (!entry.startsWith("?? ")) continue;
      const path = entry.slice(3);
      if (!path || path.endsWith("/")) continue;
      if (!isSafeWorkspaceRelativePath(path, root)) continue;
      out.push(path);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Capture before-ref + the pre-turn untracked set so revert can delete only
 * turn-introduced untracked files (porcelain delta), not a blind clean.
 */
export async function captureGitBeforeState(
  root: string,
  env?: NodeJS.ProcessEnv
): Promise<GitBeforeState | null> {
  if (!(await workspaceHasGitDir(root))) return null;
  try {
    let beforeGitRef: string | null = null;
    const stash = (await runGit(env, root, ["stash", "create"])).stdout.trim();
    if (stash && isSafeGitObjectName(stash)) beforeGitRef = stash;
    else {
      const head = (await runGit(env, root, ["rev-parse", "HEAD"])).stdout.trim();
      if (head && isSafeGitObjectName(head)) beforeGitRef = head;
    }
    if (!beforeGitRef) return null;
    const beforeUntrackedPaths = await listGitUntrackedPaths(root, env);
    const beforeUntrackedHashes = await hashUntrackedPaths(root, beforeUntrackedPaths);
    return { beforeGitRef, beforeUntrackedPaths, beforeUntrackedHashes };
  } catch {
    return null;
  }
}

export const captureGitBeforeRefEffect = (
  root: string,
  env?: NodeJS.ProcessEnv
): Effect.Effect<string | null, never> => Effect.promise(() => captureGitBeforeRef(root, env));

function truncateDiffText(text: string): { text: string; kind: "text" | "too_large" } {
  if (Buffer.byteLength(text, "utf8") <= MAX_DIFF_BYTES) {
    return { text, kind: "text" };
  }
  return {
    text: `[diff truncated — exceeds ${MAX_DIFF_BYTES} bytes]`,
    kind: "too_large",
  };
}

async function gitDiffText(
  env: NodeJS.ProcessEnv | undefined,
  root: string,
  ref: string,
  path: string
): Promise<{ text: string; kind: "text" | "binary" | "too_large" }> {
  try {
    const { stdout } = await runGit(env, root, ["diff", "--no-color", ref, "--", path]);
    if (!stdout.trim()) {
      // Untracked or empty — synthesize from worktree when present.
      try {
        const body = await readFile(join(root, path), "utf8");
        const synthesized = `--- /dev/null\n+++ b/${path}\n${body
          .split("\n")
          .map((line) => `+${line}`)
          .join("\n")}`;
        return truncateDiffText(synthesized);
      } catch {
        return { text: `(no diff for ${path})`, kind: "text" };
      }
    }
    return truncateDiffText(stdout);
  } catch {
    return { text: `(binary or unreadable: ${path})`, kind: "binary" };
  }
}

export type GitDiffResult = {
  readonly changes: readonly AgentChatChange[];
  readonly truncated: boolean;
};

/**
 * Diff the live worktree (+ untracked) against a captured before-ref.
 * Prefer this over the file-walk snapshot for the Changes pane on git workspaces.
 */
export async function diffAgainstGitRef(
  root: string,
  beforeGitRef: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly authoredBy?: AgentChatChange["authoredBy"];
    readonly maxChanges?: number;
    /** When set, pre-turn untracked paths are omitted unless their content changed. */
    readonly beforeUntrackedPaths?: readonly string[] | null;
    readonly beforeUntrackedHashes?: Readonly<Record<string, string>> | null;
  } = {}
): Promise<GitDiffResult> {
  const ref = beforeGitRef.trim();
  if (!isSafeGitObjectName(ref)) {
    throw new Error("Checkpoint git ref is not a safe object name.");
  }
  if (!(await workspaceHasGitDir(root))) {
    throw new Error("Workspace is not a git repository; cannot diff against beforeGitRef.");
  }

  const authoredBy = options.authoredBy ?? "agent";
  const maxChanges = options.maxChanges ?? GIT_DIFF_MAX_CHANGES;
  const changes: AgentChatChange[] = [];

  const nameStatus = (
    await runGit(options.env, root, ["diff", "--name-status", "-z", "--find-renames", ref])
  ).stdout;
  for (const row of parseGitNameStatusZ(nameStatus)) {
    const code = row.code;
    if (code.startsWith("R") || code.startsWith("C")) {
      const to = row.path;
      if (!to || !isSafeWorkspaceRelativePath(to, root)) continue;
      const diff = await gitDiffText(options.env, root, ref, to);
      changes.push({
        path: to,
        status: "renamed",
        diff: diff.text,
        kind: diff.kind,
        renamedFrom: row.renamedFrom,
        authoredBy,
      });
      continue;
    }
    const path = row.path;
    if (!path || !isSafeWorkspaceRelativePath(path, root)) continue;
    if (code.startsWith("A")) {
      const diff = await gitDiffText(options.env, root, ref, path);
      changes.push({
        path,
        status: "added",
        diff: diff.text,
        kind: diff.kind,
        renamedFrom: null,
        authoredBy,
      });
    } else if (code.startsWith("D")) {
      changes.push({
        path,
        status: "removed",
        diff: `(removed ${path})`,
        kind: "text",
        renamedFrom: null,
        authoredBy,
      });
    } else if (code.startsWith("M") || code.startsWith("T")) {
      const diff = await gitDiffText(options.env, root, ref, path);
      changes.push({
        path,
        status: "changed",
        diff: diff.text,
        kind: diff.kind,
        renamedFrom: null,
        authoredBy,
      });
    }
  }

  // Untracked files are invisible to `git diff <ref>`. A turn diff keeps only
  // the porcelain delta: new untracked paths, plus pre-turn untracked files
  // whose content hash changed. Without a before-set, every current untracked
  // path is treated as an addition (branch / unstaged callers).
  const untracked = await listGitUntrackedPaths(root, options.env);
  const seen = new Set(changes.map((c) => c.path));
  const beforeUntracked = options.beforeUntrackedPaths
    ? new Set(options.beforeUntrackedPaths)
    : null;
  const beforeHashes = options.beforeUntrackedHashes ?? null;
  for (const path of untracked) {
    if (seen.has(path)) continue;
    let status: AgentChatChange["status"] = "added";
    if (beforeUntracked?.has(path)) {
      const previous = beforeHashes?.[path];
      const current = await hashWorkspaceFile(root, path);
      if (!previous || !current || previous === current) continue;
      status = "changed";
    }
    const diff = await gitDiffText(options.env, root, ref, path);
    changes.push({
      path,
      status,
      diff: diff.text,
      kind: diff.kind,
      renamedFrom: null,
      authoredBy,
    });
  }

  const truncated = changes.length > maxChanges;
  return {
    changes: changes.slice(0, maxChanges),
    truncated,
  };
}

export type TurnDiffResult = GitDiffResult & {
  readonly source: "git" | "walk";
  readonly fallbackNote: string | null;
};

/**
 * Prefer git diff against the turn before-ref. Walk only when the workspace
 * has no git ref, or git diff fails — and then say so.
 */
export async function diffTurnWorkspace(input: {
  readonly workspace: string;
  readonly before: WorkspaceSnapshot;
  readonly after: WorkspaceSnapshot;
  readonly beforeGitRef?: string | null;
  readonly beforeUntrackedPaths?: readonly string[] | null;
  readonly beforeUntrackedHashes?: Readonly<Record<string, string>> | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly authoredBy?: AgentChatChange["authoredBy"];
}): Promise<TurnDiffResult> {
  const authoredBy = input.authoredBy ?? "agent";
  const beforeGitRef = input.beforeGitRef?.trim() || null;
  if (beforeGitRef) {
    try {
      const git = await diffAgainstGitRef(input.workspace, beforeGitRef, {
        env: input.env,
        authoredBy,
        beforeUntrackedPaths: input.beforeUntrackedPaths,
        beforeUntrackedHashes: input.beforeUntrackedHashes,
      });
      return { ...git, source: "git", fallbackNote: null };
    } catch (error) {
      const walk = diffWorkspaceSnapshots(input.before, input.after, { authoredBy });
      const reason = error instanceof Error ? error.message : String(error);
      return {
        changes: walk.changes,
        truncated: walk.truncated,
        source: "walk",
        fallbackNote: `Git diff failed (${reason}); used the file walk.`,
      };
    }
  }
  const walk = diffWorkspaceSnapshots(input.before, input.after, { authoredBy });
  const gitWorkspace = await workspaceHasGitDir(input.workspace);
  return {
    changes: walk.changes,
    truncated: walk.truncated,
    source: "walk",
    // A git workspace with no before-ref means capture failed. Say so; a
    // silent walk looks like a complete non-git diff.
    fallbackNote: gitWorkspace ? "Git before-state was unavailable; used the file walk." : null,
  };
}

async function gitDiffWorktreeText(
  env: NodeJS.ProcessEnv | undefined,
  root: string,
  path: string,
  baseRef?: string | null
): Promise<{ text: string; kind: "text" | "binary" | "too_large" }> {
  const args = baseRef
    ? ["diff", "--no-color", baseRef, "--", path]
    : ["diff", "--no-color", "--", path];
  try {
    const { stdout } = await runGit(env, root, args);
    if (!stdout.trim()) {
      try {
        const body = await readFile(join(root, path), "utf8");
        const synthesized = `--- /dev/null\n+++ b/${path}\n${body
          .split("\n")
          .map((line) => `+${line}`)
          .join("\n")}`;
        return truncateDiffText(synthesized);
      } catch {
        return { text: `(no diff for ${path})`, kind: "text" };
      }
    }
    return truncateDiffText(stdout);
  } catch {
    return { text: `(binary or unreadable: ${path})`, kind: "binary" };
  }
}

async function collectGitNameStatusChanges(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly root: string;
  readonly nameStatus: string;
  readonly authoredBy: AgentChatChange["authoredBy"];
  readonly baseRef?: string | null;
}): Promise<AgentChatChange[]> {
  const changes: AgentChatChange[] = [];
  for (const row of parseGitNameStatusZ(input.nameStatus)) {
    const code = row.code;
    if (code.startsWith("R") || code.startsWith("C")) {
      const to = row.path;
      if (!to || !isSafeWorkspaceRelativePath(to, input.root)) continue;
      const diff = await gitDiffWorktreeText(input.env, input.root, to, input.baseRef);
      changes.push({
        path: to,
        status: "renamed",
        diff: diff.text,
        kind: diff.kind,
        renamedFrom: row.renamedFrom,
        authoredBy: input.authoredBy,
      });
      continue;
    }
    const path = row.path;
    if (!path || !isSafeWorkspaceRelativePath(path, input.root)) continue;
    if (code.startsWith("A")) {
      const diff = await gitDiffWorktreeText(input.env, input.root, path, input.baseRef);
      changes.push({
        path,
        status: "added",
        diff: diff.text,
        kind: diff.kind,
        renamedFrom: null,
        authoredBy: input.authoredBy,
      });
    } else if (code.startsWith("D")) {
      changes.push({
        path,
        status: "removed",
        diff: `(removed ${path})`,
        kind: "text",
        renamedFrom: null,
        authoredBy: input.authoredBy,
      });
    } else if (code.startsWith("M") || code.startsWith("T")) {
      const diff = await gitDiffWorktreeText(input.env, input.root, path, input.baseRef);
      changes.push({
        path,
        status: "changed",
        diff: diff.text,
        kind: diff.kind,
        renamedFrom: null,
        authoredBy: input.authoredBy,
      });
    }
  }
  return changes;
}

async function appendUntrackedChanges(
  root: string,
  env: NodeJS.ProcessEnv | undefined,
  authoredBy: AgentChatChange["authoredBy"],
  changes: AgentChatChange[]
): Promise<void> {
  const untracked = await listGitUntrackedPaths(root, env);
  const seen = new Set(changes.map((row) => row.path));
  for (const path of untracked) {
    if (seen.has(path)) continue;
    const diff = await gitDiffWorktreeText(env, root, path);
    changes.push({
      path,
      status: "added",
      diff: diff.text,
      kind: diff.kind,
      renamedFrom: null,
      authoredBy,
    });
  }
}

function capGitChanges(
  changes: AgentChatChange[],
  maxChanges = GIT_DIFF_MAX_CHANGES
): GitDiffResult {
  const truncated = changes.length > maxChanges;
  return { changes: changes.slice(0, maxChanges), truncated };
}

/** Unstaged worktree edits plus untracked files. */
export async function diffGitUnstaged(
  root: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly authoredBy?: AgentChatChange["authoredBy"];
  } = {}
): Promise<GitDiffResult> {
  if (!(await workspaceHasGitDir(root))) {
    throw new Error("Workspace is not a git repository; cannot list unstaged changes.");
  }
  const authoredBy = options.authoredBy ?? "agent";
  const nameStatus = (
    await runGit(options.env, root, ["diff", "--name-status", "-z", "--find-renames"])
  ).stdout;
  const changes = await collectGitNameStatusChanges({
    env: options.env,
    root,
    nameStatus,
    authoredBy,
  });
  await appendUntrackedChanges(root, options.env, authoredBy, changes);
  return capGitChanges(changes);
}

async function resolveBranchBaseRef(root: string, env?: NodeJS.ProcessEnv): Promise<string | null> {
  const candidates = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];
  for (const candidate of candidates) {
    try {
      const { stdout } = await runGit(env, root, ["rev-parse", "--verify", candidate]);
      const sha = stdout.trim();
      if (sha && isSafeGitObjectName(sha)) {
        try {
          const merge = (await runGit(env, root, ["merge-base", "HEAD", sha])).stdout.trim();
          if (merge && isSafeGitObjectName(merge)) return merge;
        } catch {
          return sha;
        }
      }
    } catch {
      // Try the next candidate.
    }
  }
  try {
    const head = (await runGit(env, root, ["rev-parse", "HEAD"])).stdout.trim();
    return head && isSafeGitObjectName(head) ? head : null;
  } catch {
    return null;
  }
}

/** Whole-branch changes vs merge-base, plus untracked files. */
export async function diffGitBranch(
  root: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly authoredBy?: AgentChatChange["authoredBy"];
  } = {}
): Promise<GitDiffResult> {
  if (!(await workspaceHasGitDir(root))) {
    throw new Error("Workspace is not a git repository; cannot list branch changes.");
  }
  const authoredBy = options.authoredBy ?? "agent";
  const base = await resolveBranchBaseRef(root, options.env);
  if (!base) {
    throw new Error("Could not resolve a branch base ref.");
  }
  const nameStatus = (
    await runGit(options.env, root, ["diff", "--name-status", "-z", "--find-renames", base])
  ).stdout;
  const changes = await collectGitNameStatusChanges({
    env: options.env,
    root,
    nameStatus,
    authoredBy,
    baseRef: base,
  });
  await appendUntrackedChanges(root, options.env, authoredBy, changes);
  return capGitChanges(changes);
}

export type ApplyGitBeforeRefResult = {
  readonly restoredTracked: boolean;
  readonly removed: number;
  readonly droppedUnsafe: number;
  readonly mode: "git_restore";
  /** True when removals came from porcelain delta vs beforeUntrackedPaths. */
  readonly removedViaPorcelain: boolean;
};

/**
 * Restore tracked files from a captured object via
 * `git restore --source=<ref> --worktree --staged .`, then unlink turn
 * additions. Prefer porcelain untracked minus `beforeUntrackedPaths` when
 * that set was captured; otherwise fall back to checkpoint `removeOnly`.
 */
export async function applyGitBeforeRef(
  root: string,
  beforeGitRef: string,
  options: {
    readonly removeOnly?: ReadonlySet<string> | readonly string[];
    readonly beforeUntrackedPaths?: readonly string[] | null;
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

  await runGit(options.env, root, ["restore", `--source=${ref}`, "--worktree", "--staged", "."]);

  let removePaths: Set<string> | null = null;
  let removedViaPorcelain = false;
  if (options.beforeUntrackedPaths) {
    const before = new Set(options.beforeUntrackedPaths);
    const now = await listGitUntrackedPaths(root, options.env);
    removePaths = new Set(now.filter((path) => !before.has(path)));
    removedViaPorcelain = true;
  } else if (options.removeOnly) {
    removePaths =
      options.removeOnly instanceof Set ? options.removeOnly : new Set(options.removeOnly);
  }

  let removed = 0;
  let droppedUnsafe = 0;
  if (removePaths) {
    for (const path of removePaths) {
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
    removedViaPorcelain,
  };
}
