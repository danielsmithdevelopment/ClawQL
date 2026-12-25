/**
 * ADR 0021 — materialize a real git checkout into the Agent Chat session workspace.
 *
 * Remote runners own clone/worktree. Local fallback clones into the already-asserted
 * session leaf using the same GitHub token path as Track C4 open-PR.
 *
 * Security: never trust a client-supplied cloneUrl. HTTPS URLs are derived from
 * owner/name + an allowlisted host. file:// is only for the e2e harness double gate.
 * Askpass (GitHub token) is only attached for allowlisted HTTPS hosts.
 */
import { spawn } from "node:child_process";
import { access, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { Effect } from "effect";

import {
  CONNECT_GITHUB_REPOSITORIES_REASON,
  envForGithubCli,
  resolveAgentChatGithubTokenEffect,
} from "@/lib/managed/live/agent-chat-github-token";
import {
  githubApiBase,
  githubGetJson,
  type GithubFetch,
} from "@/lib/managed/live/agent-chat-github-api";
import {
  assertHostExecutionAllowed,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";

export type AgentChatMaterializationStrategy = "cow" | "worktree" | "copy" | "clone";

export type AgentChatRepositoryBinding = {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly ref: string;
  readonly cloneUrl: string;
  readonly headSha: string | null;
  readonly provisionedAt: string | null;
  /**
   * Honesty when an existing checkout could not be refreshed (e.g. private
   * HTTPS without askpass on the refresh path). Null when clone/fetch succeeded.
   */
  readonly refreshNote?: string | null;
  /**
   * Honesty when soft-delete could not tear down a worktree leaf (anchors may
   * still be live for silent prune). Null when teardown succeeded or was N/A.
   */
  readonly teardownNote?: string | null;
  /** ADR 0023: org registry id when the thread used a registered repository. */
  readonly repositoryId?: string | null;
  /** ADR 0023: how the session leaf was derived from the org base (or legacy clone). */
  readonly materialization?: AgentChatMaterializationStrategy | null;
  /** ADR 0023: HEAD of the org base at materialization time. */
  readonly baseHeadSha?: string | null;
};

export type AgentChatRepositoryInput = {
  readonly fullName: string;
  readonly ref?: string | null;
  /**
   * Ignored for HTTPS (always derived). `file://` only when the e2e harness
   * double gate is set — never from production API clients.
   */
  readonly cloneUrl?: string | null;
};

/** Segment: alphanumerics, underscore, hyphen, single dots — not `..`. */
const OWNER_OR_NAME_RE = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$|^[A-Za-z0-9_]$/;
const REF_RE = /^[A-Za-z0-9._/\-]+$/;

const DEFAULT_GIT_HOST = "github.com";

export function isE2eFileCloneAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "production" && env.CLAWQL_E2E_HARNESS === "1";
}

/** Allowlisted clone hosts (default github.com). Comma-separated override. */
export function allowedAgentChatGitHosts(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = env.CLAWQL_AGENT_CHAT_GIT_HOSTS?.trim();
  if (!raw) return [DEFAULT_GIT_HOST];
  const hosts = raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return hosts.length > 0 ? hosts : [DEFAULT_GIT_HOST];
}

export function deriveHttpsCloneUrl(
  owner: string,
  name: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const host = allowedAgentChatGitHosts(env)[0] ?? DEFAULT_GIT_HOST;
  return `https://${host}/${owner}/${name}.git`;
}

export function isAllowedHttpsCloneUrl(
  cloneUrl: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  try {
    const url = new URL(cloneUrl);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    if (url.port && url.port !== "443") return false;
    const host = url.hostname.toLowerCase();
    if (!allowedAgentChatGitHosts(env).includes(host)) return false;
    // Path must be /owner/name.git exactly (no extra segments).
    const path = url.pathname.replace(/\/$/, "");
    const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(path);
    if (!match) return false;
    return Boolean(match[1] && match[2] && !match[1].includes("..") && !match[2].includes(".."));
  } catch {
    return false;
  }
}

function isSafeOwnerOrName(segment: string): boolean {
  if (!segment || segment.includes("..") || segment.includes("/") || segment.includes("\\")) {
    return false;
  }
  return OWNER_OR_NAME_RE.test(segment);
}

export function parseRepositoryFullName(raw: string): { owner: string; name: string } | null {
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "");
  const parts = trimmed.split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!owner || !name || !isSafeOwnerOrName(owner) || !isSafeOwnerOrName(name)) return null;
  return { owner, name };
}

