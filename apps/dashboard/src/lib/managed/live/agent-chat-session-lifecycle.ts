/**
 * Agent Chat session lifecycle — rename, archive, soft-delete (launch gap S1).
 * Soft markers only; journal rows and WORM stay on disk.
 * Soft-delete of a worktree leaf explicitly tears down checkpoint anchors (ADR 0023).
 */
import { randomBytes } from "node:crypto";

import { Effect } from "effect";

import {
  appendManagedAuditChainEntryEffect,
  type AuditActionName,
} from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  resolveDashboardManagedHomeEffect,
  resolveManagedStorePathEffect,
} from "@/lib/managed/org-home";
import { resolveAgentChatRepoBaseDirEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import { teardownSessionWorktreeEffect } from "@/lib/managed/live/agent-chat-repo-materialize";
import { postRemoteRunnerControlEffect } from "@/lib/managed/live/agent-chat-runner-host";
import { enqueueHostedRunnerControlEffect } from "@/lib/managed/live/agent-chat-turn/hosted-runner-turn";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import type { AgentChatRepositoryBinding } from "@/lib/managed/live/agent-chat-provision";
import { deleteAgentChatCheckpointsForSessionEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { deleteCloudTurnSignalEffect } from "@/lib/managed/live/agent-chat-cloud-turn-signals";
import { deleteAgentChatPartialEffect } from "@/lib/managed/live/runner-channel-partials";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  hardDeleteAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  listOrgsWithAgentSessionsEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

const TITLE_MAX = 120;

/** Soft-deleted threads are hard-deleted 30 days after `deletedAt` (T35 Decision 8). */
export const AGENT_CHAT_DELETED_SESSION_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** A parent fans out to workers. A child cannot start another child. */
export const AGENT_CHAT_CHILD_DEPTH_LIMIT = 1;
/** Bound on live children one parent may start. */
export const AGENT_CHAT_MAX_CHILDREN_PER_PARENT = 8;

export const AGENT_CHAT_CHILD_CANNOT_START_CHILD = "A child thread cannot start another child.";
export const AGENT_CHAT_CHILD_COUNT_LIMIT = "A parent thread can start at most 8 child threads.";

function liveChildCount(sessions: readonly AgentChatSession[], parentId: string): number {
  return sessions.filter((session) => session.parentSessionId === parentId && !session.deletedAt)
    .length;
}

function refuseDelegationTree(input: {
  readonly parent: AgentChatSession;
  readonly sessions: readonly AgentChatSession[];
}): string | null {
  if (input.parent.parentSessionId?.trim()) {
    return AGENT_CHAT_CHILD_CANNOT_START_CHILD;
  }
  if (liveChildCount(input.sessions, input.parent.id) >= AGENT_CHAT_MAX_CHILDREN_PER_PARENT) {
    return AGENT_CHAT_CHILD_COUNT_LIMIT;
  }
  return null;
}

export class AgentChatSessionForbiddenError extends Error {
  readonly _tag = "AgentChatSessionForbiddenError" as const;
  constructor(message = "You can only change your own Agent Chat threads") {
    super(message);
    this.name = "AgentChatSessionForbiddenError";
  }
}

export function isAgentChatSessionForbiddenError(error: unknown): boolean {
  if (error instanceof AgentChatSessionForbiddenError) return true;
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String((error as { name?: unknown }).name ?? "") : "";
  const tag = "_tag" in error ? String((error as { _tag?: unknown })._tag ?? "") : "";
  return name === "AgentChatSessionForbiddenError" || tag === "AgentChatSessionForbiddenError";
}

export function normalizeAgentChatSessionTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const title = raw.trim().replace(/\s+/g, " ").slice(0, TITLE_MAX);
  return title.length > 0 ? title : null;
}

/**
 * Shared thread access rule:
 * - Private-note threads open for their owner only (T43).
 * - Non-private threads open for their owner or an org admin.
 * - Legacy threads without `createdByUserId` require org admin (and never open if private).
 */
export function canAccessAgentChatSession(input: {
  readonly session: AgentChatSession;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
  readonly usesPrivateNotes?: boolean;
}): boolean {
  const owner = input.session.createdByUserId?.trim() || "";
  const actor = input.actorUserId?.trim() || "";
  const isOwner = Boolean(owner && actor && owner === actor);
  const isPrivate = input.usesPrivateNotes === true || input.session.usedPrivateNote === true;
  if (isPrivate) {
    return isOwner;
  }
  if (input.isAdmin) return true;
  return isOwner;
}

export const PRIVATE_THREAD_REDACTED_TITLE = "Private thread";

/**
 * Load all session ids marked in `Dashboard/agent-chat-private-threads.json` in a
 * single read. Returns `null` when the company folder or store cannot be read so
 * callers fail closed and treat every thread as private.
 */
export const loadPrivateAgentChatThreadIdsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ReadonlySet<string> | null, never> =>
  Effect.gen(function* () {
    const vault = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!vault) return null;
    const { listPrivateAgentChatThreadIdsEffect } = yield* Effect.promise(
      () => import("clawql-memory/visibility/private-thread")
    );
    return yield* listPrivateAgentChatThreadIdsEffect({ vault, env: input.env }).pipe(
      Effect.catch(() => Effect.succeed(null))
    );
  });

