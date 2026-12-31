/**
 * ADR 0023 — shared base checkout + session leaf materialization.
 *
 * Strategy (highest available first):
 * 1. filesystem copy-on-write (`cp --reflink=always`) when the volume supports it
 * 2. `git worktree` off the org base
 * 3. plain recursive copy of the base (never a remote re-clone for registered repos)
 *
 * Unregistered / legacy ADR 0021 threads still use per-session shallow clone.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, cp, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect } from "effect";

import { resolveAgentChatGithubTokenEffect } from "@/lib/managed/live/agent-chat-github-token";
import { assertHostExecutionAllowed } from "@/lib/managed/live/hosted-execution-guard";

import {
  deriveHttpsCloneUrl,
  isAllowedHttpsCloneUrl,
  isE2eFileCloneAllowed,
  normalizeCloneUrlForCompare,
  refreshExistingCheckout,
  type AgentChatMaterializationStrategy,
  type AgentChatRepositoryBinding,
} from "@/lib/managed/live/agent-chat-provision";
import {
  deleteAllClawqlWorktreeCheckpointRefs,
  isLinkedGitWorktree,
  listGitWorktreePaths,
} from "@/lib/managed/live/agent-chat-git-checkpoint";
import { markAgentChatCheckpointsUnrevertibleEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  getAgentChatRegisteredRepositoryEffect,
  resolveAgentChatRepoBaseDirEffect,
  updateAgentChatRepositoryBaseStateEffect,
  type AgentChatRegisteredRepository,
} from "@/lib/managed/live/agent-chat-repository-registry";
import {
  copyAgentChatIncludePathsEffect,
  type AgentChatIncludeCopyResult,
} from "@/lib/managed/live/agent-chat-worktree-include";
import { listAgentChatSessionsEffect } from "@/lib/managed/live/agent-session-journal";

const baseEnsureLocks = new Map<string, Promise<void>>();

async function withBaseEnsureLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = baseEnsureLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  baseEnsureLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (baseEnsureLocks.get(key) === tail) baseEnsureLocks.delete(key);
  }
}

export type AgentChatMaterializationResult = {
  readonly repository: AgentChatRepositoryBinding;
  readonly strategy: AgentChatMaterializationStrategy;
  readonly baseHeadSha: string | null;
  readonly cowSupported: boolean;
  readonly includedPaths: readonly string[];
  readonly skippedIncludePaths: AgentChatIncludeCopyResult["skipped"];
};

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
  assertHostExecutionAllowed("materializeAgentChatGit", env);
  const bin = gitBin(env);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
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

async function writeAskPass(token: string): Promise<string> {
  const path = join(tmpdir(), `clawql-git-askpass-${randomBytes(8).toString("hex")}`);
  const safeToken = token.replace(/'/g, `'\"'\"'`);
  const script = `#!/bin/sh
case "$1" in
  *Username*|*username*) printf '%s\\n' 'x-access-token' ;;
  *) printf '%s\\n' '${safeToken}' ;;
esac
`;
  await writeFile(path, script, { mode: 0o700 });
  return path;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function dirLooksEmpty(path: string): Promise<boolean> {
  const entries = await readdir(path).catch(() => [] as string[]);
  return entries.length === 0;
}

/**
 * Probe whether `cp --reflink=always` works for paths under `dir`.
 * Result is cached per absolute directory for the process lifetime.
 */
const cowProbeCache = new Map<string, boolean>();

export async function probeCowSupport(dir: string): Promise<boolean> {
  assertHostExecutionAllowed("probeCowSupport", process.env);
  const cached = cowProbeCache.get(dir);
  if (cached !== undefined) return cached;
  const probeRoot = await mkdtemp(join(dir, ".cow-probe-"));
  const src = join(probeRoot, "src.bin");
  const dst = join(probeRoot, "dst.bin");
  let supported = false;
  try {
    await writeFile(src, Buffer.alloc(4096, 7));
    supported = await new Promise<boolean>((resolve) => {
      const child = spawn("cp", ["--reflink=always", src, dst], {
        stdio: "ignore",
      });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
  } catch {
    supported = false;
  } finally {
    await rm(probeRoot, { recursive: true, force: true }).catch(() => undefined);
  }
  cowProbeCache.set(dir, supported);
  return supported;
}

/** Test helper — clear the process-local CoW probe cache. */
export function clearCowProbeCacheForTests(): void {
  cowProbeCache.clear();
}

async function workspaceHasGit(workspace: string): Promise<boolean> {
  return pathExists(join(workspace, ".git"));
}

/** Local git settings that can send a fetch, or the login it carries, somewhere else. */
const REDIRECTING_GIT_SETTING =
  /^(url\.|http\.|credential\.|include\.|includeif\.|remote\..*\.(proxy|vcs|uploadpack|pushurl)$|core\.(gitproxy|sshcommand|askpass|alternaterefscommand|worktree)$)/i;

/**
 * A session leaf is a linked worktree, so an agent's `git remote set-url` or
 * `git config` in its own folder also changes this shared base. Fetching the
 * base attaches the org's token. Refuse before git contacts any host.
 */
async function assertBaseStillPointsAt(
  baseDir: string,
  cloneUrl: string,
  fullName: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  if (!/^https:\/\//i.test(cloneUrl)) return;
  for (const target of ["origin", cloneUrl]) {
    const effective = (
      await runGit(["ls-remote", "--get-url", target], baseDir, env)
    ).stdout.trim();
    if (normalizeCloneUrlForCompare(effective) !== normalizeCloneUrlForCompare(cloneUrl)) {
      throw new Error(
        `Workspace origin ${effective} does not match derived ${cloneUrl} (${fullName}).`
      );
    }
  }
  const listed = await runGit(
    ["config", "--list", "--show-scope", "--name-only", "-z"],
    baseDir,
    env
  );
  const cells = listed.stdout.split("\0");
  for (let at = 0; at + 1 < cells.length; at += 2) {
    const [scope, name = ""] = [cells[at], cells[at + 1]];
    if (scope !== "command" && REDIRECTING_GIT_SETTING.test(name)) {
      throw new Error(
        `The shared copy of ${fullName} has a git setting that can redirect a fetch (${name}). Remove it before the next turn.`
      );
    }
  }
}

/**
 * Threads keep their checkpoints in per-worktree refs, and `git gc` in the base
 * does not look at those. Every fetch into the base may start an automatic gc,
 * so tell it to pack unreachable objects but never delete them.
 */
async function keepUnreachableObjects(baseDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  await runGit(["config", "gc.pruneExpire", "never"], baseDir, env);
}

async function ensureBaseCheckout(input: {
  readonly baseDir: string;
  readonly registered: AgentChatRegisteredRepository;
  readonly cloneUrl: string;
  readonly env: NodeJS.ProcessEnv;
  readonly orgId: string;
}): Promise<{ headSha: string; refreshNote: string | null }> {
  const { baseDir, registered, cloneUrl, env } = input;
  await mkdir(baseDir, { recursive: true });
  const token = await Effect.runPromise(
    resolveAgentChatGithubTokenEffect({ orgId: input.orgId, env })
  );
  let askPass: string | null = null;
  let refreshNote: string | null = null;
  try {
    if (token && isAllowedHttpsCloneUrl(cloneUrl, env)) {
      askPass = await writeAskPass(token);
    }
    const askEnv = askPass ? { GIT_ASKPASS: askPass } : {};
    if (await workspaceHasGit(baseDir)) {
      await assertBaseStillPointsAt(baseDir, cloneUrl, registered.fullName, env);
      // An agent can also write hooks into the shared copy. They must not see the token.
      const withoutHooks = ["-c", "core.hooksPath=/dev/null"];
      await keepUnreachableObjects(baseDir, env);
      try {
        await runGit(
          [...withoutHooks, "fetch", "origin", registered.defaultRef],
          baseDir,
          env,
          askEnv,
          token
        );
        // The base has no blobs until a checkout asks for them, so this fetches too.
        await runGit(
          [
            ...withoutHooks,
            "checkout",
            "-B",
            registered.defaultRef,
            `origin/${registered.defaultRef}`,
          ],
          baseDir,
          env,
          askEnv,
          token
        ).catch(async () => {
          await runGit(["checkout", registered.defaultRef], baseDir, env, {}, token);
        });
      } catch (cause) {
        // Existing base: a private fetch without credentials must stay honest,
        // not fail closed after the checkout already exists (ACR-09).
        if (!token) {
          refreshNote = "refresh skipped (no credentials)";
        } else {
          throw cause;
        }
      }
    } else {
      const empty = await dirLooksEmpty(baseDir);
      if (!empty) {
        throw new Error(
          `Repo base ${registered.id} is not empty and is not a git checkout. Refuse to overwrite.`
        );
      }
      // Treeless filter: full history metadata, blobs on demand (ADR 0023).
      await runGit(
        [
          "clone",
          "--filter=blob:none",
          "--branch",
          registered.defaultRef,
          "--single-branch",
          cloneUrl,
          ".",
        ],
        baseDir,
        env,
        askEnv,
        token
      );
      await keepUnreachableObjects(baseDir, env);
    }
  } finally {
    if (askPass) await rm(askPass, { force: true }).catch(() => undefined);
  }
  const head = await runGit(["rev-parse", "HEAD"], baseDir, env, {}, token);
  return { headSha: head.stdout.trim(), refreshNote };
}

async function materializeCow(baseDir: string, workspace: string): Promise<void> {
  assertHostExecutionAllowed("materializeCow", process.env);
  const empty = await dirLooksEmpty(workspace);
  if (!empty) {
    throw new Error("Session workspace is not empty; cannot CoW-materialize.");
  }
  // `cp --reflink=always` into an existing empty directory via trailing /.
  await new Promise<void>((resolve, reject) => {
    const child = spawn("cp", ["-a", "--reflink=always", `${baseDir}/.`, `${workspace}/`], {
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`reflink copy failed (${code})`))
    );
  });
}

async function materializeWorktree(
  baseDir: string,
  workspace: string,
  headSha: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const empty = await dirLooksEmpty(workspace);
  if (!empty) {
    throw new Error("Session workspace is not empty; cannot add a worktree.");
  }
  // `git worktree add` requires the path not to exist.
  await rm(workspace, { recursive: true, force: true });
  await runGit(["worktree", "add", "--detach", workspace, headSha], baseDir, env);
}

async function materializeCopy(baseDir: string, workspace: string): Promise<void> {
  const empty = await dirLooksEmpty(workspace);
  if (!empty && !(await workspaceHasGit(workspace))) {
    throw new Error("Session workspace is not empty; refuse to overwrite with a base copy.");
  }
  if (await workspaceHasGit(workspace)) {
    return;
  }
  await cp(baseDir, workspace, { recursive: true, force: true });
}

/** Ensure / refresh the org base checkout only (no session leaf). */
export const ensureAgentChatRepositoryBaseEffect = (input: {
  readonly orgId: string;
  readonly registered: AgentChatRegisteredRepository;
  readonly ref?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly cloneUrlOverride?: string | null;
}): Effect.Effect<{ headSha: string; baseDir: string }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const registered = input.registered;
    const ref = (input.ref ?? registered.defaultRef).trim() || registered.defaultRef;
    const derived = deriveHttpsCloneUrl(registered.owner, registered.name, env);
    let cloneUrl = derived;
    const override = input.cloneUrlOverride?.trim() ?? "";
    if (override) {
      if (/^file:\/\//i.test(override) && isE2eFileCloneAllowed(env) && !override.includes("..")) {
        cloneUrl = override;
      }
    }

    yield* updateAgentChatRepositoryBaseStateEffect({
      orgId: input.orgId,
      repositoryId: registered.id,
      env,
      baseState: {
        ...registered.baseState,
        status: "refreshing",
        note: null,
      },
    });

    const baseDir = yield* resolveAgentChatRepoBaseDirEffect({
      orgId: input.orgId,
      repositoryId: registered.id,
      env,
    });

    const baseResult = yield* Effect.tryPromise({
      try: () =>
        withBaseEnsureLock(`${input.orgId}:${registered.id}`, () =>
          ensureBaseCheckout({
            baseDir,
            registered: { ...registered, defaultRef: ref },
            cloneUrl,
            env,
            orgId: input.orgId,
          })
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(
      Effect.tapError((err) =>
        updateAgentChatRepositoryBaseStateEffect({
          orgId: input.orgId,
          repositoryId: registered.id,
          env,
          baseState: {
            status: "error",
            headSha: registered.baseState.headSha,
            refreshedAt: registered.baseState.refreshedAt,
            note: err.message.slice(0, 240),
          },
        }).pipe(Effect.ignore)
      )
    );

    yield* updateAgentChatRepositoryBaseStateEffect({
      orgId: input.orgId,
      repositoryId: registered.id,
      env,
      baseState: {
        status: "ready",
        headSha: baseResult.headSha,
        refreshedAt: new Date().toISOString(),
        note: baseResult.refreshNote,
      },
    });

    return { headSha: baseResult.headSha, baseDir };
  });

/**
 * Ensure the org base for `registered` exists/refreshed, then materialize into `workspace`.
 */
export const ensureAndMaterializeAgentChatRepositoryEffect = (input: {
  readonly orgId: string;
  readonly registered: AgentChatRegisteredRepository;
  readonly workspace: string;
  readonly ref?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  /** Optional file:// override for e2e only (never from clients). */
  readonly cloneUrlOverride?: string | null;
}): Effect.Effect<AgentChatMaterializationResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const registered = input.registered;
    const ref = (input.ref ?? registered.defaultRef).trim() || registered.defaultRef;
    const derived = deriveHttpsCloneUrl(registered.owner, registered.name, env);
    const override = input.cloneUrlOverride?.trim() ?? "";
    const leafCloneUrl =
      override &&
      /^file:\/\//i.test(override) &&
      isE2eFileCloneAllowed(env) &&
      !override.includes("..")
        ? override
        : derived;

    const base = yield* ensureAgentChatRepositoryBaseEffect({
      orgId: input.orgId,
      registered,
      ref,
      env,
      cloneUrlOverride: input.cloneUrlOverride,
    });

    const cowSupported = yield* Effect.promise(() => probeCowSupport(join(base.baseDir, "..")));
    const alreadyGit = yield* Effect.promise(() => workspaceHasGit(input.workspace));

    let strategy: AgentChatMaterializationStrategy = "copy";
    let refreshNote: string | null = null;
    if (alreadyGit) {
      // Idempotent: leaf already materialized — do not overwrite agent work.
      // Still refresh so a rewritten origin or insteadOf cannot fetch another host.
      const gitStat = yield* Effect.promise(() => lstat(join(input.workspace, ".git")));
      strategy = gitStat.isFile() ? "worktree" : cowSupported ? "cow" : "copy";
      const refreshed = yield* Effect.tryPromise({
        try: () =>
          refreshExistingCheckout({
            workspace: input.workspace,
            repo: {
              owner: registered.owner,
              name: registered.name,
              fullName: registered.fullName,
              ref,
              cloneUrl: leafCloneUrl,
              headSha: null,
              provisionedAt: null,
            },
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      refreshNote = refreshed.refreshNote ?? null;
    } else if (cowSupported) {
      const cowOk = yield* Effect.tryPromise({
        try: async () => {
          await materializeCow(base.baseDir, input.workspace);
          return true as const;
        },
        catch: () => false as const,
      }).pipe(Effect.orElseSucceed(() => false as const));
      if (cowOk) {
        strategy = "cow";
      } else {
        const worktreeOk = yield* Effect.tryPromise({
          try: async () => {
            await materializeWorktree(base.baseDir, input.workspace, base.headSha, env);
            return true as const;
          },
          catch: () => false as const,
        }).pipe(Effect.orElseSucceed(() => false as const));
        if (worktreeOk) {
          strategy = "worktree";
        } else {
          yield* Effect.tryPromise({
            try: () => materializeCopy(base.baseDir, input.workspace),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          strategy = "copy";
        }
      }
    } else {
      const worktreeOk = yield* Effect.tryPromise({
        try: async () => {
          await materializeWorktree(base.baseDir, input.workspace, base.headSha, env);
          return true as const;
        },
        catch: () => false as const,
      }).pipe(Effect.orElseSucceed(() => false as const));
      if (worktreeOk) {
        strategy = "worktree";
      } else {
        yield* Effect.tryPromise({
          try: () => materializeCopy(base.baseDir, input.workspace),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        strategy = "copy";
      }
    }

    const latestRegistered =
      (yield* getAgentChatRegisteredRepositoryEffect({
        orgId: input.orgId,
        repositoryId: registered.id,
        env,
      })) ?? registered;
    // Worktree leaves do not inherit untracked / gitignored files from the base.
    // Copy only org-stored relative paths. Never read a list from the checkout.
    const includeCopy = yield* copyAgentChatIncludePathsEffect({
      baseDir: base.baseDir,
      workspace: input.workspace,
      includePaths: latestRegistered.includePaths,
    });
    const includedPaths = includeCopy.copied;
    const skippedIncludePaths = includeCopy.skipped;

    const head = yield* Effect.tryPromise({
      try: () => runGit(["rev-parse", "HEAD"], input.workspace, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const repository: AgentChatRepositoryBinding = {
      owner: registered.owner,
      name: registered.name,
      fullName: registered.fullName,
      ref,
      cloneUrl: derived,
      headSha: head.stdout.trim() || base.headSha,
      provisionedAt: new Date().toISOString(),
      refreshNote,
      repositoryId: registered.id,
      materialization: strategy,
      baseHeadSha: base.headSha,
    };

    return {
      repository,
      strategy,
      baseHeadSha: base.headSha,
      cowSupported,
      includedPaths,
      skippedIncludePaths,
    };
  });

export type TeardownSessionWorktreeResult = {
  readonly deletedAnchorIds: readonly string[];
  readonly markedCheckpointIds: readonly string[];
  readonly removed: boolean;
};

/**
 * Explicit worktree teardown (ADR 0023 Consequences): enumerate and delete
 * per-worktree checkpoint anchors, mark journal checkpoints unrevertible, then
 * `git worktree remove`. Never rely on silent prune for this coupling.
 */
export const teardownSessionWorktreeEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly baseDir: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<TeardownSessionWorktreeResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const linked = yield* Effect.promise(() => isLinkedGitWorktree(input.workspace));
    if (!linked) {
      return { deletedAnchorIds: [], markedCheckpointIds: [], removed: false };
    }
    const deletedAnchorIds = yield* Effect.tryPromise({
      try: () => deleteAllClawqlWorktreeCheckpointRefs(input.workspace, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const markedCheckpointIds = yield* markAgentChatCheckpointsUnrevertibleEffect({
      orgId: input.orgId,
      env,
      sessionId: input.sessionId,
      reason: "worktree teardown deleted per-worktree checkpoint anchors",
      checkpointIds: deletedAnchorIds.length > 0 ? deletedAnchorIds : undefined,
    });
    yield* Effect.tryPromise({
      try: () => runGit(["worktree", "remove", "--force", input.workspace], input.baseDir, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return {
      deletedAnchorIds,
      markedCheckpointIds,
      removed: true,
    };
  });

/** Thread ids only. A title could show an admin text from someone's private thread. */
function namesOf(ids: readonly string[]): string {
  const shown = ids.slice(0, 5).join(", ");
  return ids.length > 5 ? `${shown}, and ${ids.length - 5} more` : shown;
}

export type EvictAgentChatRepositoryBaseResult = {
  readonly repositoryId: string;
  readonly baseDir: string;
  readonly deleted: boolean;
};

/**
 * Delete `Dashboard/repo-bases/<id>` only when no linked worktree still points
 * at it and no live session journal still binds the repositoryId.
 */
export const evictAgentChatRepositoryBaseEffect = (input: {
  readonly orgId: string;
  readonly repositoryId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<EvictAgentChatRepositoryBaseResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!/^repo_[0-9a-f]+$/i.test(input.repositoryId)) {
      return yield* Effect.fail(new Error("Invalid repository id"));
    }
    const baseDir = yield* resolveAgentChatRepoBaseDirEffect({
      orgId: input.orgId,
      repositoryId: input.repositoryId,
      env,
    });
    const worktrees = yield* Effect.promise(() => listGitWorktreePaths(baseDir, env));
    if (worktrees.length > 0) {
      return yield* Effect.fail(
        new Error(
          `Refuse to evict base while ${worktrees.length} worktree(s) still point at it: ${namesOf(worktrees.map((path) => basename(path)))}. Tear down session leaves first.`
        )
      );
    }
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    const liveBound = sessions.filter(
      (session) => !session.deletedAt && session.repository?.repositoryId === input.repositoryId
    );
    if (liveBound.length > 0) {
      return yield* Effect.fail(
        new Error(
          `Refuse to evict base while ${liveBound.length} session(s) still bind this repository: ${namesOf(liveBound.map((session) => session.id))}. Remove or rebind those threads first.`
        )
      );
    }
    yield* Effect.tryPromise({
      try: () => rm(baseDir, { recursive: true, force: true }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.repository.evict_base",
        outcome: `Evicted base ${input.repositoryId} at ${baseDir}`,
        tone: "warn",
      },
      input.env
    ).pipe(Effect.ignore);
    return {
      repositoryId: input.repositoryId,
      baseDir,
      deleted: true,
    };
  });
