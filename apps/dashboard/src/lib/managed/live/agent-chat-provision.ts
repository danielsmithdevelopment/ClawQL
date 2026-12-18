/**
 * ADR 0021 — materialize a real git checkout into the Agent Chat session workspace.
 *
 * Remote runners own clone/worktree. Local fallback clones into the already-asserted
 * session leaf using the same GitHub token path as Track C4 open-PR.
 */
import { spawn } from "node:child_process";
import { access, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { Effect } from "effect";

export type AgentChatRepositoryBinding = {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly ref: string;
  readonly cloneUrl: string;
  readonly headSha: string | null;
  readonly provisionedAt: string | null;
};

export type AgentChatRepositoryInput = {
  readonly fullName: string;
  readonly ref?: string | null;
  readonly cloneUrl?: string | null;
};

const OWNER_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9._/\-]+$/;

export function parseRepositoryFullName(raw: string): { owner: string; name: string } | null {
  const trimmed = raw.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
  if (!OWNER_NAME_RE.test(trimmed)) return null;
  const [owner, name] = trimmed.split("/");
  if (!owner || !name) return null;
  return { owner, name };
}

export function normalizeRepositoryInput(
  input: AgentChatRepositoryInput | null | undefined
): AgentChatRepositoryBinding | null {
  if (!input?.fullName?.trim()) return null;
  const parsed = parseRepositoryFullName(input.fullName);
  if (!parsed) return null;
  const refRaw = (input.ref ?? "main").trim() || "main";
  if (!REF_RE.test(refRaw) || refRaw.includes("..")) return null;
  const cloneUrl =
    typeof input.cloneUrl === "string" && input.cloneUrl.trim()
      ? input.cloneUrl.trim()
      : `https://github.com/${parsed.owner}/${parsed.name}.git`;
  if (!/^https:\/\//i.test(cloneUrl) && !/^file:\/\//i.test(cloneUrl)) return null;
  if (cloneUrl.includes("@") && !/^file:/i.test(cloneUrl)) {
    // Reject credential-bearing URLs in journal input.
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

export function normalizeAgentChatRepository(raw: unknown): AgentChatRepositoryBinding | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const fullName =
    typeof row.fullName === "string"
      ? row.fullName
      : typeof row.owner === "string" && typeof row.name === "string"
        ? `${row.owner}/${row.name}`
        : "";
  const base = normalizeRepositoryInput({
    fullName,
    ref: typeof row.ref === "string" ? row.ref : "main",
    cloneUrl: typeof row.cloneUrl === "string" ? row.cloneUrl : null,
  });
  if (!base) return null;
  return {
    ...base,
    headSha: typeof row.headSha === "string" && row.headSha.trim() ? row.headSha.trim() : null,
    provisionedAt:
      typeof row.provisionedAt === "string" && row.provisionedAt.trim()
        ? row.provisionedAt.trim()
        : null,
  };
}

function gitBin(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_GIT_BIN?.trim() || "git";
}

function githubToken(env: NodeJS.ProcessEnv): string {
  return (
    env.CLAWQL_GITHUB_TOKEN?.trim() ||
    env.GITHUB_TOKEN?.trim() ||
    env.GH_TOKEN?.trim() ||
    ""
  );
}

function scrubSecrets(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("[redacted]");
}

async function runGit(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  extraEnv: Record<string, string | undefined> = {}
): Promise<{ stdout: string; stderr: string }> {
  const bin = gitBin(env);
  const token = githubToken(env);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: { ...env, ...extraEnv, GIT_TERMINAL_PROMPT: "0" },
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

/**
 * Clone (or refresh) `repository` into `workspace`. Idempotent when `.git` already exists
 * and `origin` matches; otherwise fails closed rather than deleting a dirty tree.
 */
export const provisionAgentChatWorkspaceEffect = (input: {
  readonly workspace: string;
  readonly repository: AgentChatRepositoryBinding;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRepositoryBinding, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const repo = input.repository;
    const workspace = input.workspace;
    const token = githubToken(env);
    const empty = yield* Effect.tryPromise({
      try: () => workspaceLooksEmpty(workspace),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const hasGit = yield* Effect.tryPromise({
      try: async () => {
        try {
          await access(join(workspace, ".git"));
          return true;
        } catch {
          return false;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    if (hasGit) {
      const remote = yield* Effect.tryPromise({
        try: () => runGit(["remote", "get-url", "origin"], workspace, env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "" })));
      const origin = remote.stdout.trim().replace(/\.git$/i, "");
      const expected = repo.cloneUrl.replace(/\.git$/i, "");
      if (origin && !origin.endsWith(`${repo.owner}/${repo.name}`) && origin !== expected) {
        return yield* Effect.fail(
          new Error(
            `Workspace already has origin ${origin || "(none)"}; expected ${repo.fullName}.`
          )
        );
      }
      yield* Effect.tryPromise({
        try: () => runGit(["fetch", "origin", repo.ref, "--depth", "1"], workspace, env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.ignore);
      const head = yield* Effect.tryPromise({
        try: () => runGit(["rev-parse", "HEAD"], workspace, env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return {
        ...repo,
        headSha: head.stdout.trim() || null,
        provisionedAt: repo.provisionedAt ?? new Date().toISOString(),
      };
    }

    if (!empty) {
      return yield* Effect.fail(
        new Error(
          "Session workspace is not empty and is not a git checkout. Refuse to overwrite."
        )
      );
    }

    let askPass: string | null = null;
    const cloneEnv: Record<string, string | undefined> = {};
    if (token && /^https:\/\//i.test(repo.cloneUrl)) {
      askPass = yield* Effect.tryPromise({
        try: () => writeAskPass(token),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      cloneEnv.GIT_ASKPASS = askPass;
    }

    const cleanupAskPass = Effect.tryPromise({
      try: async () => {
        if (askPass) await rm(askPass, { force: true }).catch(() => undefined);
      },
      catch: () => new Error("askpass_cleanup"),
    }).pipe(Effect.ignore);

    // Clone into the asserted session leaf (must already be empty).
    yield* Effect.tryPromise({
      try: () =>
        runGit(
          [
            "clone",
            "--branch",
            repo.ref,
            "--single-branch",
            "--depth",
            "1",
            repo.cloneUrl,
            ".",
          ],
          workspace,
          env,
          cloneEnv
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.ensuring(cleanupAskPass));

    const head = yield* Effect.tryPromise({
      try: () => runGit(["rev-parse", "HEAD"], workspace, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return {
      ...repo,
      headSha: head.stdout.trim() || null,
      provisionedAt: new Date().toISOString(),
    };
  });

export type AgentChatRepoListItem = {
  readonly fullName: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
};

/**
 * List repositories the org token can see (best-effort). Empty list when `gh`/token missing.
 */
export const listAgentChatRepositoriesEffect = (input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly limit?: number;
}): Effect.Effect<readonly AgentChatRepoListItem[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const token = githubToken(env);
    if (!token) return [];
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
    const gh = env.CLAWQL_GH_BIN?.trim() || "gh";
    const result = yield* Effect.tryPromise({
      try: () =>
        new Promise<{ stdout: string }>((resolve, reject) => {
          const child = spawn(
            gh,
            [
              "repo",
              "list",
              "--limit",
              String(limit),
              "--json",
              "nameWithOwner,url,defaultBranchRef",
            ],
            {
              env: { ...env, GH_TOKEN: token, GITHUB_TOKEN: token },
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
      const parsed = JSON.parse(result.stdout) as Array<{
        nameWithOwner?: string;
        url?: string;
        defaultBranchRef?: { name?: string };
      }>;
      return parsed
        .map((row) => {
          const fullName = typeof row.nameWithOwner === "string" ? row.nameWithOwner : "";
          if (!parseRepositoryFullName(fullName)) return null;
          return {
            fullName,
            cloneUrl:
              typeof row.url === "string" && row.url.trim()
                ? `${row.url.replace(/\/$/, "")}.git`
                : `https://github.com/${fullName}.git`,
            defaultBranch:
              typeof row.defaultBranchRef?.name === "string" && row.defaultBranchRef.name
                ? row.defaultBranchRef.name
                : "main",
          } satisfies AgentChatRepoListItem;
        })
        .filter((row): row is AgentChatRepoListItem => row !== null);
    } catch {
      return [];
    }
  });