/**
 * True when a thread used private notes on its journal row or in the private-thread
 * store. A `null` set means the store could not be read and fails closed to `true`.
 */
export function sessionUsesPrivateNotes(
  session: AgentChatSession,
  privateThreadIds: ReadonlySet<string> | null
): boolean {
  if (session.usedPrivateNote === true) return true;
  if (privateThreadIds === null) return true;
  return privateThreadIds.has(session.id);
}

/**
 * True when the thread used a private note either on the journal row or in
 * `Dashboard/agent-chat-private-threads.json`. Fails closed (`true`) if the
 * company folder cannot be found or the store cannot be read.
 */
export const agentChatSessionUsesPrivateNotesEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, never> =>
  Effect.gen(function* () {
    if (input.session.usedPrivateNote === true) return true;
    const vault = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!vault) return true;
    const { agentChatThreadUsedPrivateNoteEffect } = yield* Effect.promise(
      () => import("clawql-memory/visibility/private-thread")
    );
    return yield* agentChatThreadUsedPrivateNoteEffect({
      vault,
      sessionId: input.session.id,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(true)));
  });

/**
 * One shared access check for every Agent Chat thread route and action.
 */
export const assertCanAccessAgentChatSessionEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId: string;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, AgentChatSessionForbiddenError> =>
  Effect.gen(function* () {
    const usesPrivateNotes = yield* agentChatSessionUsesPrivateNotesEffect({
      session: input.session,
      orgId: input.orgId,
      env: input.env,
    });
    if (
      !canAccessAgentChatSession({
        session: input.session,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
        usesPrivateNotes,
      })
    ) {
      return yield* Effect.fail(
        new AgentChatSessionForbiddenError(
          usesPrivateNotes
            ? "This thread used a private note and is only available to its owner."
            : "You can only access your own Agent Chat threads."
        )
      );
    }
  });

export const loadAuthorizedAgentChatSessionEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession | null, AgentChatSessionForbiddenError | Error> =>
  Effect.gen(function* () {
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!session || session.deletedAt) return null;
    yield* assertCanAccessAgentChatSessionEffect({
      session,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
      env: input.env,
    });
    return session;
  });

/**
 * T43: admins may see that a private-note thread exists in lists, never its content.
 * Built from an explicit allowlist (no spread) so any future field cannot leak.
 */
export function redactPrivateSessionForAdminList(session: AgentChatSession): AgentChatSession {
  return {
    id: session.id,
    title: PRIVATE_THREAD_REDACTED_TITLE,
    status: session.status,
    permissionPolicy: "approval-required",
    codingAgent: null,
    providerId: null,
    providerLabel: null,
    modelId: null,
    reason: null,
    createdByUserId: session.createdByUserId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messages: [],
    pendingPermission: null,
    workspaceLabel: null,
    activity: [],
    changes: [],
    queued: [],
    checkpointRef: null,
    lastPermissionDecision: null,
    runnerKind: null,
    hostLabel: null,
    pullRequest: null,
    lastCommandResult: null,
    previewUrl: null,
    lastBrowserCapture: null,
    browserCaptures: [],
    handoffFromSessionId: null,
    parentSessionId: null,
    repository: null,
    archivedAt: session.archivedAt,
    deletedAt: session.deletedAt,
    usedPrivateNote: true,
  };
}

