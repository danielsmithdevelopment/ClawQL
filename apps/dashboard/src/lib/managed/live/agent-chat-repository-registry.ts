/**
 * ADR 0023 — org-level Agent Chat repository registry.
 *
 * Durable under `Dashboard/repositories.json`. Clients never supply clone URLs;
 * host + owner/name stay server-derived from the allowlist.
 */
import { randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import {
  allowedAgentChatGitHosts,
  deriveHttpsCloneUrl,
  normalizeRepositoryInput,
  parseRepositoryFullName,
} from "@/lib/managed/live/agent-chat-provision";
import {
  normalizeIncludePaths,
  parseIncludePathsInput,
} from "@/lib/managed/live/agent-chat-worktree-include";
import {
  normalizeProjectMcpServers,
  normalizeSkillPathList,
  parseProjectMcpServersInput,
  parseSkillPathListInput,
  type AgentChatProjectMcpServer,
} from "@/lib/managed/live/agent-chat-project-mcp-config";

import {
  appendAgentChatActivity,
  mutateAgentChatJournalEffect,
} from "@/lib/managed/live/agent-session-journal";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { appendManagedAuditRuntimeEffect, clockTime } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_REPO_REGISTRY_VERSION = 1 as const;

export const REPOSITORY_ID_RE = /^repo_[a-f0-9]{12}$/;

export type AgentChatRepoBaseState = {
  readonly status: "missing" | "ready" | "refreshing" | "error";
  readonly headSha: string | null;
  readonly refreshedAt: string | null;
  readonly note: string | null;
};

export type AgentChatRegisteredRepository = {
  readonly id: string;
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly host: string;
  readonly defaultRef: string;
  readonly addedBy: string;
  readonly addedAt: string;
  readonly baseState: AgentChatRepoBaseState;
  /** Org-stored install command. Never read from the checkout. */
  readonly setupCommand: string | null;
  /** Org-stored check command. A pass is this command's exit status. */
  readonly checkCommand: string | null;
  /**
   * Relative paths copied from the org base into a new session leaf.
   * Never read from a file inside the checkout. Copy only; never executed.
   */
  readonly includePaths: readonly string[];
  /** Org-stored start command for a managed dev server. Never read from the checkout. */
  readonly startCommand: string | null;
  /** Admin-recorded MCP servers for this repository. Never read from the checkout. */
  readonly mcpServers: readonly AgentChatProjectMcpServer[];
  /** Admin-recorded skill paths. Never read from the checkout. */
  readonly skillPaths: readonly string[];
  /** Admin-recorded absolute skill allowlist prefixes. */
  readonly skillAllowlist: readonly string[];
};

type RegistryFile = {
  version: typeof AGENT_CHAT_REPO_REGISTRY_VERSION;
  repositories: AgentChatRegisteredRepository[];
};

const emptyBaseState = (): AgentChatRepoBaseState => ({
  status: "missing",
  headSha: null,
  refreshedAt: null,
  note: null,
});

const emptyRegistry = (): RegistryFile => ({
  version: AGENT_CHAT_REPO_REGISTRY_VERSION,
  repositories: [],
});

function newRepositoryId(): string {
  return `repo_${randomBytes(6).toString("hex")}`;
}

function normalizeBaseState(raw: unknown): AgentChatRepoBaseState {
  if (!raw || typeof raw !== "object") return emptyBaseState();
  const row = raw as Record<string, unknown>;
  const status =
    row.status === "missing" ||
    row.status === "ready" ||
    row.status === "refreshing" ||
    row.status === "error"
      ? row.status
      : "missing";
  return {
    status,
    headSha: typeof row.headSha === "string" && row.headSha.trim() ? row.headSha.trim() : null,
    refreshedAt:
      typeof row.refreshedAt === "string" && row.refreshedAt.trim() ? row.refreshedAt.trim() : null,
    note: typeof row.note === "string" && row.note.trim() ? row.note.trim() : null,
  };
}

function normalizeRegistered(
  raw: unknown,
  env: NodeJS.ProcessEnv
): AgentChatRegisteredRepository | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!REPOSITORY_ID_RE.test(id)) return null;
  const fullName =
    typeof row.fullName === "string"
      ? row.fullName
      : typeof row.owner === "string" && typeof row.name === "string"
        ? `${row.owner}/${row.name}`
        : "";
  const parsed = parseRepositoryFullName(fullName);
  if (!parsed) return null;
  const defaultRefRaw =
    typeof row.defaultRef === "string" && row.defaultRef.trim() ? row.defaultRef.trim() : "main";
  const binding = normalizeRepositoryInput(
    { fullName: `${parsed.owner}/${parsed.name}`, ref: defaultRefRaw },
    { env }
  );
  if (!binding) return null;
  const hostRaw = typeof row.host === "string" ? row.host.trim().toLowerCase() : "";
  const host = allowedAgentChatGitHosts(env).includes(hostRaw)
    ? hostRaw
    : (allowedAgentChatGitHosts(env)[0] ?? "github.com");
  const addedBy = typeof row.addedBy === "string" && row.addedBy.trim() ? row.addedBy.trim() : "";
  const addedAt =
    typeof row.addedAt === "string" && row.addedAt.trim()
      ? row.addedAt.trim()
      : new Date().toISOString();
  return {
    id,
    fullName: binding.fullName,
    owner: binding.owner,
    name: binding.name,
    host,
    defaultRef: binding.ref,
    addedBy,
    addedAt,
    baseState: normalizeBaseState(row.baseState),
    setupCommand: normalizeStoredCommand(row.setupCommand),
    checkCommand: normalizeStoredCommand(row.checkCommand),
    includePaths: normalizeIncludePaths(row.includePaths),
    startCommand: normalizeStoredCommand(row.startCommand),
    mcpServers: normalizeProjectMcpServers(row.mcpServers),
    skillPaths: normalizeSkillPathList(row.skillPaths),
    skillAllowlist: normalizeSkillPathList(row.skillAllowlist),
  };
}

