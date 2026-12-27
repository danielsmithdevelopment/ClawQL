/**
 * Safe worktree pull-request prepare & branch push for T42 PR 3.
 *
 * Security invariants:
 * - Every git invocation goes exclusively through `#1939`'s `runSafeGit` using
 *   `loadStoredWorktreeRecord` (zero raw git spawns; pointer files & local
 *   `.git/config` snapshot verified before git runs).
 * - Prepares an exact immutable `commitHash` + `treeHash` + non-empty `files`
 *   list via a temporary `GIT_INDEX_FILE` before approval (never mutating the
 *   customer's real `.git/index`), and refuses empty file lists.
 * - On execution, verifies the live worktree tree still equals `approvedTreeHash`
 *   and pushes ONLY `<approvedCommitHash>:refs/heads/<branch>`.
 * - Checks `git remote get-url --push --all origin`, requires EXACTLY ONE push URL,
 *   validates host (`github.com` or `CLAWQL_GITHUB_HOST`) and `owner/repo`, and
 *   pushes directly to that validated `<pushUrl>` (never `git push origin`).
 * - Checks `git ls-remote --heads <pushUrl> refs/heads/<branch>` and refuses to
 *   push onto any existing remote branch not created by this thread (`develop`,
 *   `release`, `main`, `master`, etc.), never passing `--force` or `--force-with-lease`.
 */
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  readSessionIdForWorktree,
  readThreadLastPushedCommit,
  readThreadOwnedBranches,
  rememberThreadPushedBranch,
} from "./customer-workspace.js";
import {
  isSafeGitObjectName,
  isSafeWorkspaceRelativePath,
  requireStoredWorktreeRecord,
} from "./git-checkpoint.js";
import { runSafeGit, SafeGitError, type SafeGitRecord } from "./safe-git.js";
import { parentsInsideWorktree } from "./worktree-diff.js";

const RESERVED_DEFAULT_BRANCHES = new Set(["main", "master"]);
const FORBIDDEN_BRANCH_CHARS = /[\s~^:?*[\]\\@{}]/;
const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const PUSH_MAX_BUFFER = 8 * 1024 * 1024;
const PUSH_TIMEOUT_MS = 120_000;
const GIT_ADD_CHUNK_SIZE = 100;

export function scrubGitSecrets(text: string): string {
  return text
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[redacted]:[redacted]@")
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi, "$1[redacted]")
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{8,}\b/gi, "$1[redacted]")
    .replace(/\b(x-access-token:)[^\s@'"]+/gi, "$1[redacted]")
    .replace(/(Authorization:\s*)[^\r\n]+/gi, "$1[redacted]");
}

/**
 * Push-scope wrapper over `#1939`'s `runSafeGit` using `configScope: "full"`
 * so any local git config tamper (`core.askPass`, `core.sshCommand`, `filter.*`,
 * `remote.*`, `credential.*`, `url.*`, etc.) refuses push before git runs.
 */
function runPushSafeGit(
  record: SafeGitRecord,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): string {
  try {
    return runSafeGit(record, args, {
      env,
      maxBuffer: PUSH_MAX_BUFFER,
      timeout: PUSH_TIMEOUT_MS,
      configScope: "full",
    });
  } catch (cause) {
    if (cause instanceof SafeGitError) throw cause;
    const err = cause as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const stderr = Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : err.stderr;
    const stdout = Buffer.isBuffer(err.stdout) ? err.stdout.toString("utf8") : err.stdout;
    const detail = [stderr, stdout, err.message].filter(Boolean).join("\n").trim();
    throw new Error(scrubGitSecrets(detail || `git ${args[0] ?? ""} failed`), { cause });
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validatePushBranchName(raw: string): string {
  const branch = raw.trim();
  if (!branch) {
    throw new Error("Branch name is required.");
  }
  if (
    branch.startsWith("-") ||
    branch.startsWith("+") ||
    branch.startsWith("/") ||
    branch.startsWith(".") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.startsWith("refs/") ||
    FORBIDDEN_BRANCH_CHARS.test(branch) ||
    hasControlChar(branch)
  ) {
    throw new Error("Branch name is not allowed.");
  }
  if (RESERVED_DEFAULT_BRANCHES.has(branch.toLowerCase())) {
    throw new Error(`Refusing to push directly to default branch "${branch}".`);
  }
  return branch;
}

function allowedGithubHosts(env?: NodeJS.ProcessEnv): ReadonlySet<string> {
  const hosts = new Set<string>(["github.com"]);
  const configured = (env ?? process.env).CLAWQL_GITHUB_HOST?.trim().toLowerCase() ?? "";
  if (configured && HOSTNAME_RE.test(configured)) {
    hosts.add(configured);
  }
  return hosts;
}

function isValidGithubSegment(value: string): boolean {
  return Boolean(value) && value !== "." && value !== ".." && GITHUB_SEGMENT_RE.test(value);
}

/**
 * Strictly parse `owner/repo` from a GitHub remote URL.
 * Requires the host to be `github.com` or the explicitly configured
 * `CLAWQL_GITHUB_HOST`. Refuses arbitrary hosts (e.g. `evil.example/a/b`),
 * non-HTTPS/SSH schemes, extra path segments, and unparseable URLs.
 */
export function parseGithubRepoFromRemoteUrl(
  remoteUrl: string,
  env?: NodeJS.ProcessEnv
): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  const allowed = allowedGithubHosts(env);

  // SCP-style SSH: git@github.com:owner/repo(.git)?
  const scp = /^git@([^:/\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (scp) {
    const host = scp[1]!.toLowerCase();
    const owner = scp[2]!;
    const repo = scp[3]!;
    if (!allowed.has(host) || !isValidGithubSegment(owner) || !isValidGithubSegment(repo)) {
      return null;
    }
    return `${owner}/${repo}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") {
    return null;
  }
  if (parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (!allowed.has(host)) return null;

  const normalizedPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const parts = normalizedPath.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!isValidGithubSegment(owner) || !isValidGithubSegment(repo)) return null;
  return `${owner}/${repo}`;
}

export type ValidatedOriginPushUrl = {
  readonly pushUrl: string;
  readonly repository: string | null;
};

/**
 * Inspect `git remote get-url --push --all origin` via `runSafeGit`:
 * - Require EXACTLY ONE push URL.
 * - Require the push URL to match the fetch URL's repository (prevents hidden
 *   `remote.origin.pushurl` redirection to a different repository).
 * - Require strict GitHub host validation (`github.com` or `CLAWQL_GITHUB_HOST`)
 *   unless `allowLocalBareRemoteForTests` is explicitly enabled in unit tests.
 */
export function resolveValidatedOriginPushUrl(
  record: SafeGitRecord,
  options?: {
    readonly expectedRepository?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    /** Unit-test-only flag for local filesystem bare git remotes. Never exposed on wire. */
    readonly allowLocalBareRemoteForTests?: boolean;
  }
): ValidatedOriginPushUrl {
  const pushUrlsRaw = runPushSafeGit(
    record,
    ["remote", "get-url", "--push", "--all", "origin"],
    options?.env
  );
  const pushUrls = pushUrlsRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (pushUrls.length !== 1) {
    throw new Error(
      pushUrls.length === 0
        ? "Worktree has no push URL configured for origin."
        : `Refusing to push: origin has ${pushUrls.length} push URLs configured; expected exactly one.`
    );
  }
  const pushUrl = pushUrls[0]!;
  const fetchUrl = runPushSafeGit(record, ["remote", "get-url", "origin"], options?.env).trim();

  const parsedPushRepo = parseGithubRepoFromRemoteUrl(pushUrl, options?.env);
  const parsedFetchRepo = parseGithubRepoFromRemoteUrl(fetchUrl, options?.env);

  if (parsedPushRepo) {
    if (parsedFetchRepo && parsedFetchRepo.toLowerCase() !== parsedPushRepo.toLowerCase()) {
      throw new Error(
        `Refusing to push: origin push URL (${parsedPushRepo}) does not match origin fetch URL (${parsedFetchRepo}).`
      );
    }
    if (!parsedFetchRepo && fetchUrl !== pushUrl) {
      throw new Error("Refusing to push: origin push URL does not match origin fetch URL.");
    }
    if (
      options?.expectedRepository?.trim() &&
      parsedPushRepo.toLowerCase() !== options.expectedRepository.trim().toLowerCase()
    ) {
      throw new Error(
        `Approval repository mismatch: approved "${options.expectedRepository.trim()}", push URL targets "${parsedPushRepo}".`
      );
    }
    return { pushUrl, repository: parsedPushRepo };
  }

  if (options?.allowLocalBareRemoteForTests === true) {
    if (fetchUrl !== pushUrl) {
      throw new Error("Refusing to push: origin push URL does not match origin fetch URL.");
    }
    return { pushUrl, repository: options.expectedRepository?.trim() || null };
  }

  throw new Error(
    "Refusing to push: origin push URL must point to github.com (or the configured GitHub Enterprise host)."
  );
}

function detectRemoteDefaultBranchFromPushUrl(
  record: SafeGitRecord,
  pushUrl: string,
  env?: NodeJS.ProcessEnv
): string | null {
  try {
    const out = runPushSafeGit(record, ["ls-remote", "--symref", "--", pushUrl, "HEAD"], env);
    for (const line of out.split(/\r?\n/)) {
      const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/.exec(line.trim());
      if (match?.[1]) return match[1];
    }
    return null;
  } catch {
    return null;
  }
}

type RemoteBranchOwnershipCheck = {
  /** Existing remote head SHA when the thread already pushed this branch; null for a brand-new branch. */
  readonly remoteBranchSha: string | null;
};

function checkThreadOwnedRemoteBranch(input: {
  readonly record: SafeGitRecord;
  readonly sessionId: string;
  readonly pushUrl: string;
  readonly branch: string;
  readonly baseBranch?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): RemoteBranchOwnershipCheck {
  const detectedDefault = detectRemoteDefaultBranchFromPushUrl(
    input.record,
    input.pushUrl,
    input.env
  );
  if (detectedDefault && input.branch.toLowerCase() === detectedDefault.toLowerCase()) {
    throw new Error(`Refusing to push directly to default branch "${input.branch}".`);
  }
  const explicitBase = input.baseBranch?.trim() || null;
  if (explicitBase && input.branch.toLowerCase() === explicitBase.toLowerCase()) {
    throw new Error(`Refusing to push directly to base branch "${input.branch}".`);
  }

  const remoteHeads = runPushSafeGit(
    input.record,
    ["ls-remote", "--heads", "--", input.pushUrl, `refs/heads/${input.branch}`],
    input.env
  ).trim();
  if (!remoteHeads) {
    return { remoteBranchSha: null };
  }
  const firstLine = remoteHeads.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+refs\/heads\//i.exec(firstLine.trim());
  const remoteBranchSha = match?.[1] ?? "";

  const owned = readThreadOwnedBranches(input.sessionId, input.env);
  if (!owned.includes(input.branch)) {
    throw new Error(
      `Branch "${input.branch}" already exists on the remote and was not created by this thread. Choose a new branch name.`
    );
  }
  const lastPushed = readThreadLastPushedCommit(input.sessionId, input.branch, input.env);
  if (
    !lastPushed ||
    !remoteBranchSha ||
    remoteBranchSha.toLowerCase() !== lastPushed.toLowerCase()
  ) {
    throw new Error(
      `Branch "${input.branch}" on the remote moved to a commit not pushed by this thread. Refusing to overwrite or force-push.`
    );
  }
  runPushSafeGit(
    input.record,
    ["fetch", "--no-tags", "--", input.pushUrl, remoteBranchSha],
    input.env
  );
  return { remoteBranchSha };
}

function splitNul(raw: string): string[] {
  if (!raw) return [];
  const parts = raw.split("\0");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Resolve the real remote base commit strictly from `<pushUrl>` via
 * `git ls-remote --heads <pushUrl> refs/heads/<baseBranch>` + `git fetch --no-tags`,
 * NEVER trusting local `refs/remotes/origin/<base>` (which an agent could move
 * to hide changed files from the approval list).
 */
export function resolveRemoteBaseCommitFromPushUrl(
  record: SafeGitRecord,
  pushUrl: string,
  baseBranch: string,
  env?: NodeJS.ProcessEnv
): string {
  const base = baseBranch.trim();
  if (!base || base.startsWith("-") || base.includes("..") || base.startsWith("refs/")) {
    throw new Error("Base branch name is not allowed.");
  }
  const listed = runPushSafeGit(
    record,
    ["ls-remote", "--heads", "--", pushUrl, `refs/heads/${base}`],
    env
  ).trim();
  const firstLine = listed.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+refs\/heads\//i.exec(firstLine.trim());
  const remoteBaseSha = match?.[1] ?? "";
  if (!remoteBaseSha || !isSafeGitObjectName(remoteBaseSha)) {
    throw new Error(`Base branch "${base}" was not found on the remote.`);
  }
  runPushSafeGit(record, ["fetch", "--no-tags", "--", pushUrl, remoteBaseSha], env);
  return remoteBaseSha;
}

/**
 * Compute the merge base between the freshly fetched real `remoteBaseSha` and
 * the worktree's `HEAD`. Using `merge-base(remoteBaseSha, HEAD)` ensures:
 * - Teammate commits merged to `main` after this thread started are NEVER reverted or deleted.
 * - Moving local `refs/remotes/origin/main` still cannot hide files because `remoteBaseSha`
 *   comes strictly from `ls-remote <pushUrl>`.
 */
function resolveMergeBaseWithRemoteBase(
  record: SafeGitRecord,
  remoteBaseSha: string,
  env?: NodeJS.ProcessEnv
): string {
  const mb = runPushSafeGit(record, ["merge-base", remoteBaseSha, "HEAD"], env).trim();
  if (!mb || !isSafeGitObjectName(mb)) {
    throw new Error("Could not compute merge base with the remote base branch.");
  }
  return mb;
}

/**
 * Check whether `ancestorCommit` is already an ancestor of `descendantCommit`.
 * In a git DAG, `A` is an ancestor of `B` iff `git merge-base A B` equals `A`.
 */
function isCommitAncestorOf(
  record: SafeGitRecord,
  ancestorCommit: string,
  descendantCommit: string,
  env?: NodeJS.ProcessEnv
): boolean {
  if (ancestorCommit.toLowerCase() === descendantCommit.toLowerCase()) return true;
  const mb = runPushSafeGit(record, ["merge-base", ancestorCommit, descendantCommit], env).trim();
  return mb.toLowerCase() === ancestorCommit.toLowerCase();
}

/** Map of tracked symlink path -> blob SHA in `baseCommit` (mode 120000). */
function readTrackedSymlinksInCommit(
  record: SafeGitRecord,
  baseCommit: string,
  env?: NodeJS.ProcessEnv
): Map<string, string> {
  const raw = runPushSafeGit(record, ["ls-tree", "-r", "-z", baseCommit], env);
  const out = new Map<string, string>();
  for (const entry of splitNul(raw)) {
    // Format: `<mode> <type> <sha>\t<path>`
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(/\s+/);
    const mode = meta[0] ?? "";
    const sha = meta[2] ?? "";
    const path = entry.slice(tab + 1);
    if (mode === "120000" && sha && path) {
      out.set(path, sha);
    }
  }
  return out;
}

function parseAddedOrChangedSymlinksFromDiffRawZ(raw: string): string[] {
  const tokens = splitNul(raw);
  const symlinks: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i] ?? "";
    const path = tokens[i + 1] ?? "";
    // Raw diff-tree header: `:<oldMode> <newMode> <oldSha> <newSha> <status>`
    const parts = meta.replace(/^:/, "").split(/\s+/);
    const newMode = parts[1] ?? "";
    if (newMode === "120000" && path) {
      symlinks.push(path);
    }
  }
  return symlinks;
}

function buildTempPrTree(
  record: SafeGitRecord,
  baseCommit: string,
  env?: NodeJS.ProcessEnv
): {
  readonly headSha: string;
  readonly treeHash: string;
  readonly skippedSymlinks: readonly string[];
} {
  const effectiveEnv = env ?? process.env;
  const headSha = runPushSafeGit(
    record,
    ["rev-parse", "--verify", "HEAD^{commit}"],
    effectiveEnv
  ).trim();
  const baseSymlinks = readTrackedSymlinksInCommit(record, baseCommit, effectiveEnv);

  const tempDir = mkdtempSync(join(tmpdir(), "clawql-pr-idx-"));
  const tempIndex = join(tempDir, "index");
  const idxEnv: NodeJS.ProcessEnv = { ...effectiveEnv, GIT_INDEX_FILE: tempIndex };
  try {
    runPushSafeGit(record, ["read-tree", headSha], idxEnv);
    runPushSafeGit(record, ["add", "-u"], idxEnv);

    const untrackedRaw = runPushSafeGit(
      record,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      effectiveEnv
    );
    const stageable: string[] = [];
    const skippedSymlinks = new Set<string>();
    for (const rel of splitNul(untrackedRaw)) {
      if (!rel || !isSafeWorkspaceRelativePath(rel, record.workTree)) continue;
      if (!parentsInsideWorktree(record.workTree, rel)) continue;
      try {
        const info = lstatSync(join(record.workTree, rel));
        if (info.isSymbolicLink()) {
          skippedSymlinks.add(rel);
          continue;
        }
        if (!info.isFile()) continue;
      } catch {
        continue;
      }
      stageable.push(rel);
    }
    for (let i = 0; i < stageable.length; i += GIT_ADD_CHUNK_SIZE) {
      runPushSafeGit(record, ["add", "--", ...stageable.slice(i, i + GIT_ADD_CHUNK_SIZE)], idxEnv);
    }
    let treeHash = runPushSafeGit(record, ["write-tree"], idxEnv).trim();
    if (!isSafeGitObjectName(treeHash)) {
      throw new Error("Could not compute pull request tree hash.");
    }

    // Handle any newly added or edited tracked symlinks (mode 120000) vs baseCommit:
    // - Existing tracked symlinks edited by the agent are restored to their baseCommit
    //   blob/mode so the PR preserves them untouched instead of deleting them!
    // - Newly added tracked symlinks are removed from the temp index.
    // Both are reported explicitly in skippedSymlinks.
    const rawDiff = runPushSafeGit(
      record,
      ["diff-tree", "-r", "--raw", "-z", "--no-renames", baseCommit, treeHash],
      effectiveEnv
    );
    const trackedSymlinks = parseAddedOrChangedSymlinksFromDiffRawZ(rawDiff);
    if (trackedSymlinks.length > 0) {
      for (const symPath of trackedSymlinks) {
        skippedSymlinks.add(symPath);
        const baseBlobSha = baseSymlinks.get(symPath);
        if (baseBlobSha) {
          runPushSafeGit(
            record,
            ["update-index", "--cacheinfo", `120000,${baseBlobSha},${symPath}`],
            idxEnv
          );
        } else {
          runPushSafeGit(record, ["rm", "--cached", "--ignore-unmatch", "--", symPath], idxEnv);
        }
      }
      treeHash = runPushSafeGit(record, ["write-tree"], idxEnv).trim();
      if (!isSafeGitObjectName(treeHash)) {
        throw new Error("Could not compute pull request tree hash.");
      }
    }

    return {
      headSha,
      treeHash,
      skippedSymlinks: [...skippedSymlinks].sort(),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function ensureCommitIdentityEnv(
  record: SafeGitRecord,
  env?: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...(env ?? process.env) };
  let hasName = Boolean(next.GIT_AUTHOR_NAME?.trim() && next.GIT_COMMITTER_NAME?.trim());
  let hasEmail = Boolean(next.GIT_AUTHOR_EMAIL?.trim() && next.GIT_COMMITTER_EMAIL?.trim());
  if (!hasName) {
    try {
      hasName = Boolean(runPushSafeGit(record, ["config", "user.name"], env).trim());
    } catch {
      hasName = false;
    }
  }
  if (!hasEmail) {
    try {
      hasEmail = Boolean(runPushSafeGit(record, ["config", "user.email"], env).trim());
    } catch {
      hasEmail = false;
    }
  }
  if (!hasName) {
    next.GIT_AUTHOR_NAME = "Ontologiql Agent Chat";
    next.GIT_COMMITTER_NAME = "Ontologiql Agent Chat";
  }
  if (!hasEmail) {
    next.GIT_AUTHOR_EMAIL = "agent-chat@clawql.local";
    next.GIT_COMMITTER_EMAIL = "agent-chat@clawql.local";
  }
  return next;
}

export type PrepareWorktreePullRequestInput = {
  readonly sessionId?: string;
  readonly workspaceRoot: string;
  readonly branch: string;
  readonly commitMessage: string;
  readonly baseBranch?: string | null;
  readonly expectedRepository?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowLocalBareRemoteForTests?: boolean;
};

export type PrepareWorktreePullRequestResult = {
  readonly repository: string | null;
  readonly branch: string;
  readonly baseBranch: string;
  readonly remoteBaseCommit: string;
  readonly mergeBaseCommit: string;
  /** First parent of the prepared commit (`mergeBaseCommit` on first push, `lastPushedCommit` on follow-up). */
  readonly parentCommit: string;
  /** All parents of the prepared commit (`[lastPushedCommit, mergeBaseCommit]` when merge base advanced since last push). */
  readonly parentCommits: readonly string[];
  readonly commitHash: string;
  readonly treeHash: string;
  /** Total PR files changed vs mergeBaseCommit. */
  readonly files: readonly string[];
  /** Files changed in this push (vs lastPushedCommit on follow-up pushes, excluding untouched merged base files). */
  readonly newFiles: readonly string[];
  readonly isFollowUpPush: boolean;
  readonly skippedSymlinks: readonly string[];
};

/**
 * Prepare ONE single commit (`commitHash` + `treeHash` + non-empty sorted
 * `files` + `newFiles` + `skippedSymlinks`):
 * - First push: sole parent is `mergeBaseCommit = merge-base(remoteBaseCommit, HEAD)`
 *   so teammate commits merged to `main` after the thread started are NEVER reverted,
 *   intermediate agent commits (hidden history) NEVER leave the computer, and moved
 *   local `origin/<base>` refs can NEVER hide files.
 * - Follow-up push to the same thread-owned branch: first parent is this thread's
 *   `lastPushedCommit` so the push is a clean fast-forward (never `--force`). If
 *   `mergeBaseCommit` has advanced since `lastPushedCommit` (the agent merged newer
 *   commits from the base branch into its worktree), the commit has TWO parents
 *   `[lastPushedCommit, mergeBaseCommit]` so GitHub's PR diff shows ONLY the agent's
 *   approved files and never teammate commits from the base branch.
 * - Tracked symlinks from `mergeBaseCommit` are preserved untouched instead of deleted.
 */
export function prepareWorktreePullRequest(
  input: PrepareWorktreePullRequestInput
): PrepareWorktreePullRequestResult {
  const env = input.env ?? process.env;
  const branch = validatePushBranchName(input.branch);
  const sessionId =
    input.sessionId?.trim() || readSessionIdForWorktree(input.workspaceRoot, env) || "";
  const record = requireStoredWorktreeRecord({
    sessionId,
    workspaceRoot: input.workspaceRoot,
    env,
  });

  const { pushUrl, repository } = resolveValidatedOriginPushUrl(record, {
    expectedRepository: input.expectedRepository,
    env,
    allowLocalBareRemoteForTests: input.allowLocalBareRemoteForTests,
  });
  const detectedDefault = detectRemoteDefaultBranchFromPushUrl(record, pushUrl, env);
  const effectiveBase = input.baseBranch?.trim() || detectedDefault || "main";

  const { remoteBranchSha } = checkThreadOwnedRemoteBranch({
    record,
    sessionId,
    pushUrl,
    branch,
    baseBranch: effectiveBase,
    env,
  });

  // Resolve real remote base directly from <pushUrl>, then compute merge-base with HEAD.
  const remoteBaseCommit = resolveRemoteBaseCommitFromPushUrl(record, pushUrl, effectiveBase, env);
  const mergeBaseCommit = resolveMergeBaseWithRemoteBase(record, remoteBaseCommit, env);
  const isFollowUpPush = Boolean(remoteBranchSha);
  const needsMergeBaseSecondParent =
    Boolean(remoteBranchSha) && !isCommitAncestorOf(record, mergeBaseCommit, remoteBranchSha!, env);
  const parentCommit = remoteBranchSha ?? mergeBaseCommit;
  const parentCommits: readonly string[] = needsMergeBaseSecondParent
    ? [remoteBranchSha!, mergeBaseCommit]
    : [parentCommit];

  const { treeHash, skippedSymlinks } = buildTempPrTree(record, mergeBaseCommit, env);

  const totalDiffRaw = runPushSafeGit(
    record,
    ["diff-tree", "-r", "--name-only", "-z", mergeBaseCommit, treeHash],
    env
  );
  const files = [...new Set(splitNul(totalDiffRaw).filter(Boolean))].sort();
  if (files.length === 0) {
    throw new Error("There are no changed files to include in a pull request.");
  }

  let newFiles: string[];
  if (isFollowUpPush && remoteBranchSha) {
    const deltaDiffRaw = runPushSafeGit(
      record,
      ["diff-tree", "-r", "--name-only", "-z", remoteBranchSha, treeHash],
      env
    );
    const rawDelta = [...new Set(splitNul(deltaDiffRaw).filter(Boolean))].sort();
    if (needsMergeBaseSecondParent) {
      // Exclude files that only differ from remoteBranchSha because newer commits from
      // the base branch (mergeBaseCommit) were merged in untouched by the agent, AND
      // include any file newly introduced into the total PR diff compared to the last
      // push's PR total (e.g. merging main and reverting a teammate's file back to the
      // older content that remoteBranchSha also had).
      const totalSet = new Set(files);
      const changedSinceLastPush = rawDelta.filter((file) => totalSet.has(file));
      const previousMergeBase = runPushSafeGit(
        record,
        ["merge-base", remoteBaseCommit, remoteBranchSha],
        env
      ).trim();
      const previousTotalSet = isSafeGitObjectName(previousMergeBase)
        ? new Set(
            splitNul(
              runPushSafeGit(
                record,
                ["diff-tree", "-r", "--name-only", "-z", previousMergeBase, remoteBranchSha],
                env
              )
            ).filter(Boolean)
          )
        : new Set<string>();
      const newlyAddedToPrTotal = files.filter((file) => !previousTotalSet.has(file));
      newFiles = [...new Set([...changedSinceLastPush, ...newlyAddedToPrTotal])].sort();
    } else {
      newFiles = rawDelta;
      if (newFiles.length === 0) {
        throw new Error(
          "There are no new changes since the last push to this pull request branch."
        );
      }
    }
  } else {
    newFiles = [...files];
  }

  const commitEnv = ensureCommitIdentityEnv(record, env);
  const message = input.commitMessage.trim() || "Agent Chat changes";
  const commitHash = runPushSafeGit(
    record,
    ["commit-tree", treeHash, ...parentCommits.flatMap((parent) => ["-p", parent]), "-m", message],
    commitEnv
  ).trim();
  if (!isSafeGitObjectName(commitHash)) {
    throw new Error("Could not create pull request commit.");
  }
  runPushSafeGit(
    record,
    ["update-ref", `refs/worktree/clawql/pr-approvals/${commitHash}`, commitHash],
    env
  );

  return {
    repository,
    branch,
    baseBranch: effectiveBase,
    remoteBaseCommit,
    mergeBaseCommit,
    parentCommit,
    parentCommits,
    commitHash,
    treeHash,
    files,
    newFiles,
    isFollowUpPush,
    skippedSymlinks,
  };
}

export type PushWorktreeBranchInput = {
  readonly sessionId?: string;
  readonly workspaceRoot: string;
  readonly branch: string;
  readonly commitHash: string;
  readonly treeHash: string;
  readonly baseBranch?: string | null;
  readonly expectedRepository?: string | null;
  readonly expectedFiles: readonly string[];
  readonly expectedSkippedSymlinks?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly allowLocalBareRemoteForTests?: boolean;
};

export type PushWorktreeBranchResult = {
  readonly pushed: true;
  readonly branch: string;
  readonly commitHash: string;
  readonly treeHash: string;
  readonly repository: string | null;
};

/**
 * Push ONLY the exact approved single-parent `commitHash` to the exact validated
 * `pushUrl` (fast-forward only, never `--force` or `--force-with-lease`).
 */
export function pushWorktreeBranch(input: PushWorktreeBranchInput): PushWorktreeBranchResult {
  const env = input.env ?? process.env;
  const branch = validatePushBranchName(input.branch);
  const commitHash = input.commitHash.trim();
  const treeHash = input.treeHash.trim();
  if (!isSafeGitObjectName(commitHash) || !isSafeGitObjectName(treeHash)) {
    throw new Error("Pull request approval is missing a valid commitHash or treeHash.");
  }
  const expectedFiles = [
    ...new Set(input.expectedFiles.map((f) => f.trim()).filter(Boolean)),
  ].sort();
  if (expectedFiles.length === 0) {
    throw new Error("Pull request approval cannot have an empty file list.");
  }

  const sessionId =
    input.sessionId?.trim() || readSessionIdForWorktree(input.workspaceRoot, env) || "";
  const record = requireStoredWorktreeRecord({
    sessionId,
    workspaceRoot: input.workspaceRoot,
    env,
  });

  const { pushUrl, repository } = resolveValidatedOriginPushUrl(record, {
    expectedRepository: input.expectedRepository,
    env,
    allowLocalBareRemoteForTests: input.allowLocalBareRemoteForTests,
  });
  const detectedDefault = detectRemoteDefaultBranchFromPushUrl(record, pushUrl, env);
  const effectiveBase = input.baseBranch?.trim() || detectedDefault || "main";

  const { remoteBranchSha } = checkThreadOwnedRemoteBranch({
    record,
    sessionId,
    pushUrl,
    branch,
    baseBranch: effectiveBase,
    env,
  });

  const remoteBaseCommit = resolveRemoteBaseCommitFromPushUrl(record, pushUrl, effectiveBase, env);
  const mergeBaseCommit = resolveMergeBaseWithRemoteBase(record, remoteBaseCommit, env);

  // Verify the approved commit still exists and its tree equals treeHash.
  const commitTree = runPushSafeGit(
    record,
    ["rev-parse", "--verify", `${commitHash}^{tree}`],
    env
  ).trim();
  if (commitTree.toLowerCase() !== treeHash.toLowerCase()) {
    throw new Error("Approved commit tree hash no longer matches.");
  }

  // Verify the approved commit parents match the expected lineage:
  // - First push: [mergeBaseCommit]
  // - Follow-up fast-forward push (merge base unchanged): [remoteBranchSha]
  // - Follow-up fast-forward push after merging newer base commits: [remoteBranchSha, mergeBaseCommit]
  // - Idempotent retry of an already-pushed commit (commitHash === remoteBranchSha): 1 or 2 parents.
  const parentLine = runPushSafeGit(
    record,
    ["rev-list", "--parents", "-n", "1", commitHash],
    env
  ).trim();
  const parentTokens = parentLine.split(/\s+/).filter(Boolean);
  const actualParents = parentTokens.slice(1);
  const isRetryOfAlreadyPushedCommit =
    Boolean(remoteBranchSha) && remoteBranchSha!.toLowerCase() === commitHash.toLowerCase();
  const needsMergeBaseSecondParent =
    !isRetryOfAlreadyPushedCommit &&
    Boolean(remoteBranchSha) &&
    !isCommitAncestorOf(record, mergeBaseCommit, remoteBranchSha!, env);
  const expectedParents: readonly string[] = isRetryOfAlreadyPushedCommit
    ? actualParents
    : needsMergeBaseSecondParent
      ? [remoteBranchSha!, mergeBaseCommit]
      : [remoteBranchSha ?? mergeBaseCommit];
  const validParentCount = isRetryOfAlreadyPushedCommit
    ? actualParents.length === 1 || actualParents.length === 2
    : actualParents.length === expectedParents.length;
  if (
    parentTokens[0]?.toLowerCase() !== commitHash.toLowerCase() ||
    !validParentCount ||
    actualParents.some(
      (parent, index) => parent.toLowerCase() !== expectedParents[index]?.toLowerCase()
    )
  ) {
    throw new Error(
      "Approved pull request commit parent no longer matches the expected base or last pushed commit. Prepare and approve again."
    );
  }

  // Verify the live worktree was NOT edited after approval!
  const live = buildTempPrTree(record, mergeBaseCommit, env);
  if (live.treeHash.toLowerCase() !== treeHash.toLowerCase()) {
    throw new Error(
      "Worktree files changed after pull request approval. Review and approve again."
    );
  }
  if (input.expectedSkippedSymlinks !== undefined) {
    const expectedSyms = [
      ...new Set(input.expectedSkippedSymlinks.map((f) => f.trim()).filter(Boolean)),
    ].sort();
    if (
      expectedSyms.length !== live.skippedSymlinks.length ||
      expectedSyms.some((s, idx) => s !== live.skippedSymlinks[idx])
    ) {
      throw new Error(
        "Worktree symlinks changed after pull request approval. Review and approve again."
      );
    }
  }

  // Verify total PR files vs mergeBaseCommit still matches expectedFiles.
  const actualFiles = [
    ...new Set(
      splitNul(
        runPushSafeGit(
          record,
          ["diff-tree", "-r", "--name-only", "-z", mergeBaseCommit, treeHash],
          env
        )
      ).filter(Boolean)
    ),
  ].sort();
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((file, index) => file !== expectedFiles[index])
  ) {
    throw new Error(
      "Changed files in the worktree no longer match the approved pull request file list."
    );
  }

  // Push ONLY the exact approved single-parent commitHash to the exact validated
  // pushUrl (never `git push origin`, never `--force` or `--force-with-lease`).
  runPushSafeGit(record, ["push", "--", pushUrl, `${commitHash}:refs/heads/${branch}`], env);

  if (sessionId) {
    rememberThreadPushedBranch(sessionId, branch, commitHash, env);
  }

  return {
    pushed: true,
    branch,
    commitHash,
    treeHash,
    repository,
  };
}