export function normalizeRepositoryInput(
  input: AgentChatRepositoryInput | null | undefined,
  options?: { readonly env?: NodeJS.ProcessEnv }
): AgentChatRepositoryBinding | null {
  if (!input?.fullName?.trim()) return null;
  const env = options?.env ?? process.env;
  const parsed = parseRepositoryFullName(input.fullName);
  if (!parsed) return null;
  const refRaw = (input.ref ?? "main").trim() || "main";
  if (!REF_RE.test(refRaw) || refRaw.includes("..")) return null;

  const derived = deriveHttpsCloneUrl(parsed.owner, parsed.name, env);
  const requested = typeof input.cloneUrl === "string" ? input.cloneUrl.trim() : "";

  let cloneUrl = derived;
  if (requested) {
    if (/^file:\/\//i.test(requested)) {
      if (isE2eFileCloneAllowed(env) && !requested.includes("..")) {
        cloneUrl = requested;
      } else {
        // Outside the e2e gate (or journal reload without harness): keep the
        // binding but drop file:// so cross-tenant paths cannot round-trip.
        cloneUrl = derived;
      }
    } else if (/^https:\/\//i.test(requested)) {
      // Never honor a client/journal HTTPS URL that differs from the derived allowlisted URL.
      // (Prevents askpass token exfiltration to attacker hosts.)
      cloneUrl = derived;
    } else {
      return null;
    }
  }

  if (/^https:\/\//i.test(cloneUrl) && !isAllowedHttpsCloneUrl(cloneUrl, env)) {
    return null;
  }

  return {
    owner: parsed.owner,
    name: parsed.name,
    fullName: `${parsed.owner}/${parsed.name}`,
    ref: refRaw,
    cloneUrl,
    headSha: null,
    provisionedAt: null,
  };
}

export function normalizeAgentChatRepository(
  raw: unknown,
  options?: { readonly env?: NodeJS.ProcessEnv }
): AgentChatRepositoryBinding | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const fullName =
    typeof row.fullName === "string"
      ? row.fullName
      : typeof row.owner === "string" && typeof row.name === "string"
        ? `${row.owner}/${row.name}`
        : "";
  // Re-derive HTTPS from owner/name; file:// only if e2e gate still holds.
  const base = normalizeRepositoryInput(
    {
      fullName,
      ref: typeof row.ref === "string" ? row.ref : "main",
      cloneUrl: typeof row.cloneUrl === "string" ? row.cloneUrl : null,
    },
    options
  );
  if (!base) return null;
  const materializationRaw =
    typeof row.materialization === "string" ? row.materialization.trim() : "";
  const materialization =
    materializationRaw === "cow" ||
    materializationRaw === "worktree" ||
    materializationRaw === "copy" ||
    materializationRaw === "clone"
      ? materializationRaw
      : null;
  return {
    ...base,
    headSha: typeof row.headSha === "string" && row.headSha.trim() ? row.headSha.trim() : null,
    provisionedAt:
      typeof row.provisionedAt === "string" && row.provisionedAt.trim()
        ? row.provisionedAt.trim()
        : null,
    refreshNote:
      typeof row.refreshNote === "string" && row.refreshNote.trim() ? row.refreshNote.trim() : null,
    teardownNote:
      typeof row.teardownNote === "string" && row.teardownNote.trim()
        ? row.teardownNote.trim()
        : null,
    repositoryId:
      typeof row.repositoryId === "string" && row.repositoryId.trim()
        ? row.repositoryId.trim()
        : null,
    materialization,
    baseHeadSha:
      typeof row.baseHeadSha === "string" && row.baseHeadSha.trim() ? row.baseHeadSha.trim() : null,
  };
}

/** Compare clone URLs by host+path only (strip credentials / trailing .git). */
export function normalizeCloneUrlForCompare(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    const path = parsed.pathname.replace(/\/$/, "").replace(/\.git$/i, "");
    return `${parsed.protocol}//${parsed.host}${path}`.toLowerCase();
  } catch {
    return url
      .replace(/\.git$/i, "")
      .replace(/\/$/, "")
      .toLowerCase();
  }
}