function normalizeStoredCommand(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const command = raw.trim();
  if (!command || command.length > 2000) return null;
  return command;
}

export const resolveAgentChatRepositoryRegistryPathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "repositories.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

export const resolveAgentChatRepoBaseDirEffect = (input: {
  readonly orgId?: string | null;
  readonly repositoryId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> => {
  if (!REPOSITORY_ID_RE.test(input.repositoryId)) {
    return Effect.fail(new Error("Invalid repository id"));
  }
  return resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "repo-bases", input.repositoryId],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
};

function parseRegistry(
  parsed: Record<string, unknown> | null,
  path: string,
  env: NodeJS.ProcessEnv
): RegistryFile {
  if (!parsed) return emptyRegistry();
  if (parsed.version !== AGENT_CHAT_REPO_REGISTRY_VERSION || !Array.isArray(parsed.repositories)) {
    throw new Error(`corrupt repository registry: ${path}`);
  }
  return {
    version: AGENT_CHAT_REPO_REGISTRY_VERSION,
    repositories: parsed.repositories
      .map((row) => normalizeRegistered(row, env))
      .filter((row): row is AgentChatRegisteredRepository => row !== null),
  };
}

async function readRegistry(path: string, env: NodeJS.ProcessEnv): Promise<RegistryFile> {
  return parseRegistry(await readJsonObjectFile(path, env), path, env);
}

async function mutateRegistry<T>(
  path: string,
  env: NodeJS.ProcessEnv,
  change: (file: RegistryFile) => { readonly file: RegistryFile; readonly result: T }
): Promise<T> {
  let result!: T;
  await updateJsonObject(
    path,
    (current) => {
      const out = change(parseRegistry(current, path, env));
      result = out.result;
      return out.file as unknown as Record<string, unknown>;
    },
    env
  );
  return result;
}

export const listAgentChatRegisteredRepositoriesEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly AgentChatRegisteredRepository[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveAgentChatRepositoryRegistryPathEffect(input);
    const file = yield* Effect.tryPromise({
      try: () => readRegistry(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return file.repositories;
  });

export const getAgentChatRegisteredRepositoryEffect = (input: {
  readonly orgId?: string | null;
  readonly repositoryId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository | null, Error> =>
  Effect.gen(function* () {
    const listed = yield* listAgentChatRegisteredRepositoriesEffect(input);
    return listed.find((row) => row.id === input.repositoryId) ?? null;
  });

export const findAgentChatRegisteredRepositoryByFullNameEffect = (input: {
  readonly orgId?: string | null;
  readonly fullName: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository | null, Error> =>
  Effect.gen(function* () {
    const parsed = parseRepositoryFullName(input.fullName);
    if (!parsed) return null;
    const want = `${parsed.owner}/${parsed.name}`.toLowerCase();
    const listed = yield* listAgentChatRegisteredRepositoriesEffect(input);
    return listed.find((row) => row.fullName.toLowerCase() === want) ?? null;
  });

export const addAgentChatRegisteredRepositoryEffect = (input: {
  readonly orgId: string;
  readonly fullName: string;
  readonly defaultRef?: string | null;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const binding = normalizeRepositoryInput(
      { fullName: input.fullName, ref: input.defaultRef ?? "main" },
      { env }
    );
    if (!binding) {
      return yield* Effect.fail(new Error("Invalid repository owner/name or ref"));
    }
    const path = yield* resolveAgentChatRepositoryRegistryPathEffect({
      orgId: input.orgId,
      env,
    });
    const host = allowedAgentChatGitHosts(env)[0] ?? "github.com";
    // Touch derive so host allowlist stays the single source of truth for clone URL shape.
    void deriveHttpsCloneUrl(binding.owner, binding.name, env);
    const outcome = yield* Effect.tryPromise({
      try: () =>
        mutateRegistry(path, env, (file) => {
          const existing = file.repositories.find(
            (row) => row.fullName.toLowerCase() === binding.fullName.toLowerCase()
          );
          if (existing) {
            if (existing.defaultRef !== binding.ref) {
              const next: AgentChatRegisteredRepository = {
                ...existing,
                defaultRef: binding.ref,
              };
              const repositories = file.repositories.map((row) =>
                row.id === existing.id ? next : row
              );
              return {
                file: { ...file, repositories },
                result: { repo: next, created: false },
              };
            }
            return { file, result: { repo: existing, created: false } };
          }
          const created: AgentChatRegisteredRepository = {
            id: newRepositoryId(),
            fullName: binding.fullName,
            owner: binding.owner,
            name: binding.name,
            host,
            defaultRef: binding.ref,
            addedBy: input.actor.trim() || "unknown",
            addedAt: new Date().toISOString(),
            baseState: emptyBaseState(),
            setupCommand: null,
            checkCommand: null,
            includePaths: [],
            startCommand: null,
            mcpServers: [],
            skillPaths: [],
            skillAllowlist: [],
          };
          return {
            file: { ...file, repositories: [...file.repositories, created] },
            result: { repo: created, created: true },
          };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (outcome.created) {
      yield* appendManagedAuditRuntimeEffect(
        {
          orgId: input.orgId,
          actor: input.actor,
          action: "agent_chat.repository.add",
          outcome: `Registered ${outcome.repo.fullName}`,
          tone: "ok",
        },
        input.env
      ).pipe(Effect.ignore);
    }
    return outcome.repo;
  });

export type RemoveAgentChatRegisteredRepositoryResult = {
  readonly repository: AgentChatRegisteredRepository;
  /** Sessions still bound to this repositoryId (live leaves left alone). */
  readonly markedSessionIds: readonly string[];
  /** Base checkout path still on disk after removal (never deleted here). */
  readonly baseStillPresent: boolean;
};

/**
 * Drop the registry row so new chats cannot pick the repository. Does **not**
 * delete `Dashboard/repo-bases/<id>` or live session worktrees (ADR 0023) —
 * a base deleted under active worktrees leaves `.git` files pointing nowhere.
 * Existing threads are marked with an activity row + refreshNote.
 */
export const removeAgentChatRegisteredRepositoryEffect = (input: {
  readonly orgId: string;
  readonly repositoryId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<RemoveAgentChatRegisteredRepositoryResult, Error> =>
  Effect.gen(function* () {
    if (!REPOSITORY_ID_RE.test(input.repositoryId)) {
      return yield* Effect.fail(new Error("Invalid repository id"));
    }
    const env = input.env ?? process.env;
    const path = yield* resolveAgentChatRepositoryRegistryPathEffect({
      orgId: input.orgId,
      env,
    });
    const existing = yield* Effect.tryPromise({
      try: () =>
        mutateRegistry(path, env, (file) => {
          const found = file.repositories.find((row) => row.id === input.repositoryId);
          if (!found) {
            throw new Error("Repository not found in registry");
          }
          return {
            file: {
              ...file,
              repositories: file.repositories.filter((row) => row.id !== input.repositoryId),
            },
            result: found,
          };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const markedSessionIds = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const marked: string[] = [];
        const next = sessions.map((session) => {
          if (session.repository?.repositoryId !== input.repositoryId) return session;
          marked.push(session.id);
          const withNote = {
            ...session,
            repository: {
              ...session.repository,
              refreshNote: "removed from org registry",
            },
          };
          return appendAgentChatActivity(
            withNote,
            "status",
            "Repository removed",
            `${existing.fullName} was removed from the org registry. This thread keeps its checkout; new chats cannot pick it.`
          );
        });
        return { sessions: next, result: marked };
      },
    });

    const baseDir = yield* resolveAgentChatRepoBaseDirEffect({
      orgId: input.orgId,
      repositoryId: input.repositoryId,
      env,
    });
    // Honesty: removal never deletes the base. Eviction is a separate action
    // that must refuse while any live session (or worktree) still references it.
    const baseStillPresent = yield* Effect.promise(async () => {
      try {
        await access(baseDir);
        return true;
      } catch {
        return false;
      }
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.repository.remove",
        outcome: `Removed ${existing.fullName} from registry (base not deleted; marked ${markedSessionIds.length} session(s))`,
        tone: "ok",
      },
      input.env
    ).pipe(Effect.ignore);
    return {
      repository: existing,
      markedSessionIds,
      baseStillPresent,
    };
  });

export const updateAgentChatRepositoryCommandsEffect = (input: {
  readonly orgId: string;
  readonly repositoryId: string;
  readonly setupCommand?: string | null;
  readonly checkCommand?: string | null;
  readonly startCommand?: string | null;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository, Error> =>
  Effect.gen(function* () {
    if (!REPOSITORY_ID_RE.test(input.repositoryId)) {
      return yield* Effect.fail(new Error("Invalid repository id"));
    }
    const env = input.env ?? process.env;
    const path = yield* resolveAgentChatRepositoryRegistryPathEffect({
      orgId: input.orgId,
      env,
    });
    const next = yield* Effect.tryPromise({
      try: () =>
        mutateRegistry(path, env, (file) => {
          const existing = file.repositories.find((row) => row.id === input.repositoryId);
          if (!existing) {
            throw new Error("Repository not found in registry");
          }
          const updated: AgentChatRegisteredRepository = {
            ...existing,
            setupCommand:
              input.setupCommand === undefined
                ? existing.setupCommand
                : normalizeStoredCommand(input.setupCommand),
            checkCommand:
              input.checkCommand === undefined
                ? existing.checkCommand
                : normalizeStoredCommand(input.checkCommand),
            startCommand:
              input.startCommand === undefined
                ? existing.startCommand
                : normalizeStoredCommand(input.startCommand),
          };
          return {
            file: {
              ...file,
              repositories: file.repositories.map((row) =>
                row.id === input.repositoryId ? updated : row
              ),
            },
            result: updated,
          };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.repository.commands",
        outcome: `Stored commands for ${next.fullName}`,
        tone: "ok",
      },
      input.env
    ).pipe(Effect.ignore);
    return next;
  });

export const updateAgentChatRepositoryIncludePathsEffect = (input: {
  readonly orgId: string;
  readonly repositoryId: string;
  readonly includePaths: unknown;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository, Error> =>
  Effect.gen(function* () {
    if (!REPOSITORY_ID_RE.test(input.repositoryId)) {
      return yield* Effect.fail(new Error("Invalid repository id"));
    }
    const includePaths = yield* Effect.try({
      try: () => parseIncludePathsInput(input.includePaths),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const env = input.env ?? process.env;
    const path = yield* resolveAgentChatRepositoryRegistryPathEffect({
      orgId: input.orgId,
      env,
    });
    const next = yield* Effect.tryPromise({
      try: () =>
        mutateRegistry(path, env, (file) => {
          const existing = file.repositories.find((row) => row.id === input.repositoryId);
          if (!existing) {
            throw new Error("Repository not found in registry");
          }
          const updated: AgentChatRegisteredRepository = {
            ...existing,
            includePaths,
          };
          return {
            file: {
              ...file,
              repositories: file.repositories.map((row) =>
                row.id === input.repositoryId ? updated : row
              ),
            },
            result: updated,
          };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.repository.include_paths",
        outcome: `Stored ${includePaths.length} include path(s) for ${next.fullName}`,
        tone: "ok",
      },
      input.env
    ).pipe(Effect.ignore);
    return next;
  });

export const updateAgentChatRepositoryBaseStateEffect = (input: {
  readonly orgId: string;
  readonly repositoryId: string;
  readonly baseState: AgentChatRepoBaseState;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository, Error> =>
  Effect.gen(function* () {
    if (!REPOSITORY_ID_RE.test(input.repositoryId)) {
      return yield* Effect.fail(new Error("Invalid repository id"));
    }
    const env = input.env ?? process.env;
    const path = yield* resolveAgentChatRepositoryRegistryPathEffect({
      orgId: input.orgId,
      env,
    });
    return yield* Effect.tryPromise({
      try: () =>
        mutateRegistry(path, env, (file) => {
          const existing = file.repositories.find((row) => row.id === input.repositoryId);
          if (!existing) {
            throw new Error("Repository not found in registry");
          }
          const updated: AgentChatRegisteredRepository = {
            ...existing,
            baseState: input.baseState,
          };
          return {
            file: {
              ...file,
              repositories: file.repositories.map((row) =>
                row.id === input.repositoryId ? updated : row
              ),
            },
            result: updated,
          };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const updateAgentChatRepositoryProjectMcpEffect = (input: {
  readonly orgId: string;
  readonly repositoryId: string;
  readonly mcpServers?: unknown;
  readonly skillPaths?: unknown;
  readonly skillAllowlist?: unknown;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatRegisteredRepository, Error> =>
  Effect.gen(function* () {
    if (!REPOSITORY_ID_RE.test(input.repositoryId)) {
      return yield* Effect.fail(new Error("Invalid repository id"));
    }
    const env = input.env ?? process.env;
    const path = yield* resolveAgentChatRepositoryRegistryPathEffect({
      orgId: input.orgId,
      env,
    });
    const parsedInput = yield* Effect.try({
      try: () => {
        const mcpServers =
          input.mcpServers !== undefined
            ? parseProjectMcpServersInput(input.mcpServers)
            : undefined;
        const skillPaths =
          input.skillPaths !== undefined
            ? parseSkillPathListInput(input.skillPaths, "skill paths")
            : undefined;
        const skillAllowlist =
          input.skillAllowlist !== undefined
            ? parseSkillPathListInput(input.skillAllowlist, "skill allowlist paths")
            : undefined;
        if (skillAllowlist) {
          for (const prefix of skillAllowlist) {
            if (!prefix.startsWith("/")) {
              throw new Error("Skill allowlist paths must be absolute.");
            }
          }
        }
        return { mcpServers, skillPaths, skillAllowlist };
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const existing = yield* Effect.tryPromise({
      try: async () => {
        const file = await readRegistry(path, env);
        return file.repositories.find((row) => row.id === input.repositoryId) ?? null;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!existing) {
      return yield* Effect.fail(new Error("Repository not found in registry"));
    }
    yield* appendManagedAuditChainEntryEffect({
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actor,
        action: "agent_chat.repository.mcp",
        outcome: `Stored MCP servers and skill paths for ${existing.fullName}`,
        tone: "ok",
      },
      env,
    });
    return yield* Effect.tryPromise({
      try: () =>
        mutateRegistry(path, env, (file) => {
          const current = file.repositories.find((row) => row.id === input.repositoryId);
          if (!current) {
            throw new Error("Repository not found in registry");
          }
          const updated: AgentChatRegisteredRepository = {
            ...current,
            mcpServers: parsedInput.mcpServers ?? current.mcpServers,
            skillPaths: parsedInput.skillPaths ?? current.skillPaths,
            skillAllowlist: parsedInput.skillAllowlist ?? current.skillAllowlist,
          };
          return {
            file: {
              ...file,
              repositories: file.repositories.map((row) =>
                row.id === input.repositoryId ? updated : row
              ),
            },
            result: updated,
          };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });
