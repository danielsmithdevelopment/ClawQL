/**
 * Track C4 / T42 PR 3 — commit, push, and open a pull request from an Agent Chat
 * workspace or paired customer runner.
 *
 * Security invariants:
 * - Push is never automatic: request parks a high-tier permission bound by an
 *   immutable digest over repository, branch, title, body, sorted changed files,
 *   exact commitHash, and exact treeHash.
 * - Empty file lists are refused at both request time and execution time.
 * - Hosted servers never execute git or gh; prepare & push run on the paired
 *   runner via `#1933`'s encrypted control channel and `#1939`'s `safe-git.ts`,
 *   and PR creation uses the GitHub REST API via fetch with idempotent retry.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { promisify } from "node:util";

import { scrubGitSecrets, validatePushBranchName } from "clawql-agents";
import {
  decideReleaseForText,
  destinationFromAiProvider,
  LOCAL_ONLY_DOCUMENT_POLICY,
} from "clawql-core/data-policy";
import { Effect } from "effect";

import {
  githubApiBase,
  githubGetJson,
  githubPostJson,
  type GithubFetch,
} from "@/lib/managed/live/agent-chat-github-api";
import {
  envForGithubCli,
  resolveAgentChatGithubTokenEffect,
} from "@/lib/managed/live/agent-chat-github-token";
import { permissionArgumentDigest } from "@/lib/managed/live/agent-chat-permissions";
import { notifyAgentChatParkedEffect } from "@/lib/managed/live/agent-chat-push";
import {
  RunnerControlError,
  invokeRunnerControlEffect,
  requireRunnerSessionForControl,
} from "@/lib/managed/live/agent-chat-runner-control";
import {
  HostedExecutionBlockedError,
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatPullRequest,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

const execFileAsync = promisify(execFile);

export const OPEN_PR_ARGS_KIND = "open_pull_request" as const;

export type OpenPullRequestArgs = {
  readonly kind: typeof OPEN_PR_ARGS_KIND;
  readonly sessionId: string;
  readonly repository: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly files: readonly string[];
  readonly newFiles?: readonly string[];
  readonly isFollowUpPush?: boolean;
  readonly filesDigest: string;
  readonly commitHash: string;
  readonly treeHash: string;
  readonly skippedSymlinks: readonly string[];
};

export type OpenPullRequestApprovalFields = {
  readonly repository: string;
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly files: readonly string[];
  readonly newFiles?: readonly string[];
  readonly commitHash?: string;
  readonly treeHash?: string;
  readonly skippedSymlinks?: readonly string[];
};

const GITHUB_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function normalizePullRequestFiles(files: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const file of files) {
    const cleaned = file.trim();
    if (cleaned) unique.add(cleaned);
  }
  return [...unique].sort();
}

export function hashPullRequestFiles(files: readonly string[]): string {
  const sorted = normalizePullRequestFiles(files);
  return createHash("sha256").update(JSON.stringify(sorted), "utf8").digest("hex");
}

/**
 * Canonical digest binding ALL immutable PR approval fields:
 * repository, branch, title, body, sorted changed files, commitHash, and treeHash.
 */
export function openPullRequestApprovalDigest(fields: OpenPullRequestApprovalFields): string {
  const files = normalizePullRequestFiles(fields.files);
  const newFiles =
    fields.newFiles !== undefined ? normalizePullRequestFiles(fields.newFiles) : files;
  const filesDigest = hashPullRequestFiles(files);
  const skippedSymlinks = normalizePullRequestFiles(fields.skippedSymlinks ?? []);
  return permissionArgumentDigest({
    kind: OPEN_PR_ARGS_KIND,
    repository: fields.repository.trim(),
    branch: fields.branch.trim(),
    title: fields.title.trim(),
    body: fields.body,
    files,
    newFiles,
    filesDigest,
    commitHash: (fields.commitHash ?? "").trim(),
    treeHash: (fields.treeHash ?? "").trim(),
    skippedSymlinks,
  });
}

/**
 * Refuse execution if ANY of repository, branch, title, body, files, commitHash,
 * treeHash, or skippedSymlinks changed after approval, or if the file list is empty when required.
 */
export function verifyOpenPullRequestApproval(input: {
  readonly approved: OpenPullRequestArgs;
  readonly approvedDigest: string | null | undefined;
  readonly candidate?: Partial<OpenPullRequestApprovalFields>;
  readonly requireCommitPin?: boolean;
  readonly requireNonEmptyFiles?: boolean;
}): void {
  const digest = input.approvedDigest?.trim() ?? "";
  if (!digest) {
    throw new Error("Pull request approval is missing its immutable digest.");
  }
  const normalizedApprovedFiles = normalizePullRequestFiles(input.approved.files);
  const normalizedSkippedSymlinks = normalizePullRequestFiles(input.approved.skippedSymlinks ?? []);
  if (input.requireNonEmptyFiles && normalizedApprovedFiles.length === 0) {
    throw new Error("Pull request approval cannot have an empty file list.");
  }
  if (input.requireCommitPin) {
    if (
      !GIT_SHA_RE.test(input.approved.commitHash.trim()) ||
      !GIT_SHA_RE.test(input.approved.treeHash.trim())
    ) {
      throw new Error("Pull request approval is missing its pinned commitHash or treeHash.");
    }
  }
  const expectedFilesDigest = hashPullRequestFiles(normalizedApprovedFiles);
  if (input.approved.filesDigest !== expectedFilesDigest) {
    throw new Error("Pull request approval mismatch: files changed after approval.");
  }
  const recomputed = openPullRequestApprovalDigest({
    repository: input.approved.repository,
    branch: input.approved.branch,
    title: input.approved.title,
    body: input.approved.body,
    files: normalizedApprovedFiles,
    newFiles: input.approved.newFiles ?? normalizedApprovedFiles,
    commitHash: input.approved.commitHash,
    treeHash: input.approved.treeHash,
    skippedSymlinks: normalizedSkippedSymlinks,
  });
  if (recomputed !== digest) {
    throw new Error("Pull request approval mismatch: approved payload digest does not match.");
  }
  if (!input.candidate) return;
  if (
    input.candidate.repository !== undefined &&
    input.candidate.repository.trim() !== input.approved.repository.trim()
  ) {
    throw new Error("Pull request approval mismatch: repository changed after approval.");
  }
  if (
    input.candidate.branch !== undefined &&
    input.candidate.branch.trim() !== input.approved.branch.trim()
  ) {
    throw new Error("Pull request approval mismatch: branch changed after approval.");
  }
  if (
    input.candidate.title !== undefined &&
    input.candidate.title.trim() !== input.approved.title.trim()
  ) {
    throw new Error("Pull request approval mismatch: title changed after approval.");
  }
  if (input.candidate.body !== undefined && input.candidate.body !== input.approved.body) {
    throw new Error("Pull request approval mismatch: text changed after approval.");
  }
  if (
    input.candidate.commitHash !== undefined &&
    input.candidate.commitHash.trim() !== input.approved.commitHash.trim()
  ) {
    throw new Error("Pull request approval mismatch: commitHash changed after approval.");
  }
  if (
    input.candidate.treeHash !== undefined &&
    input.candidate.treeHash.trim() !== input.approved.treeHash.trim()
  ) {
    throw new Error("Pull request approval mismatch: treeHash changed after approval.");
  }
  if (input.candidate.skippedSymlinks !== undefined) {
    const candidateSyms = normalizePullRequestFiles(input.candidate.skippedSymlinks);
    if (
      candidateSyms.length !== normalizedSkippedSymlinks.length ||
      candidateSyms.some((sym, index) => sym !== normalizedSkippedSymlinks[index])
    ) {
      throw new Error("Pull request approval mismatch: skipped symlinks changed after approval.");
    }
  }
  if (input.candidate.files !== undefined) {
    const candidateFiles = normalizePullRequestFiles(input.candidate.files);
    if (
      candidateFiles.length !== normalizedApprovedFiles.length ||
      candidateFiles.some((file, index) => file !== normalizedApprovedFiles[index])
    ) {
      throw new Error("Pull request approval mismatch: files changed after approval.");
    }
  }
}

export function scrubPullRequestErrorSecrets(text: string): string {
  return scrubGitSecrets(text);
}

function gitBin(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_AGENT_CHAT_GIT_BIN?.trim() || "git";
}

function ghBin(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_AGENT_CHAT_GH_BIN?.trim() || "gh";
}

async function run(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  assertHostExecutionAllowed("agentChatPullRequest", env);
  try {
    return await execFileAsync(bin, args, {
      cwd,
      env,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 120_000,
    });
  } catch (cause) {
    const err = cause as { stdout?: string; stderr?: string; message?: string };
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
    throw new Error(scrubPullRequestErrorSecrets(detail || `Command failed: ${bin}`), { cause });
  }
}

export function parseOpenPullRequestArgs(
  raw: string | null | undefined
): OpenPullRequestArgs | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OpenPullRequestArgs>;
    if (parsed.kind !== OPEN_PR_ARGS_KIND) return null;
    if (typeof parsed.sessionId !== "string" || !parsed.sessionId.trim()) return null;
    if (typeof parsed.branch !== "string" || !parsed.branch.trim()) return null;
    if (typeof parsed.base !== "string" || !parsed.base.trim()) return null;
    if (typeof parsed.title !== "string" || !parsed.title.trim()) return null;
    if (typeof parsed.body !== "string") return null;
    const repository = typeof parsed.repository === "string" ? parsed.repository.trim() : "";
    const files = Array.isArray(parsed.files)
      ? normalizePullRequestFiles(
          parsed.files.filter((entry): entry is string => typeof entry === "string")
        )
      : [];
    const filesDigest =
      typeof parsed.filesDigest === "string" && parsed.filesDigest.trim()
        ? parsed.filesDigest.trim()
        : hashPullRequestFiles(files);
    const commitHash = typeof parsed.commitHash === "string" ? parsed.commitHash.trim() : "";
    const treeHash = typeof parsed.treeHash === "string" ? parsed.treeHash.trim() : "";
    const skippedSymlinks = Array.isArray(parsed.skippedSymlinks)
      ? normalizePullRequestFiles(
          parsed.skippedSymlinks.filter((entry): entry is string => typeof entry === "string")
        )
      : [];
    const newFiles = Array.isArray(parsed.newFiles)
      ? normalizePullRequestFiles(
          parsed.newFiles.filter((entry): entry is string => typeof entry === "string")
        )
      : undefined;
    return {
      kind: OPEN_PR_ARGS_KIND,
      sessionId: parsed.sessionId.trim(),
      repository,
      branch: parsed.branch.trim(),
      base: parsed.base.trim(),
      title: parsed.title.trim(),
      body: parsed.body,
      files,
      ...(newFiles ? { newFiles } : {}),
      ...(parsed.isFollowUpPush === true ? { isFollowUpPush: true } : {}),
      filesDigest,
      commitHash,
      treeHash,
      skippedSymlinks,
    };
  } catch {
    return null;
  }
}

const PR_EXTERNAL_DESTINATION = destinationFromAiProvider(null);

function releaseAllowedForPullRequest(text: string, path?: string): boolean {
  return decideReleaseForText({
    text,
    path,
    policy: LOCAL_ONLY_DOCUMENT_POLICY,
    destination: PR_EXTERNAL_DESTINATION,
  }).release;
}

export function generateAgentChatPullRequestCopy(session: AgentChatSession): {
  readonly title: string;
  readonly body: string;
  readonly branch: string;
} {
  const short = session.id.replace(/^acs_/, "").slice(0, 10);
  const rawTitle = session.title.trim();
  const title =
    !session.localOnly &&
    rawTitle &&
    rawTitle !== "Agent Chat session" &&
    releaseAllowedForPullRequest(rawTitle)
      ? rawTitle.slice(0, 72)
      : `Agent Chat ${short}`;
  const operatorLines = session.messages
    .filter((message) => message.role === "operator")
    .map((message) => message.text.trim())
    .filter(Boolean)
    .slice(-6)
    .map((line) =>
      releaseAllowedForPullRequest(line)
        ? `- ${line.slice(0, 200)}`
        : "- (prompt omitted because it references local-only document text)"
    );
  const changeLines = session.changes.slice(0, 20).map((change) => {
    const safePath = releaseAllowedForPullRequest(change.path, change.path)
      ? change.path
      : "[local-only document path omitted]";
    return `- ${change.status} ${safePath}`;
  });
  const body = [
    "## Summary",
    "",
    `Opened from Cloud Agent Chat session \`${session.id}\`.`,
    session.codingAgent ? `Coding agent: ${session.codingAgent}.` : null,
    "",
    "## Operator prompts",
    "",
    ...(session.localOnly
      ? ["- (prompts omitted because this thread used local-only document text)"]
      : operatorLines.length > 0
        ? operatorLines
        : ["- (no operator prompts recorded)"]),
    "",
    "## Files touched in the console workspace",
    "",
    ...(changeLines.length > 0 ? changeLines : ["- (no change list on the session)"]),
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
  return {
    title,
    body,
    branch: `agent-chat/${short}`,
  };
}

async function ensureGitRepo(workspace: string, env: NodeJS.ProcessEnv): Promise<void> {
  const git = gitBin(env);
  try {
    await access(`${workspace}/.git`);
  } catch {
    await run(git, ["init"], workspace, env);
  }
  const remotes = await run(git, ["remote"], workspace, env);
  if (
    !remotes.stdout
      .split("\n")
      .map((line) => line.trim())
      .includes("origin")
  ) {
    throw new Error(
      "Workspace has no git remote named origin. Configure origin before opening a pull request."
    );
  }
}

async function commitAndPush(input: {
  readonly workspace: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const branch = validatePushBranchName(input.branch);
  if (branch.toLowerCase() === input.base.trim().toLowerCase()) {
    throw new Error(`Refusing to push directly to base branch "${branch}".`);
  }
  const git = gitBin(input.env);
  const env = {
    ...input.env,
    GIT_AUTHOR_NAME: input.actor.slice(0, 64) || "Ontologiql Agent Chat",
    GIT_AUTHOR_EMAIL: "agent-chat@clawql.local",
    GIT_COMMITTER_NAME: input.actor.slice(0, 64) || "Ontologiql Agent Chat",
    GIT_COMMITTER_EMAIL: "agent-chat@clawql.local",
  };
  await run(git, ["checkout", "-B", branch], input.workspace, env);
  await run(git, ["add", "-A"], input.workspace, env);
  const status = await run(git, ["status", "--porcelain"], input.workspace, env);
  if (!status.stdout.trim()) {
    const log = await run(git, ["log", "--oneline", "-1"], input.workspace, env).catch(() => null);
    if (!log?.stdout.trim()) {
      throw new Error("Nothing to commit in the Agent Chat workspace.");
    }
  } else {
    const message = `${input.title}\n\n${input.body}`.slice(0, 8_000);
    await run(git, ["commit", "-m", message], input.workspace, env);
  }
  await run(
    git,
    ["-c", "core.hooksPath=/dev/null", "push", "--", "origin", `HEAD:refs/heads/${branch}`],
    input.workspace,
    env
  );
}

async function createPullRequestViaGhCli(input: {
  readonly workspace: string;
  readonly title: string;
  readonly body: string;
  readonly base: string;
  readonly branch: string;
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<AgentChatPullRequest> {
  const gh = ghBin(input.env);
  const token = await Effect.runPromise(
    resolveAgentChatGithubTokenEffect({ orgId: input.orgId, env: input.env })
  );
  const env = envForGithubCli(input.env, token);
  const created = await run(
    gh,
    [
      "pr",
      "create",
      "--title",
      input.title,
      "--body",
      input.body,
      "--base",
      input.base,
      "--head",
      input.branch,
      "--json",
      "url,number,title",
    ],
    input.workspace,
    env
  );
  let url = "";
  let number: number | null = null;
  let title = input.title;
  try {
    const parsed = JSON.parse(created.stdout) as {
      url?: string;
      number?: number;
      title?: string;
    };
    url = typeof parsed.url === "string" ? parsed.url : "";
    number = typeof parsed.number === "number" ? parsed.number : null;
    title = typeof parsed.title === "string" ? parsed.title : input.title;
  } catch {
    url = created.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  }
  if (!url) {
    throw new Error("gh pr create succeeded without a pull request URL");
  }

  let comments: AgentChatPullRequest["comments"] = [];
  let reviewers: string[] = [];
  try {
    const viewed = await run(
      gh,
      ["pr", "view", input.branch, "--json", "comments,reviews,reviewRequests"],
      input.workspace,
      env
    );
    const parsed = JSON.parse(viewed.stdout) as {
      comments?: { author?: { login?: string }; body?: string }[];
      reviews?: { author?: { login?: string } }[];
      reviewRequests?: { login?: string }[];
    };
    comments = (parsed.comments ?? []).slice(0, 20).map((comment) => ({
      author: comment.author?.login ?? "",
      body: (comment.body ?? "").slice(0, 500),
    }));
    reviewers = [
      ...(parsed.reviewRequests ?? []).map((row) => row.login ?? "").filter(Boolean),
      ...(parsed.reviews ?? []).map((row) => row.author?.login ?? "").filter(Boolean),
    ].slice(0, 20);
  } catch {
    // Comments/reviewers are best-effort; the open URL is the acceptance gate.
  }

  return {
    url,
    number,
    title,
    branch: input.branch,
    base: input.base,
    body: input.body,
    comments,
    reviewers,
    checks: null,
  };
}

function parseGithubPullRow(
  raw: unknown,
  fallback: {
    readonly title: string;
    readonly branch: string;
    readonly base: string;
    readonly body: string;
  }
): AgentChatPullRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as { html_url?: unknown; url?: unknown; number?: unknown; title?: unknown };
  const url =
    typeof row.html_url === "string" && row.html_url.trim()
      ? row.html_url.trim()
      : typeof row.url === "string" && row.url.trim()
        ? row.url.trim()
        : "";
  if (!url) return null;
  return {
    url,
    number: typeof row.number === "number" && Number.isFinite(row.number) ? row.number : null,
    title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : fallback.title,
    branch: fallback.branch,
    base: fallback.base,
    body: fallback.body,
    comments: [],
    reviewers: [],
    checks: null,
  };
}

function extractGithubErrorDetail(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const row = body as { message?: unknown; errors?: Array<{ message?: unknown }> };
    const parts: string[] = [];
    if (typeof row.message === "string" && row.message.trim()) parts.push(row.message.trim());
    if (Array.isArray(row.errors)) {
      for (const item of row.errors) {
        if (typeof item?.message === "string" && item.message.trim()) {
          parts.push(item.message.trim());
        }
      }
    }
    if (parts.length > 0) return scrubPullRequestErrorSecrets(parts.join("; "));
  }
  return `GitHub API returned HTTP ${status}`;
}

/**
 * Create a pull request via GitHub REST API without spawning `gh`.
 * Queries open PRs for `owner:branch` first (and on 422) so retries are
 * idempotent and never open two PRs.
 */
export async function createPullRequestViaGithubApi(input: {
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly base: string;
  readonly branch: string;
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: GithubFetch;
}): Promise<AgentChatPullRequest> {
  const repo = input.repository.trim();
  if (!GITHUB_FULL_NAME_RE.test(repo)) {
    throw new Error("A GitHub repository (owner/name) is required to open a pull request.");
  }
  const [owner, name] = repo.split("/") as [string, string];
  const token = await Effect.runPromise(
    resolveAgentChatGithubTokenEffect({ orgId: input.orgId, env: input.env })
  );
  if (!token) {
    throw new Error("Connect GitHub before opening a pull request.");
  }
  const fetchImpl: GithubFetch = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const api = githubApiBase(input.env.CLAWQL_GITHUB_HOST?.trim() || "github.com", input.env);
  const fallback = {
    title: input.title,
    branch: input.branch,
    base: input.base,
    body: input.body,
  };

  const findExisting = async (): Promise<AgentChatPullRequest | null> => {
    const query = `${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?head=${encodeURIComponent(`${owner}:${input.branch}`)}&state=open`;
    const listed = await githubGetJson(fetchImpl, query, token);
    if (!listed.ok || !Array.isArray(listed.body) || listed.body.length === 0) return null;
    return parseGithubPullRow(listed.body[0], fallback);
  };

  const existingBefore = await findExisting();
  if (existingBefore) return existingBefore;

  const created = await githubPostJson(
    fetchImpl,
    `${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
    token,
    {
      title: input.title,
      body: input.body,
      head: input.branch,
      base: input.base,
    }
  );
  if (created.ok) {
    const parsed = parseGithubPullRow(created.body, fallback);
    if (!parsed) throw new Error("GitHub created a pull request without returning a URL.");
    return parsed;
  }
  if (created.status === 422) {
    const existingAfter = await findExisting();
    if (existingAfter) return existingAfter;
  }
  throw new Error(extractGithubErrorDetail(created.body, created.status));
}

type PreparedRunnerPullRequestPayload = {
  readonly repository?: string | null;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly remoteBaseCommit?: string;
  readonly mergeBaseCommit?: string;
  readonly parentCommit?: string;
  readonly commitHash?: string;
  readonly treeHash?: string;
  readonly files?: readonly string[];
  readonly newFiles?: readonly string[];
  readonly isFollowUpPush?: boolean;
  readonly skippedSymlinks?: readonly string[];
};

/**
 * Park a high-tier "push and open pull request" permission. Does not push yet.
 * In hosted runner mode, asks the runner to prepare the exact commit (`commitHash`
 * + `treeHash` + non-empty `files`) and pins all of them in the approval digest.
 */
export const requestOpenAgentChatPullRequestEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly repository?: string | null;
  readonly branch?: string | null;
  readonly base?: string | null;
  readonly title?: string | null;
  readonly body?: string | null;
  readonly files?: readonly string[] | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly runnerTimeoutMs?: number;
  readonly runnerPollIntervalMs?: number;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const hosted = isHostedExecutionBlocked(env);
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) {
      if (hosted) {
        return yield* Effect.fail(
          new HostedExecutionBlockedError({ operation: "requestOpenAgentChatPullRequest" })
        );
      }
      return yield* Effect.fail(new Error("Session not found"));
    }

    const runnerHosted = hosted && Boolean(session.runnerId?.trim());
    if (hosted && !runnerHosted) {
      return yield* Effect.fail(
        new HostedExecutionBlockedError({ operation: "requestOpenAgentChatPullRequest" })
      );
    }

    if (runnerHosted) {
      yield* Effect.try({
        try: () =>
          requireRunnerSessionForControl({
            session,
            actorUserId: input.actorUserId?.trim() ?? "",
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    if (session.status === "working" || session.status === "waiting_approval") {
      return yield* Effect.fail(
        new Error("Finish or stop the current turn before opening a pull request.")
      );
    }
    if (session.pendingPermission) {
      return yield* Effect.fail(new Error("A permission is already parked for this session."));
    }

    const copy = generateAgentChatPullRequestCopy(session);
    const requestedBase =
      (input.base ?? session.repository?.ref ?? env.CLAWQL_AGENT_CHAT_PR_BASE ?? "main").trim() ||
      "main";
    const requestedBranch = yield* Effect.try({
      try: () => validatePushBranchName(input.branch?.trim() || copy.branch),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (requestedBranch.toLowerCase() === requestedBase.toLowerCase()) {
      return yield* Effect.fail(
        new Error(`Refusing to push directly to base branch "${requestedBranch}".`)
      );
    }
    const title = (input.title?.trim() || copy.title).trim();
    const body = typeof input.body === "string" ? input.body : copy.body;
    if (!releaseAllowedForPullRequest(title) || !releaseAllowedForPullRequest(body)) {
      return yield* Effect.fail(
        new Error(
          "Pull request title or body contains local-only document text and cannot be sent."
        )
      );
    }

    let repository = (
      input.repository?.trim() ||
      session.repository?.fullName?.trim() ||
      ""
    ).trim();
    let branch = requestedBranch;
    let base = requestedBase;
    let files: string[];
    let newFiles: string[] | undefined;
    let isFollowUpPush = false;
    let commitHash = "";
    let treeHash = "";
    let skippedSymlinks: string[] = [];

    if (runnerHosted) {
      const prepared = (yield* invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId?.trim() ?? "",
        command: {
          kind: "pull_request.prepare",
          branch: requestedBranch,
          baseBranch: requestedBase,
          commitMessage: `${title}\n\n${body}`.slice(0, 4000),
          ...(repository ? { expectedRepository: repository } : {}),
        },
        env,
        timeoutMs: input.runnerTimeoutMs,
        pollIntervalMs: input.runnerPollIntervalMs,
      })) as PreparedRunnerPullRequestPayload | null;

      commitHash = typeof prepared?.commitHash === "string" ? prepared.commitHash.trim() : "";
      treeHash = typeof prepared?.treeHash === "string" ? prepared.treeHash.trim() : "";
      if (!GIT_SHA_RE.test(commitHash) || !GIT_SHA_RE.test(treeHash)) {
        return yield* Effect.fail(
          new Error("Runner did not return a valid commitHash and treeHash for approval.")
        );
      }
      files = normalizePullRequestFiles(
        Array.isArray(prepared?.files)
          ? prepared.files.filter((f): f is string => typeof f === "string")
          : []
      );
      if (files.length === 0) {
        return yield* Effect.fail(
          new Error("There are no changed files to include in a pull request.")
        );
      }
      if (Array.isArray(prepared?.newFiles)) {
        newFiles = normalizePullRequestFiles(
          prepared.newFiles.filter((f): f is string => typeof f === "string")
        );
      }
      isFollowUpPush = prepared?.isFollowUpPush === true;
      skippedSymlinks = normalizePullRequestFiles(
        Array.isArray(prepared?.skippedSymlinks)
          ? prepared.skippedSymlinks.filter((f): f is string => typeof f === "string")
          : []
      );
      if (typeof prepared?.repository === "string" && prepared.repository.trim()) {
        repository = prepared.repository.trim();
      }
      if (typeof prepared?.branch === "string" && prepared.branch.trim()) {
        branch = prepared.branch.trim();
      }
      if (typeof prepared?.baseBranch === "string" && prepared.baseBranch.trim()) {
        base = prepared.baseBranch.trim();
      }
      if (!GITHUB_FULL_NAME_RE.test(repository)) {
        return yield* Effect.fail(
          new Error("A GitHub repository (owner/name) is required to open a pull request.")
        );
      }
    } else {
      const workspace = yield* resolveManagedStorePathEffect({
        orgId: input.orgId,
        env,
        segments: ["Dashboard", "agent-workspaces", session.id],
      }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

      yield* Effect.tryPromise({
        try: () => ensureGitRepo(workspace, env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      files = normalizePullRequestFiles(
        input.files ?? (session.changes ?? []).map((change) => change.path)
      );
    }

    const effectiveNewFiles = newFiles ?? files;
    const filesDigest = hashPullRequestFiles(files);
    const args: OpenPullRequestArgs = {
      kind: OPEN_PR_ARGS_KIND,
      sessionId: session.id,
      repository,
      branch,
      base,
      title,
      body,
      files,
      newFiles: effectiveNewFiles,
      ...(isFollowUpPush ? { isFollowUpPush: true } : {}),
      filesDigest,
      commitHash,
      treeHash,
      skippedSymlinks,
    };
    const argumentsJson = JSON.stringify(args);
    const argumentDigest = openPullRequestApprovalDigest({
      repository,
      branch,
      title,
      body,
      files,
      newFiles: effectiveNewFiles,
      commitHash,
      treeHash,
      skippedSymlinks,
    });
    const permissionId = `perm_pr_${randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const formatFileList = (list: readonly string[]): string =>
      `${list.slice(0, 10).join(", ")}${list.length > 10 ? `, +${list.length - 10} more` : ""}`;
    const followUpNote = isFollowUpPush
      ? ` — New changes in this push: ${
          effectiveNewFiles.length > 0
            ? formatFileList(effectiveNewFiles)
            : "(merged latest base branch)"
        }; Total PR files: ${formatFileList(files)}`
      : "";
    const skippedNote =
      skippedSymlinks.length > 0 ? ` (omitted symlinks: ${formatFileList(skippedSymlinks)})` : "";
    const prompt = `Push branch ${branch} and open pull request "${title}"${followUpNote}${skippedNote}`;

    const parked = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const row = sessions.find((item) => item.id === session.id);
        if (!row) throw new Error("Session not found");
        const next: AgentChatSession = {
          ...row,
          status: "waiting_approval",
          pendingPermission: {
            id: permissionId,
            prompt,
            createdAt,
            argumentDigest,
            wormEntryId: null,
            argumentsJson,
            decision: null,
            decidedBy: null,
            decidedAt: null,
          },
          updatedAt: createdAt,
        };
        const withActivity = appendAgentChatActivity(
          next,
          "status",
          "Pull request approval required",
          `Push and open PR parked for approval (${branch}).`,
          { policyDecision: { outcome: "parked", ruleId: "agent_chat.open_pr" } }
        );
        return {
          sessions: replaceAgentChatSession(sessions, withActivity),
          result: withActivity,
        };
      },
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.open_pr_parked",
        outcome: `session=${session.id}; permission=${permissionId}`,
        tone: "warn",
        details: { sessionId: session.id, permissionId },
      },
      env
    ).pipe(Effect.catch(() => Effect.void));

    yield* notifyAgentChatParkedEffect({
      orgId: input.orgId,
      sessionId: session.id,
      permissionId,
      prompt,
      env,
    }).pipe(Effect.catch(() => Effect.void));

    return parked;
  });