function gitBin(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_GIT_BIN?.trim() || "git";
}

function scrubSecrets(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("[redacted]");
}

async function runGit(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraEnv: Record<string, string | undefined> = {},
  token = ""
): Promise<{ stdout: string; stderr: string }> {
  assertHostExecutionAllowed("provisionAgentChatGit", env);
  const bin = gitBin(env);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      // Ignore host `url.*.insteadOf` (e.g. Cursor managed auth embedding a
      // token). Credentials must come from askpass, never from global rewrite.
      env: {
        ...env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        ...extraEnv,
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          scrubSecrets(
            `git ${args[0] ?? ""} failed (${code}): ${(stderr || stdout).trim() || "no output"}`,
            token
          )
        )
      );
    });
  });
}

async function workspaceLooksEmpty(workspace: string): Promise<boolean> {
  try {
    await access(join(workspace, ".git"));
    return false;
  } catch {
    /* no git yet */
  }
  const entries = await readdir(workspace).catch(() => [] as string[]);
  return entries.length === 0;
}

async function writeAskPass(token: string): Promise<string> {
  const path = join(tmpdir(), `clawql-git-askpass-${randomBytes(8).toString("hex")}`);
  const safeToken = token.replace(/'/g, `'\"'\"'`);
  // Git prompts twice (Username / Password). Keep the token out of git argv.
  const script = `#!/bin/sh
case "$1" in
  *Username*|*username*) printf '%s\\n' 'x-access-token' ;;
  *) printf '%s\\n' '${safeToken}' ;;
esac
`;
  await writeFile(path, script, { mode: 0o700 });
  return path;
}

const provisionLocks = new Map<string, Promise<void>>();

async function withProvisionLock<T>(workspace: string, fn: () => Promise<T>): Promise<T> {
  const prev = provisionLocks.get(workspace) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  provisionLocks.set(workspace, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (provisionLocks.get(workspace) === tail) provisionLocks.delete(workspace);
  }
}

async function workspaceHasGit(workspace: string): Promise<boolean> {
  try {
    await access(join(workspace, ".git"));
    return true;
  } catch {
    return false;
  }
}

export async function refreshExistingCheckout(input: {
  readonly workspace: string;
  readonly repo: AgentChatRepositoryBinding;
  readonly env: NodeJS.ProcessEnv;
  readonly token?: string;
}): Promise<AgentChatRepositoryBinding> {
  const { workspace, repo, env } = input;
  const token = input.token ?? "";
  // Prefer ls-remote --get-url so local url.*.insteadOf rewrites are visible
  // (same lesson as git remote -v lying under host managed auth).
  const remote = await runGit(
    ["ls-remote", "--get-url", "origin"],
    workspace,
    env,
    {},
    token
  ).catch(() => ({
    stdout: "",
    stderr: "",
  }));
  const origin = remote.stdout.trim();
  const originFile = /^file:\/\//i.test(origin);
  // Journal rows persist the allowlisted HTTPS URL, so a later turn sees an
  // HTTPS binding even when the e2e harness cloned from file://. The checkout
  // origin stays file://. Host match applies to HTTPS origins only; a file://
  // origin is readable solely while the harness double gate is on.
  if (originFile && !isE2eFileCloneAllowed(env)) {
    throw new Error("file:// clones are only allowed in the e2e harness.");
  }
  const originHttps = /^https:\/\//i.test(origin) || /^https:\/\//i.test(repo.cloneUrl);
  // HTTPS: require exact host+path equality with the derived allowlisted URL.
  // endsWith(owner/name) would accept https://evil.example/owner/name.git and
  // launder attacker trees under our repository name in the journal.
  if (originHttps && !originFile) {
    if (!origin) {
      throw new Error(
        `Workspace git origin is missing; expected ${repo.cloneUrl} for ${repo.fullName}.`
      );
    }
    if (normalizeCloneUrlForCompare(origin) !== normalizeCloneUrlForCompare(repo.cloneUrl)) {
      throw new Error(
        `Workspace origin ${origin} does not match derived ${repo.cloneUrl} (${repo.fullName}).`
      );
    }
  }

  let refreshNote: string | null = null;
  if (/^https:\/\//i.test(origin) || /^https:\/\//i.test(repo.cloneUrl) || originFile) {
    // Deliberately no GIT_ASKPASS here. Refresh must not attach the org token:
    // the agent can rewrite .git/config (local survives GIT_CONFIG_* isolation),
    // and askpass on fetch would send credentials to whatever origin currently
    // points at. Public remotes refresh anonymously; private remotes stay stale
    // with an honest note until ADR 0023 moves fetch onto a shared base the
    // agent cannot rewrite.
    const fetched = await runGit(
      ["fetch", "origin", repo.ref, "--depth", "1"],
      workspace,
      env,
      {},
      token
    ).then(
      () => true as const,
      () => false as const
    );
    if (!fetched) {
      refreshNote = "refresh skipped (no credentials)";
    }
  }
  const head = await runGit(["rev-parse", "HEAD"], workspace, env, {}, token);
  return {
    ...repo,
    headSha: head.stdout.trim() || null,
    provisionedAt: repo.provisionedAt ?? new Date().toISOString(),
    refreshNote,
  };
}

/**
 * Clone (or refresh) `repository` into `workspace`. Idempotent when `.git` already exists
 * and `origin` matches; otherwise fails closed rather than deleting a dirty tree.
 * Serialized per workspace so detach + drain cannot double-clone into `.`.
 */
export const provisionAgentChatWorkspaceEffect = (input: {
  readonly workspace: string;
  readonly repository: AgentChatRepositoryBinding;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRepositoryBinding, Error> =>
  Effect.tryPromise({
    try: () =>
      withProvisionLock(input.workspace, async () => {
        const env = input.env ?? process.env;
        const repo = input.repository;
        const workspace = input.workspace;
        const token = await Effect.runPromise(
          resolveAgentChatGithubTokenEffect({ orgId: input.orgId ?? "", env })
        );

        // Defense in depth: refuse to clone or askpass for a non-allowlisted URL.
        if (/^https:\/\//i.test(repo.cloneUrl) && !isAllowedHttpsCloneUrl(repo.cloneUrl, env)) {
          throw new Error("Repository clone URL is not on the allowlisted git host.");
        }
        if (/^file:\/\//i.test(repo.cloneUrl) && !isE2eFileCloneAllowed(env)) {
          throw new Error("file:// clones are only allowed in the e2e harness.");
        }

        // Re-check under the lock — a concurrent provision may have just finished.
        if (await workspaceHasGit(workspace)) {
          return refreshExistingCheckout({ workspace, repo, env, token });
        }

        const empty = await workspaceLooksEmpty(workspace);
        if (!empty) {
          throw new Error(
            "Session workspace is not empty and is not a git checkout. Refuse to overwrite."
          );
        }

        // Askpass + clone in one async scope so the token script cannot outlive the call.
        let askPass: string | null = null;
        try {
          if (token && isAllowedHttpsCloneUrl(repo.cloneUrl, env)) {
            askPass = await writeAskPass(token);
          }
          await runGit(
            ["clone", "--branch", repo.ref, "--single-branch", "--depth", "1", repo.cloneUrl, "."],
            workspace,
            env,
            askPass ? { GIT_ASKPASS: askPass } : {},
            token
          );
        } finally {
          if (askPass) await rm(askPass, { force: true }).catch(() => undefined);
        }

        const head = await runGit(["rev-parse", "HEAD"], workspace, env, {}, token);
        return {
          ...repo,
          headSha: head.stdout.trim() || null,
          provisionedAt: new Date().toISOString(),
        };
      }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export type AgentChatRepoListItem = {
  readonly fullName: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  /** ADR 0023: present when the row comes from the org registry. */
  readonly id?: string;
  readonly baseStatus?: "missing" | "ready" | "refreshing" | "error";
  readonly source?: "registry" | "github";
};

export type AgentChatRepoListResult = {
  readonly repositories: readonly AgentChatRepoListItem[];
  readonly reason: string | null;
};

/** Per-request timeout for hosted GitHub repository listing (Daniel follow-up). */
export const AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_TIMEOUT_MS = 10_000;

/** GitHub allows up to 100; fixed page size for correct `page` offsets on every request. */
export const AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_PAGE_SIZE = 30;

/** Default list size for Agent Chat (route omits `limit`); above one GitHub page. */
export const AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_DEFAULT_LIMIT = 100;

/** Hard cap for hosted GitHub repository listing. */
export const AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_MAX_LIMIT = 100;

const defaultGithubFetch: GithubFetch = (url, init) => fetch(url, init);

/** Customer-actionable copy when GitHub rejects repository listing. */
export function githubRepositoryListFailureReason(status: number): string {
  if (status === 401) {
    return "Reconnect GitHub in Ontologiql — your stored token was rejected.";
  }
  if (status === 403) {
    return "Ontologiql cannot list your GitHub repositories with this token. Reconnect GitHub or grant the token the repo scope.";
  }
  if (status >= 500) {
    return "GitHub is temporarily unavailable. Try again in a few minutes.";
  }
  return `GitHub returned an error (HTTP ${status}) while listing repositories. Reconnect GitHub in Ontologiql if this continues.`;
}

function agentChatRepoListItemsFromFullNames(
  rows: Array<{ readonly fullName: string; readonly defaultBranch: string }>,
  env: NodeJS.ProcessEnv
): AgentChatRepoListItem[] {
  return rows
    .map((row) => {
      const parsedName = parseRepositoryFullName(row.fullName);
      if (!parsedName) return null;
      return {
        fullName: row.fullName,
        cloneUrl: deriveHttpsCloneUrl(parsedName.owner, parsedName.name, env),
        defaultBranch: row.defaultBranch || "main",
      } satisfies AgentChatRepoListItem;
    })
    .filter((row): row is AgentChatRepoListItem => row !== null);
}

function githubUserReposRawPageLength(body: unknown): number {
  return Array.isArray(body) ? body.length : 0;
}

function reposFromGithubApiPayload(body: unknown, env: NodeJS.ProcessEnv): AgentChatRepoListItem[] {
  if (!Array.isArray(body)) return [];
  const rows = body.map((row) => {
    if (!row || typeof row !== "object") return null;
    const record = row as { full_name?: unknown; default_branch?: unknown };
    const fullName = typeof record.full_name === "string" ? record.full_name : "";
    const defaultBranch =
      typeof record.default_branch === "string" && record.default_branch.trim()
        ? record.default_branch.trim()
        : "main";
    return fullName ? { fullName, defaultBranch } : null;
  });
  return agentChatRepoListItemsFromFullNames(
    rows.filter((row): row is { fullName: string; defaultBranch: string } => row !== null),
    env
  );
}

function reposFromGhCliPayload(body: unknown, env: NodeJS.ProcessEnv): AgentChatRepoListItem[] {
  if (!Array.isArray(body)) return [];
  const rows = body.map((row) => {
    if (!row || typeof row !== "object") return null;
    const record = row as {
      nameWithOwner?: unknown;
      defaultBranchRef?: { name?: unknown };
    };
    const fullName = typeof record.nameWithOwner === "string" ? record.nameWithOwner : "";
    const defaultBranch =
      typeof record.defaultBranchRef?.name === "string" && record.defaultBranchRef.name
        ? record.defaultBranchRef.name
        : "main";
    return fullName ? { fullName, defaultBranch } : null;
  });
  return agentChatRepoListItemsFromFullNames(
    rows.filter((row): row is { fullName: string; defaultBranch: string } => row !== null),
    env
  );
}

function hostedGithubRepoListReachabilityReason(status: number): string {
  if (status === -1) {
    return "Ontologiql could not reach GitHub in time. Try again.";
  }
  if (status === 0) {
    return "Ontologiql could not reach GitHub. Check your network and try again.";
  }
  return githubRepositoryListFailureReason(status);
}

const fetchHostedGithubRepoListPageEffect = (input: {
  readonly fetchImpl: GithubFetch;
  readonly api: string;
  readonly token: string;
  readonly page: number;
  readonly perPage: number;
}): Effect.Effect<
  { ok: true; body: unknown } | { ok: false; status: number },
  never
> =>
  Effect.tryPromise({
    try: () => {
      const url = `${input.api}/user/repos?per_page=${input.perPage}&page=${input.page}&sort=updated`;
      return githubGetJson(input.fetchImpl, url, input.token, {
        signal: AbortSignal.timeout(AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_TIMEOUT_MS),
      });
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.match({
      onFailure: (error) => ({
        ok: false as const,
        status: error.name === "AbortError" || error.name === "TimeoutError" ? -1 : 0,
      }),
      onSuccess: (value) => value,
    })
  );

const listAgentChatRepositoriesViaGithubApiEffect = (input: {
  readonly token: string;
  readonly env: NodeJS.ProcessEnv;
  readonly limit: number;
  readonly fetchImpl?: GithubFetch;
}): Effect.Effect<AgentChatRepoListResult, never> =>
  Effect.gen(function* () {
    const fetchImpl = input.fetchImpl ?? defaultGithubFetch;
    const host = allowedAgentChatGitHosts(input.env)[0] ?? DEFAULT_GIT_HOST;
    const api = githubApiBase(host, input.env);
    const perPage = AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_PAGE_SIZE;
    const repositories: AgentChatRepoListItem[] = [];
    let page = 1;
    while (true) {
      const result = yield* fetchHostedGithubRepoListPageEffect({
        fetchImpl,
        api,
        token: input.token,
        page,
        perPage,
      });
      if (!result.ok) {
        return {
          repositories: [],
          reason: hostedGithubRepoListReachabilityReason(result.status),
        };
      }
      const rawLength = githubUserReposRawPageLength(result.body);
      if (rawLength === 0) break;
      repositories.push(...reposFromGithubApiPayload(result.body, input.env));
      if (rawLength < perPage) break;
      if (repositories.length >= input.limit) break;
      page += 1;
    }
    return {
      repositories: repositories.slice(0, input.limit),
      reason: null,
    };
  });

/**
 * List repositories the org token can see (best-effort). Empty list when `gh`/token missing.
 * cloneUrl in the response is always derived (never a third-party host from gh metadata).
 * Hosted mode lists through GitHub's REST API and never starts `gh` (T01).
 */
export const listAgentChatRepositoriesEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly limit?: number;
  readonly fetchImpl?: GithubFetch;
}): Effect.Effect<AgentChatRepoListResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const limit = Math.min(
      Math.max(input.limit ?? AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_DEFAULT_LIMIT, 1),
      AGENT_CHAT_HOSTED_GITHUB_REPO_LIST_MAX_LIMIT
    );
    const token = yield* resolveAgentChatGithubTokenEffect({
      orgId: input.orgId,
      env,
    });
    if (!token) {
      return { repositories: [], reason: CONNECT_GITHUB_REPOSITORIES_REASON };
    }
    // T01: hosted servers never start `gh`. Org-vault lookup already refused the
    // server token when requireOrgVaultFromEnv is true.
    if (isHostedExecutionBlocked(env)) {
      return yield* listAgentChatRepositoriesViaGithubApiEffect({
        token,
        env,
        limit,
        fetchImpl: input.fetchImpl,
      });
    }
    const gh = env.CLAWQL_GH_BIN?.trim() || "gh";
    const result = yield* Effect.tryPromise({
      try: () =>
        new Promise<{ stdout: string }>((resolve, reject) => {
          const child = spawn(
            gh,
            ["repo", "list", "--limit", String(limit), "--json", "nameWithOwner,defaultBranchRef"],
            {
              env: envForGithubCli(env, token),
              stdio: ["ignore", "pipe", "pipe"],
            }
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (c: Buffer) => {
            stdout += c.toString("utf8");
          });
          child.stderr.on("data", (c: Buffer) => {
            stderr += c.toString("utf8");
          });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code === 0) resolve({ stdout });
            else reject(new Error(scrubSecrets(stderr || `gh repo list failed (${code})`, token)));
          });
        }),
      catch: () => new Error("gh_unavailable"),
    }).pipe(Effect.orElseSucceed(() => ({ stdout: "[]" })));

    try {
      const parsed = JSON.parse(result.stdout) as unknown;
      return {
        repositories: reposFromGhCliPayload(parsed, env),
        reason: null,
      };
    } catch {
      return { repositories: [], reason: null };
    }
  });