export const filterAgentChatSessionsForActorEffect = (input: {
  readonly sessions: readonly AgentChatSession[];
  readonly orgId: string;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession[], never> =>
  Effect.gen(function* () {
    if (input.sessions.length === 0) return [];
    const privateThreadIds = yield* loadPrivateAgentChatThreadIdsEffect({
      orgId: input.orgId,
      env: input.env,
    });
    const out: AgentChatSession[] = [];
    for (const session of input.sessions) {
      const usesPrivateNotes = sessionUsesPrivateNotes(session, privateThreadIds);
      if (
        canAccessAgentChatSession({
          session,
          actorUserId: input.actorUserId,
          isAdmin: input.isAdmin,
          usesPrivateNotes,
        })
      ) {
        out.push(session);
      } else if (input.isAdmin && usesPrivateNotes) {
        out.push(redactPrivateSessionForAdminList(session));
      }
    }
    return out;
  });

/**
 * Owner or org admin may mutate (private threads: owner only). Legacy rows without
 * `createdByUserId` require admin so any org member cannot rename/archive/delete/fork
 * another person's thread.
 */
export function assertCanMutateAgentChatSession(input: {
  readonly session: AgentChatSession;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
}): void {
  if (
    canAccessAgentChatSession({
      session: input.session,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
    })
  ) {
    return;
  }
  throw new AgentChatSessionForbiddenError();
}

function newAuditId(): string {
  return `aud_${randomBytes(8).toString("hex")}`;
}

const sealLifecycleAuditEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly tone?: "ok" | "warn" | "danger" | "neutral";
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string | null, never> =>
  appendManagedAuditChainEntryEffect({
    entry: {
      id: newAuditId(),
      orgId: input.orgId,
      time: clockTime(),
      actor: input.actor,
      action: input.action,
      outcome: input.outcome,
      tone: input.tone ?? "ok",
    },
    env: input.env,
  }).pipe(
    Effect.map((row) => row.id),
    Effect.catch(() => Effect.succeed(null))
  );

export const renameAgentChatSessionEffect = (input: {
  readonly sessionId: string;
  readonly title: string;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const title = normalizeAgentChatSessionTitle(input.title);
    if (!title) {
      return yield* Effect.fail(new Error("title is required"));
    }
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!existing || existing.deletedAt) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    yield* assertCanAccessAgentChatSessionEffect({
      session: existing,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
      env: input.env,
    });
    const wormEntryId = yield* sealLifecycleAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.rename_session",
      outcome: `session=${input.sessionId}; title=${title}`,
      env: input.env,
    });
    const saved = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current || current.deletedAt) {
          throw new Error("Session not found");
        }
        const previous = current.title;
        let next: AgentChatSession = {
          ...current,
          title,
          updatedAt: new Date().toISOString(),
        };
        next = appendAgentChatActivity(
          next,
          "status",
          "Renamed thread",
          `From "${previous}" to "${title}"`,
          {
            wormEntryId,
          }
        );
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });
    return saved;
  });

export const setAgentChatSessionMemoryEnabledEffect = (input: {
  readonly sessionId: string;
  readonly memoryEnabled: boolean;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!existing || existing.deletedAt) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    yield* assertCanAccessAgentChatSessionEffect({
      session: existing,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
      env: input.env,
    });
    const enabled = input.memoryEnabled === true;
    const wormEntryId = yield* sealLifecycleAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.set_memory_enabled",
      outcome: `session=${input.sessionId}; memoryEnabled=${enabled}`,
      env: input.env,
    });
    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current || current.deletedAt) {
          throw new Error("Session not found");
        }
        let next: AgentChatSession = {
          ...current,
          memoryEnabled: enabled,
          updatedAt: new Date().toISOString(),
        };
        next = appendAgentChatActivity(
          next,
          "status",
          enabled ? "Memory turned on" : "Memory turned off",
          enabled
            ? "Relevant notes from Ontologiql memory will be included in new messages on this thread."
            : "Ontologiql memory will not be searched for new messages on this thread.",
          { wormEntryId }
        );
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });
  });

export const archiveAgentChatSessionEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!existing || existing.deletedAt) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    yield* assertCanAccessAgentChatSessionEffect({
      session: existing,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
      env: input.env,
    });
    if (existing.runnerId && isHostedExecutionBlocked(input.env ?? process.env)) {
      const { closeHostedAgentChatTerminalBestEffortEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/agent-chat-runner-terminal")
      );
      yield* closeHostedAgentChatTerminalBestEffortEffect({
        orgId: input.orgId,
        session: existing,
        reason: "Thread archived.",
        enqueueCloseCommand: true,
        env: input.env,
      });
      const { closeHostedAgentChatPreviewBestEffortEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/agent-chat-runner-preview")
      );
      yield* closeHostedAgentChatPreviewBestEffortEffect({
        orgId: input.orgId,
        session: existing,
        reason: "Thread archived.",
        enqueueCloseCommand: true,
        env: input.env,
      });
    }
    yield* Effect.promise(async () => {
      const { stopAgentChatDevServers } = await import("@/lib/managed/live/agent-chat-dev-server");
      await stopAgentChatDevServers({
        orgId: input.orgId,
        sessionId: input.sessionId,
        env: input.env,
      });
    });
    const wormEntryId = yield* sealLifecycleAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.archive_session",
      outcome: `session=${input.sessionId}`,
      env: input.env,
    });
    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current || current.deletedAt) {
          throw new Error("Session not found");
        }
        if (current.archivedAt) {
          return { sessions, result: current };
        }
        const at = new Date().toISOString();
        let next: AgentChatSession = {
          ...current,
          archivedAt: at,
          updatedAt: at,
        };
        next = appendAgentChatActivity(
          next,
          "status",
          "Archived thread",
          "Hidden from the default thread list",
          {
            wormEntryId,
          }
        );
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });
  });

let failNextDeleteSessionSaveForTests = 0;

/** Test helper: force the next `count` thread-delete journal saves to fail after writing cleanup markers. */
export function failNextDeleteSessionJournalSaveForTests(count = 1): void {
  failNextDeleteSessionSaveForTests = Math.max(0, Math.floor(count));
}

export const deleteAgentChatSessionEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!existing || existing.deletedAt) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    yield* assertCanAccessAgentChatSessionEffect({
      session: existing,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
      env: input.env,
    });
    const hostedBlocked = isHostedExecutionBlocked(input.env ?? process.env);
    // Step A: persist durable deletion/cleanup marker FIRST before any chunk delete or close.
    if (hostedBlocked) {
      const { markHostedTerminalCleanupPendingEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/agent-chat-terminal-store")
      );
      yield* markHostedTerminalCleanupPendingEffect({
        orgId: input.orgId,
        sessionId: existing.id,
        runnerId: existing.runnerId ?? null,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
    const wormEntryId = yield* sealLifecycleAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.delete_session",
      outcome: `session=${input.sessionId}`,
      tone: "warn",
      env: input.env,
    });
    const deleted = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        if (failNextDeleteSessionSaveForTests > 0) {
          failNextDeleteSessionSaveForTests -= 1;
          throw new Error("Simulated thread delete journal save failure");
        }
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current || current.deletedAt) {
          throw new Error("Session not found");
        }
        const at = new Date().toISOString();
        let next: AgentChatSession = {
          ...current,
          deletedAt: at,
          archivedAt: current.archivedAt ?? at,
          updatedAt: at,
        };
        next = appendAgentChatActivity(
          next,
          "status",
          "Deleted thread",
          "Soft-deleted; hidden from lists",
          {
            wormEntryId,
          }
        );
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });
    // Step B: now that both the cleanup tombstone and session.deletedAt are durable,
    // delete terminal chunks/state (clearing the marker only on success), delete
    // streaming partials & cloud-turn signals immediately (T35 Decision 8), and
    // close runner/dev processes.
    yield* deleteAgentChatPartialEffect({
      orgId: input.orgId,
      sessionId: deleted.id,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.void));
    yield* deleteCloudTurnSignalEffect({
      orgId: input.orgId,
      sessionId: deleted.id,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.void));
    if (hostedBlocked) {
      const { closeHostedAgentChatTerminalBestEffortEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/agent-chat-runner-terminal")
      );
      yield* closeHostedAgentChatTerminalBestEffortEffect({
        orgId: input.orgId,
        session: deleted,
        reason: "Thread deleted.",
        enqueueCloseCommand: false,
        deleteData: true,
        env: input.env,
      });
      const { closeHostedAgentChatPreviewBestEffortEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/agent-chat-runner-preview")
      );
      yield* closeHostedAgentChatPreviewBestEffortEffect({
        orgId: input.orgId,
        session: deleted,
        reason: "Thread deleted.",
        enqueueCloseCommand: false,
        deleteData: true,
        env: input.env,
      });
    }
    if (existing.runnerId && hostedBlocked) {
      yield* enqueueHostedRunnerControlEffect({
        orgId: input.orgId,
        session: deleted,
        env: input.env,
        persist: true,
        event: { type: "session.close" },
      }).pipe(Effect.catch(() => Effect.void));
    } else if (existing.runnerKind === "remote") {
      yield* postRemoteRunnerControlEffect({
        sessionId: input.sessionId,
        orgId: input.orgId,
        event: { type: "session.close" },
        env: input.env,
      });
    }
    if (!hostedBlocked) {
      yield* Effect.promise(async () => {
        const { postHostedBrowserAction } =
          await import("@/lib/managed/live/agent-chat-hosted-browser");
        await postHostedBrowserAction({
          orgId: input.orgId,
          sessionId: input.sessionId,
          body: { action: "close" },
          env: input.env,
        }).catch(() => undefined);
        const { stopAgentChatDevServers } =
          await import("@/lib/managed/live/agent-chat-dev-server");
        await stopAgentChatDevServers({
          orgId: input.orgId,
          sessionId: input.sessionId,
          env: input.env,
        });
      });
    }

    // ADR 0023: soft-delete is journal-only, but a linked worktree leaf must not
    // linger for silent prune — delete anchors, mark checkpoints, then remove.
    const repositoryId = deleted.repository?.repositoryId?.trim() ?? "";
    const materialization = deleted.repository?.materialization ?? null;
    if (repositoryId && materialization === "worktree") {
      const workspace = yield* resolveManagedStorePathEffect({
        orgId: input.orgId,
        env: input.env,
        segments: ["Dashboard", "agent-workspaces", deleted.id],
      }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
      const baseDir = yield* resolveAgentChatRepoBaseDirEffect({
        orgId: input.orgId,
        repositoryId,
        env: input.env,
      });
      // Integrity path: never substitute a zero value for teardown failure —
      // "nothing to tear down" and "teardown threw" must stay distinguishable.
      const torn = yield* teardownSessionWorktreeEffect({
        orgId: input.orgId,
        sessionId: deleted.id,
        workspace,
        baseDir,
        env: input.env,
      }).pipe(
        Effect.map((result) => ({ ...result, failed: false as const })),
        Effect.catch((cause) =>
          Effect.succeed({
            deletedAnchorIds: [] as readonly string[],
            markedCheckpointIds: [] as readonly string[],
            removed: false,
            failed: true as const,
            detail: cause instanceof Error ? cause.message : String(cause),
          })
        )
      );
      if (torn.failed) {
        yield* deleteAgentChatCheckpointsForSessionEffect({
          orgId: input.orgId,
          sessionId: deleted.id,
          env: input.env,
        }).pipe(Effect.catch(() => Effect.void));
        const teardownNote = "worktree teardown failed; leaf and checkpoint anchors may remain";
        return yield* mutateAgentChatJournalEffect({
          orgId: input.orgId,
          env: input.env,
          mutate: (sessions) => {
            const current = sessions.find((session) => session.id === deleted.id);
            if (!current) {
              throw new Error("Session not found");
            }
            const withNote: AgentChatSession = {
              ...current,
              repository: current.repository
                ? { ...current.repository, teardownNote }
                : current.repository,
              updatedAt: new Date().toISOString(),
            };
            const next = appendAgentChatActivity(
              withNote,
              "status",
              "Worktree teardown failed",
              `${teardownNote}${torn.detail ? ` (${torn.detail})` : ""}`,
              { wormEntryId }
            );
            return { sessions: replaceAgentChatSession(sessions, next), result: next };
          },
        });
      }
      if (torn.removed || torn.deletedAnchorIds.length > 0) {
        yield* deleteAgentChatCheckpointsForSessionEffect({
          orgId: input.orgId,
          sessionId: deleted.id,
          env: input.env,
        }).pipe(Effect.catch(() => Effect.void));
        return yield* mutateAgentChatJournalEffect({
          orgId: input.orgId,
          env: input.env,
          mutate: (sessions) => {
            const current = sessions.find((session) => session.id === deleted.id);
            if (!current) {
              throw new Error("Session not found");
            }
            const detail =
              torn.deletedAnchorIds.length > 0
                ? `Removed worktree leaf; cleared ${torn.deletedAnchorIds.length} checkpoint anchor(s)`
                : "Removed worktree leaf";
            const cleared: AgentChatSession = {
              ...current,
              repository: current.repository
                ? { ...current.repository, teardownNote: null }
                : current.repository,
            };
            const next = appendAgentChatActivity(cleared, "status", "Worktree torn down", detail, {
              wormEntryId,
            });
            return { sessions: replaceAgentChatSession(sessions, next), result: next };
          },
        });
      }
    }

    // T35 Decision 8: immediately delete `Dashboard/agent-checkpoints/<sessionId>/*`
    // (both Postgres & file mode) on thread deletion.
    yield* deleteAgentChatCheckpointsForSessionEffect({
      orgId: input.orgId,
      sessionId: deleted.id,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.void));

    return deleted;
  });

export type ExpiredDeletedSessionsSweepResult = {
  readonly checkedOrgs: number;
  readonly hardDeletedSessions: number;
  readonly deletedSessionIds: readonly string[];
};

/**
 * Periodic sweep that permanently hard-deletes soft-deleted Agent Chat thread
 * records (`Dashboard/agent-sessions/<sessionId>.json` and their index entries
 * in `Dashboard/agent-sessions.json`) once `nowMs - deletedAtMs >= 30 days`
 * (T35 Decision 8).
 */
export const sweepExpiredDeletedAgentSessionsEffect = (input?: {
  readonly orgId?: string;
  readonly now?: Date;
  readonly nowMs?: number;
  readonly retentionMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ExpiredDeletedSessionsSweepResult, Error> =>
  Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const nowMs = input?.nowMs ?? (input?.now ?? new Date()).getTime();
    const retentionMs = input?.retentionMs ?? AGENT_CHAT_DELETED_SESSION_RETENTION_MS;
    const filterOrg = input?.orgId?.trim();
    const targetOrgs: readonly (string | null)[] = filterOrg
      ? [filterOrg]
      : yield* listOrgsWithAgentSessionsEffect({ env });

    const deletedSessionIds: string[] = [];
    for (const orgId of targetOrgs) {
      const sessions = yield* listAgentChatSessionsEffect({
        orgId,
        env,
        includeArchived: true,
        includeDeleted: true,
      }).pipe(Effect.catch(() => Effect.succeed([] as readonly AgentChatSession[])));

      for (const session of sessions) {
        if (!session.deletedAt) continue;
        const deletedAtMs = Date.parse(session.deletedAt);
        if (!Number.isFinite(deletedAtMs)) continue;
        if (nowMs - deletedAtMs < retentionMs) continue;

        if (orgId) {
          yield* deleteAgentChatPartialEffect({
            orgId,
            sessionId: session.id,
            env,
          }).pipe(Effect.catch(() => Effect.void));
          yield* deleteCloudTurnSignalEffect({
            orgId,
            sessionId: session.id,
            env,
          }).pipe(Effect.catch(() => Effect.void));
        }
        yield* deleteAgentChatCheckpointsForSessionEffect({
          orgId,
          sessionId: session.id,
          env,
        }).pipe(Effect.catch(() => Effect.void));

        const removed = yield* hardDeleteAgentChatSessionEffect({
          orgId,
          sessionId: session.id,
          env,
        }).pipe(Effect.catch(() => Effect.succeed(false)));
        if (removed) {
          deletedSessionIds.push(session.id);
        }
      }
    }

    return {
      checkedOrgs: targetOrgs.length,
      hardDeletedSessions: deletedSessionIds.length,
      deletedSessionIds,
    };
  });

let deletedSessionsSweepTimer: ReturnType<typeof setInterval> | null = null;
let deletedSessionsSweepEnv: NodeJS.ProcessEnv | undefined;

const DELETED_SESSIONS_SWEEP_INTERVAL_MS = 60 * 60 * 1000; // hourly

export const ensureDeletedAgentSessionsSweeperStarted = (
  env: NodeJS.ProcessEnv = process.env
): void => {
  deletedSessionsSweepEnv = env;
  if (deletedSessionsSweepTimer) return;
  const raw = Number(env.CLAWQL_DELETED_SESSIONS_SWEEP_INTERVAL_MS ?? "");
  const intervalMs =
    Number.isFinite(raw) && raw > 0 ? raw : DELETED_SESSIONS_SWEEP_INTERVAL_MS;
  deletedSessionsSweepTimer = setInterval(() => {
    const activeEnv = deletedSessionsSweepEnv ?? process.env;
    void Effect.runPromise(sweepExpiredDeletedAgentSessionsEffect({ env: activeEnv })).catch(
      () => undefined
    );
    void import("clawql-payments")
      .then(({ sweepExpiredPendingOrgWipesEffect }) =>
        Effect.runPromise(sweepExpiredPendingOrgWipesEffect({ env: activeEnv }))
      )
      .catch(() => undefined);
  }, intervalMs);
  deletedSessionsSweepTimer.unref?.();
};

export const resetDeletedAgentSessionsSweeperForTests = (): void => {
  if (deletedSessionsSweepTimer) clearInterval(deletedSessionsSweepTimer);
  deletedSessionsSweepTimer = null;
  deletedSessionsSweepEnv = undefined;
};

/** Optional: fork copies messages/activity into a new idle thread (workspace not cloned). */
export const forkAgentChatSessionEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly handoff?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!existing || existing.deletedAt) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    yield* assertCanAccessAgentChatSessionEffect({
      session: existing,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
      env: input.env,
    });
    const wormEntryId = yield* sealLifecycleAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.fork_session",
      outcome: `from=${input.sessionId}`,
      env: input.env,
    });
    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current || current.deletedAt) {
          throw new Error("Session not found");
        }
        const at = new Date().toISOString();
        const forkedId = `acs_${randomBytes(6).toString("hex")}`;
        let forked: AgentChatSession = {
          ...current,
          id: forkedId,
          title:
            normalizeAgentChatSessionTitle(
              input.handoff ? `${current.title} (handoff)` : `${current.title} (copy)`
            ) ?? "Agent Chat session (copy)",
          handoffFromSessionId: input.handoff ? current.id : null,
          status: "idle",
          pendingPermission: null,
          lastPermissionDecision: null,
          queued: [],
          reason: null,
          createdByUserId: input.actorUserId.trim() || current.createdByUserId,
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
          deletedAt: null,
          checkpointRef: null,
          pullRequest: null,
          parentSessionId: null,
          workspaceLabel: null,
          lastCommandResult: null,
          previewUrl: null,
        };
        forked = appendAgentChatActivity(
          forked,
          "status",
          input.handoff ? "Copied for another agent" : "Forked thread",
          input.handoff
            ? `Copied from ${current.id}. Choose Change agent to continue with another agent.`
            : `Copied from ${current.id}`,
          { wormEntryId }
        );
        const source = appendAgentChatActivity(
          current,
          "status",
          "Forked to new thread",
          `Created ${forkedId}`,
          { wormEntryId }
        );
        return {
          sessions: [forked, ...replaceAgentChatSession(sessions, source)],
          result: forked,
        };
      },
    });
  });

/** Snapshot the parent's repository identity. The child materializes its own leaf later. */
export function inheritAgentChatRepositoryBinding(
  repository: AgentChatRepositoryBinding | null | undefined
): AgentChatRepositoryBinding | null {
  if (!repository) return null;
  return {
    owner: repository.owner,
    name: repository.name,
    fullName: repository.fullName,
    ref: repository.ref,
    cloneUrl: repository.cloneUrl,
    headSha: null,
    provisionedAt: null,
    refreshNote: null,
    teardownNote: null,
    repositoryId: repository.repositoryId ?? null,
    materialization: null,
    baseHeadSha: repository.baseHeadSha ?? repository.headSha ?? null,
  };
}

export function childRepositoryConflict(input: {
  readonly session: AgentChatSession;
  readonly repositoryId?: string | null;
  readonly requestedFullName?: string | null;
}): string | null {
  if (!input.session.parentSessionId?.trim()) return null;
  const bound = input.session.repository;
  const requestedId = input.repositoryId?.trim() || "";
  const requestedName = input.requestedFullName?.trim() || "";
  // An unbound child must not pick a repository on its first send.
  if (!bound) {
    if (requestedId || requestedName) {
      return "A child thread stays on the parent repository. It cannot choose a repository.";
    }
    return null;
  }
  const boundId = bound.repositoryId?.trim() || "";
  if (requestedId && boundId && requestedId !== boundId) {
    return "A child thread stays on the parent repository. It cannot choose a different repository.";
  }
  if (requestedName && requestedName !== bound.fullName) {
    return "A child thread stays on the parent repository. It cannot choose a different repository.";
  }
  return null;
}

/**
 * Start a child thread from a parent. The child is a new journal session with
 * its own composer. It inherits org (same journal) and the parent repository.
 */
export const delegateAgentChatSessionEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  /** Agent Chat turn token already bound this caller to the parent session. */
  readonly fromBoundTurn?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!existing || existing.deletedAt) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    if (input.fromBoundTurn !== true) {
      yield* assertCanAccessAgentChatSessionEffect({
        session: existing,
        orgId: input.orgId,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
        env: input.env,
      });
    }
    if (!existing.repository?.fullName?.trim() && !existing.projectId?.trim()) {
      return yield* Effect.fail(
        new Error("Start a child thread only from a parent that has a repository or a project.")
      );
    }
    const sessionsNow = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env: input.env,
    });
    const treeRefusal = refuseDelegationTree({ parent: existing, sessions: sessionsNow });
    if (treeRefusal) {
      return yield* Effect.fail(new Error(treeRefusal));
    }
    const wormEntryId = yield* sealLifecycleAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.delegate_session",
      outcome: `parent=${input.sessionId}`,
      env: input.env,
    });
    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current || current.deletedAt) {
          throw new Error("Session not found");
        }
        if (!current.repository?.fullName?.trim() && !current.projectId?.trim()) {
          throw new Error(
            "Start a child thread only from a parent that has a repository or a project."
          );
        }
        const raced = refuseDelegationTree({ parent: current, sessions });
        if (raced) {
          throw new Error(raced);
        }
        const at = new Date().toISOString();
        const childId = `acs_${randomBytes(6).toString("hex")}`;
        let child: AgentChatSession = {
          id: childId,
          title:
            normalizeAgentChatSessionTitle(`${current.title} (child)`) ?? "Agent Chat child thread",
          status: "idle",
          permissionPolicy: "approval-required",
          codingAgent: current.codingAgent,
          providerId: current.providerId,
          providerLabel: current.providerLabel,
          modelId: current.modelId,
          reason: null,
          createdByUserId: input.actorUserId.trim() || current.createdByUserId,
          createdAt: at,
          updatedAt: at,
          messages: [],
          pendingPermission: null,
          workspaceLabel: null,
          activity: [],
          changes: [],
          queued: [],
          checkpointRef: null,
          lastPermissionDecision: null,
          runnerKind: null,
          hostLabel: null,
          pullRequest: null,
          lastCommandResult: null,
          previewUrl: null,
          handoffFromSessionId: null,
          parentSessionId: current.id,
          repository: inheritAgentChatRepositoryBinding(current.repository),
          archivedAt: null,
          deletedAt: null,
          runnerId: current.runnerId ?? null,
          projectId: current.projectId ?? null,
        };
        child = appendAgentChatActivity(
          child,
          "status",
          "Child thread",
          `Started from parent ${current.id}. Repository ${
            child.repository?.fullName ?? "none"
          } is inherited. Approval remains required.`,
          { wormEntryId }
        );
        const parent = appendAgentChatActivity(
          current,
          "status",
          "Started child thread",
          `Child ${childId} inherits this org and repository. Approval remains required on the child.`,
          { wormEntryId }
        );
        return {
          sessions: [child, ...replaceAgentChatSession(sessions, parent)],
          result: child,
        };
      },
    });
  });

/** Record a child park or decision on the parent journal, with the parent session id. */
export const surfaceChildApprovalOnParentEffect = (input: {
  readonly orgId: string;
  readonly child: AgentChatSession;
  readonly kind: "parked" | "decided";
  readonly permissionId: string;
  readonly decision?: "allow-once" | "reject-once" | null;
  readonly wormEntryId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession | null, Error> =>
  Effect.gen(function* () {
    const parentId = input.child.parentSessionId?.trim() || "";
    if (!parentId) return null;
    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const parent = sessions.find((session) => session.id === parentId);
        if (!parent || parent.deletedAt) {
          return { sessions, result: null };
        }
        const title =
          input.kind === "parked" ? "Child waiting for approval" : "Child approval decided";
        const decisionText =
          input.kind === "decided" && input.decision ? ` decision=${input.decision}` : "";
        const detail = `parent=${parentId}; child=${input.child.id}; permission=${input.permissionId}${decisionText}`;
        const next = appendAgentChatActivity(parent, "status", title, detail, {
          wormEntryId: input.wormEntryId ?? null,
        });
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });
  });