/** GitHub's own page for opening a pull request from a branch that is already pushed. */
export function manualPullRequestUrl(input: {
  readonly repository: string;
  readonly base: string;
  readonly branch: string;
  readonly env: NodeJS.ProcessEnv;
}): string {
  const host = input.env.CLAWQL_GITHUB_HOST?.trim() || "github.com";
  const ref = (name: string) => name.split("/").map(encodeURIComponent).join("/");
  return `https://${host}/${input.repository}/compare/${ref(input.base)}...${ref(input.branch)}?expand=1`;
}

/** T42b: with GitHub not connected, the branch is pushed and the person opens the pull request. */
const recordPushedForManualPullRequestEffect = (input: {
  readonly session: AgentChatSession;
  readonly repository: string;
  readonly base: string;
  readonly branch: string;
  readonly orgId: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const url = manualPullRequestUrl(input);
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.open_pr",
        outcome: `session=${input.session.id}; pushed ${input.branch}; GitHub is not connected`,
        tone: "ok",
        details: { sessionId: input.session.id, branch: input.branch },
      },
      input.env
    ).pipe(Effect.catch(() => Effect.void));
    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const row = sessions.find((item) => item.id === input.session.id) ?? input.session;
        const noted = appendAgentChatActivity(
          appendAgentChatMessage(
            { ...row, status: "done", pendingPermission: null },
            "system",
            `Branch "${input.branch}" was pushed. GitHub is not connected, so open the pull request yourself: ${url}`
          ),
          "status",
          "Branch pushed",
          url,
          { policyDecision: { outcome: "allowed", ruleId: "agent_chat.open_pr" } }
        );
        return { sessions: replaceAgentChatSession(sessions, noted), result: noted };
      },
    });
  });

/**
 * After allow-once on an open_pull_request permission, verify immutable approval
 * fields (including exact commitHash, treeHash, and non-empty files), push that
 * exact commit on the paired runner, and open the GitHub PR via REST API.
 */
export const executeOpenAgentChatPullRequestEffect = (input: {
  readonly session: AgentChatSession;
  readonly args: OpenPullRequestArgs;
  readonly approvedDigest?: string | null;
  readonly candidate?: Partial<OpenPullRequestApprovalFields>;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: GithubFetch;
  readonly runnerTimeoutMs?: number;
  readonly runnerPollIntervalMs?: number;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (
      !releaseAllowedForPullRequest(input.args.title) ||
      !releaseAllowedForPullRequest(input.args.body)
    ) {
      return yield* Effect.fail(
        new Error(
          "Pull request title or body contains local-only document text and cannot be sent."
        )
      );
    }
    const hosted = isHostedExecutionBlocked(env);
    const runnerHosted = hosted && Boolean(input.session.runnerId?.trim());

    if (hosted && !runnerHosted) {
      return yield* Effect.fail(
        new HostedExecutionBlockedError({ operation: "executeOpenAgentChatPullRequest" })
      );
    }

    const digestToCheck =
      input.approvedDigest !== undefined
        ? input.approvedDigest
        : openPullRequestApprovalDigest({
            repository: input.args.repository,
            branch: input.args.branch,
            title: input.args.title,
            body: input.args.body,
            files: input.args.files,
            newFiles: input.args.newFiles,
            commitHash: input.args.commitHash,
            treeHash: input.args.treeHash,
            skippedSymlinks: input.args.skippedSymlinks,
          });

    const sessionCandidate: Partial<OpenPullRequestApprovalFields> = {
      ...(input.session.repository?.fullName?.trim()
        ? { repository: input.session.repository.fullName.trim() }
        : {}),
      ...(!runnerHosted && input.session.changes.length > 0 && input.args.files.length > 0
        ? { files: input.session.changes.map((c) => c.path) }
        : {}),
      ...input.candidate,
    };

    yield* Effect.try({
      try: () =>
        verifyOpenPullRequestApproval({
          approved: input.args,
          approvedDigest: digestToCheck,
          candidate: sessionCandidate,
          requireCommitPin: runnerHosted,
          requireNonEmptyFiles: runnerHosted,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const validatedBranch = yield* Effect.try({
      try: () => validatePushBranchName(input.args.branch),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (validatedBranch.toLowerCase() === input.args.base.trim().toLowerCase()) {
      return yield* Effect.fail(
        new Error(`Refusing to push directly to base branch "${validatedBranch}".`)
      );
    }

    if (
      !input.args.isFollowUpPush &&
      input.session.pullRequest?.url &&
      input.session.pullRequest.branch === validatedBranch
    ) {
      return input.session;
    }

    let pullRequest: AgentChatPullRequest;

    if (runnerHosted) {
      yield* invokeRunnerControlEffect({
        orgId: input.orgId,
        session: input.session,
        actorUserId: input.actorUserId?.trim() ?? "",
        command: {
          kind: "pull_request.push",
          branch: validatedBranch,
          commitHash: input.args.commitHash,
          treeHash: input.args.treeHash,
          baseBranch: input.args.base,
          ...(input.args.repository ? { expectedRepository: input.args.repository } : {}),
          expectedFiles: [...input.args.files],
          expectedSkippedSymlinks: [...(input.args.skippedSymlinks ?? [])],
        },
        env,
        timeoutMs: input.runnerTimeoutMs,
        pollIntervalMs: input.runnerPollIntervalMs,
      }).pipe(
        Effect.mapError((cause) => {
          const scrubbed = scrubPullRequestErrorSecrets(cause.message);
          if (cause instanceof RunnerControlError) {
            return new RunnerControlError(
              cause.status,
              scrubbed,
              cause.code,
              cause.gitConfigRefused
            );
          }
          return new Error(scrubbed);
        })
      );

      if (
        input.args.isFollowUpPush &&
        input.session.pullRequest?.url &&
        input.session.pullRequest.branch === validatedBranch
      ) {
        pullRequest = input.session.pullRequest;
      } else {
        const token = yield* resolveAgentChatGithubTokenEffect({ orgId: input.orgId, env });
        if (!token) {
          return yield* recordPushedForManualPullRequestEffect({
            session: input.session,
            repository: input.args.repository,
            base: input.args.base,
            branch: validatedBranch,
            orgId: input.orgId,
            actor: input.actor,
            env,
          });
        }
        pullRequest = yield* Effect.tryPromise({
          try: () =>
            createPullRequestViaGithubApi({
              repository: input.args.repository,
              title: input.args.title,
              body: input.args.body,
              base: input.args.base,
              branch: validatedBranch,
              orgId: input.orgId,
              env,
              fetchImpl: input.fetchImpl,
            }),
          catch: (cause) => {
            const reason = scrubPullRequestErrorSecrets(
              cause instanceof Error ? cause.message : String(cause)
            );
            return new Error(
              `Branch "${validatedBranch}" was pushed, but creating the GitHub pull request failed: ${reason}. Retry to open the pull request without creating a duplicate.`
            );
          },
        }).pipe(
          Effect.tapError((err) =>
            mutateAgentChatJournalEffect({
              orgId: input.orgId,
              env,
              mutate: (sessions) => {
                const row = sessions.find((item) => item.id === input.session.id) ?? input.session;
                const noted = appendAgentChatActivity(
                  row,
                  "status",
                  "Branch pushed; pull request creation failed",
                  err.message
                );
                return {
                  sessions: replaceAgentChatSession(sessions, noted),
                  result: noted,
                };
              },
            }).pipe(Effect.catch(() => Effect.void))
          )
        );
      }
    } else {
      const workspace = yield* resolveManagedStorePathEffect({
        orgId: input.orgId,
        env,
        segments: ["Dashboard", "agent-workspaces", input.session.id],
      }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

      yield* Effect.tryPromise({
        try: async () => {
          await ensureGitRepo(workspace, env);
          await commitAndPush({
            workspace,
            branch: validatedBranch,
            base: input.args.base,
            title: input.args.title,
            body: input.args.body,
            actor: input.actor,
            env,
          });
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });

      pullRequest = yield* Effect.tryPromise({
        try: () =>
          createPullRequestViaGhCli({
            workspace,
            title: input.args.title,
            body: input.args.body,
            base: input.args.base,
            branch: validatedBranch,
            orgId: input.orgId,
            env,
          }),
        catch: (cause) => {
          const reason = scrubPullRequestErrorSecrets(
            cause instanceof Error ? cause.message : String(cause)
          );
          return new Error(
            `Branch "${validatedBranch}" was pushed, but creating the GitHub pull request failed: ${reason}. Retry to open the pull request without creating a duplicate.`
          );
        },
      });
    }

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.open_pr",
        outcome: `session=${input.session.id}; url=${pullRequest.url}`,
        tone: "ok",
        details: { sessionId: input.session.id, pullRequestUrl: pullRequest.url },
      },
      env
    ).pipe(Effect.catch(() => Effect.void));

    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const row = sessions.find((item) => item.id === input.session.id) ?? input.session;
        const withPr: AgentChatSession = {
          ...row,
          pullRequest,
          pendingPermission: null,
          status: "done",
          updatedAt: new Date().toISOString(),
        };
        const withMessage = appendAgentChatMessage(
          withPr,
          "system",
          `Opened pull request ${pullRequest.url}`
        );
        const withActivity = appendAgentChatActivity(
          withMessage,
          "status",
          "Pull request opened",
          pullRequest.url,
          { policyDecision: { outcome: "allowed", ruleId: "agent_chat.open_pr" } }
        );
        return {
          sessions: replaceAgentChatSession(sessions, withActivity),
          result: withActivity,
        };
      },
    });
  });
