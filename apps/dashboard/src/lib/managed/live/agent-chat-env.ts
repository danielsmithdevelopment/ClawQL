/**
 * Agent-facing Agent Chat environment operations.
 *
 * Every call is bound to the parent turn's org, session, and repository.
 * A child cannot choose another repository. Approval stays required.
 */
import { Effect } from "effect";

import {
  childRepositoryConflict,
  delegateAgentChatSessionEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

export const AGENT_CHAT_ENV_OPERATIONS = [
  "list",
  "start_child",
  "prompt_child",
  "wait_child",
] as const;

export type AgentChatEnvOperation = (typeof AGENT_CHAT_ENV_OPERATIONS)[number];

export type AgentChatEnvBind = {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
};

export type AgentChatEnvThreadView = {
  readonly id: string;
  readonly title: string;
  readonly status: AgentChatSession["status"];
  readonly parentSessionId: string | null;
  readonly repositoryFullName: string | null;
  readonly repositoryId: string | null;
  readonly permissionPolicy: AgentChatSession["permissionPolicy"];
  readonly waitingApproval: boolean;
};

function threadView(session: AgentChatSession): AgentChatEnvThreadView {
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    parentSessionId: session.parentSessionId ?? null,
    repositoryFullName: session.repository?.fullName ?? null,
    repositoryId: session.repository?.repositoryId ?? null,
    permissionPolicy: session.permissionPolicy,
    waitingApproval: session.status === "waiting_approval" || session.pendingPermission != null,
  };
}

function requestedRepository(input: {
  readonly repository?: string | null;
  readonly repositoryFullName?: string | null;
  readonly repositoryId?: string | null;
}): { readonly fullName: string | null; readonly repositoryId: string | null } {
  const fullName = (input.repositoryFullName ?? input.repository ?? "").trim() || null;
  const repositoryId = input.repositoryId?.trim() || null;
  return { fullName, repositoryId };
}

function callerMaySee(session: AgentChatSession, callerId: string): boolean {
  if (session.id === callerId) return true;
  if (session.parentSessionId === callerId) return true;
  return false;
}

const loadBoundCallerEffect = (bind: AgentChatEnvBind): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const orgId = bind.orgId.trim();
    const sessionId = bind.sessionId.trim();
    if (!orgId || !sessionId) {
      return yield* Effect.fail(new Error("Agent Chat environment calls require org and session."));
    }
    const caller = yield* getAgentChatSessionEffect({
      id: sessionId,
      orgId,
      env: bind.env,
    });
    if (!caller || caller.deletedAt) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    return caller;
  });

function refuseRepositoryChoice(input: {
  readonly session: AgentChatSession;
  readonly repository?: string | null;
  readonly repositoryFullName?: string | null;
  readonly repositoryId?: string | null;
}): string | null {
  const requested = requestedRepository(input);
  if (!requested.fullName && !requested.repositoryId) return null;
  const boundName = input.session.repository?.fullName?.trim() || "";
  const boundId = input.session.repository?.repositoryId?.trim() || "";
  if (!boundName) {
    return "A child thread stays on the parent repository. It cannot choose a repository.";
  }
  if (requested.fullName && requested.fullName !== boundName) {
    return "A child thread stays on the parent repository. It cannot choose a different repository.";
  }
  if (requested.repositoryId && boundId && requested.repositoryId !== boundId) {
    return "A child thread stays on the parent repository. It cannot choose a different repository.";
  }
  if (input.session.parentSessionId) {
    return childRepositoryConflict({
      session: input.session,
      repositoryId: requested.repositoryId,
      requestedFullName: requested.fullName,
    });
  }
  return null;
}

export const listAgentChatEnvThreadsEffect = (
  bind: AgentChatEnvBind
): Effect.Effect<
  { readonly ok: true; readonly threads: readonly AgentChatEnvThreadView[] },
  Error
> =>
  Effect.gen(function* () {
    const caller = yield* loadBoundCallerEffect(bind);
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: bind.orgId,
      env: bind.env,
    });
    const parentId = caller.parentSessionId?.trim() || "";
    const threads = sessions
      .filter((session) => {
        if (callerMaySee(session, caller.id)) return true;
        if (parentId && (session.id === parentId || session.parentSessionId === parentId)) {
          return true;
        }
        return false;
      })
      .map(threadView);
    return { ok: true as const, threads };
  });

export const startAgentChatEnvChildEffect = (
  bind: AgentChatEnvBind & {
    readonly repository?: string | null;
    readonly repositoryFullName?: string | null;
    readonly repositoryId?: string | null;
    readonly parentSessionId?: string | null;
  }
): Effect.Effect<{ readonly ok: true; readonly child: AgentChatEnvThreadView }, Error> =>
  Effect.gen(function* () {
    const caller = yield* loadBoundCallerEffect(bind);
    const requestedParent = bind.parentSessionId?.trim() || "";
    if (requestedParent && requestedParent !== caller.id) {
      return yield* Effect.fail(
        new Error("A child thread starts only from the bound parent turn session.")
      );
    }
    if (caller.parentSessionId?.trim()) {
      return yield* Effect.fail(new Error("A child thread cannot start another child."));
    }
    const conflict = refuseRepositoryChoice({
      session: caller,
      repository: bind.repository,
      repositoryFullName: bind.repositoryFullName,
      repositoryId: bind.repositoryId,
    });
    if (conflict) {
      return yield* Effect.fail(new Error(conflict));
    }
    const child = yield* delegateAgentChatSessionEffect({
      sessionId: caller.id,
      orgId: bind.orgId,
      actor: bind.actor,
      actorUserId: caller.createdByUserId ?? bind.actor,
      isAdmin: false,
      fromBoundTurn: true,
      env: bind.env,
    });
    return { ok: true as const, child: threadView(child) };
  });

export const promptAgentChatEnvChildEffect = (
  bind: AgentChatEnvBind & {
    readonly childSessionId: string;
    readonly prompt: string;
    readonly repository?: string | null;
    readonly repositoryFullName?: string | null;
    readonly repositoryId?: string | null;
  }
): Effect.Effect<{ readonly ok: true; readonly child: AgentChatEnvThreadView }, Error> =>
  Effect.gen(function* () {
    const caller = yield* loadBoundCallerEffect(bind);
    const childId = bind.childSessionId.trim();
    if (!childId) {
      return yield* Effect.fail(new Error("childSessionId is required"));
    }
    const child = yield* getAgentChatSessionEffect({
      id: childId,
      orgId: bind.orgId,
      env: bind.env,
    });
    if (!child || child.deletedAt) {
      return yield* Effect.fail(new Error("Child session not found"));
    }
    if (child.parentSessionId !== caller.id) {
      return yield* Effect.fail(new Error("Prompt only a child of the bound parent turn."));
    }
    const conflict =
      refuseRepositoryChoice({
        session: child,
        repository: bind.repository,
        repositoryFullName: bind.repositoryFullName,
        repositoryId: bind.repositoryId,
      }) ??
      childRepositoryConflict({
        session: child,
        repositoryId: bind.repositoryId,
        requestedFullName: requestedRepository(bind).fullName,
      });
    if (conflict) {
      return yield* Effect.fail(new Error(conflict));
    }
    const providerId = child.providerId?.trim() || "";
    const modelId = child.modelId?.trim() || "";
    if (!providerId || !modelId) {
      return yield* Effect.fail(new Error("The child thread has no provider or model."));
    }
    const sent = yield* sendAgentChatTurnEffect({
      prompt: bind.prompt,
      sessionId: child.id,
      providerId,
      modelId,
      orgId: bind.orgId,
      actor: bind.actor,
      actorUserId: child.createdByUserId,
      env: bind.env,
      detach: true,
    });
    yield* mutateAgentChatJournalEffect({
      orgId: bind.orgId,
      env: bind.env,
      mutate: (sessions) => {
        const parent = sessions.find((session) => session.id === caller.id);
        if (!parent) return { sessions, result: null };
        const next = appendAgentChatActivity(
          parent,
          "status",
          "Prompted child thread",
          `parent=${caller.id}; child=${child.id}. Approval remains required on the child.`
        );
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });
    return { ok: true as const, child: threadView(sent) };
  });

const WAIT_POLL_MS = 200;

function waitSettled(session: AgentChatSession): boolean {
  return session.status !== "working";
}

export const waitAgentChatEnvChildEffect = (
  bind: AgentChatEnvBind & {
    readonly childSessionId: string;
    readonly timeoutMs?: number | null;
  }
): Effect.Effect<
  {
    readonly ok: true;
    readonly child: AgentChatEnvThreadView;
    readonly timedOut: boolean;
    readonly pendingPermissionId: string | null;
  },
  Error
> =>
  Effect.gen(function* () {
    const caller = yield* loadBoundCallerEffect(bind);
    const childId = bind.childSessionId.trim();
    if (!childId) {
      return yield* Effect.fail(new Error("childSessionId is required"));
    }
    const timeoutMs = Math.min(Math.max(bind.timeoutMs ?? 15_000, 200), 120_000);
    const deadline = Date.now() + timeoutMs;
    let child = yield* getAgentChatSessionEffect({
      id: childId,
      orgId: bind.orgId,
      env: bind.env,
    });
    if (!child || child.deletedAt) {
      return yield* Effect.fail(new Error("Child session not found"));
    }
    if (child.parentSessionId !== caller.id) {
      return yield* Effect.fail(new Error("Wait only on a child of the bound parent turn."));
    }
    while (!waitSettled(child) && Date.now() < deadline) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS)));
      const next = yield* getAgentChatSessionEffect({
        id: childId,
        orgId: bind.orgId,
        env: bind.env,
      });
      if (!next || next.deletedAt) {
        return yield* Effect.fail(new Error("Child session not found"));
      }
      child = next;
    }
    return {
      ok: true as const,
      child: threadView(child),
      timedOut: !waitSettled(child),
      pendingPermissionId: child.pendingPermission?.id ?? null,
    };
  });

export const runAgentChatEnvOperationEffect = (input: {
  readonly bind: AgentChatEnvBind;
  readonly operation: string;
  readonly childSessionId?: string | null;
  readonly prompt?: string | null;
  readonly timeoutMs?: number | null;
  readonly repository?: string | null;
  readonly repositoryFullName?: string | null;
  readonly repositoryId?: string | null;
  readonly parentSessionId?: string | null;
  readonly orgId?: string | null;
  readonly sessionId?: string | null;
}): Effect.Effect<Record<string, unknown>, Error> =>
  Effect.gen(function* () {
    if (input.orgId?.trim() && input.orgId.trim() !== input.bind.orgId.trim()) {
      return yield* Effect.fail(new Error("Environment calls stay on the parent turn org."));
    }
    if (input.sessionId?.trim() && input.sessionId.trim() !== input.bind.sessionId.trim()) {
      return yield* Effect.fail(new Error("Environment calls stay on the parent turn session."));
    }
    const operation = input.operation.trim();
    if (operation === "list") {
      return yield* listAgentChatEnvThreadsEffect(input.bind);
    }
    if (operation === "start_child") {
      return yield* startAgentChatEnvChildEffect({
        ...input.bind,
        repository: input.repository,
        repositoryFullName: input.repositoryFullName,
        repositoryId: input.repositoryId,
        parentSessionId: input.parentSessionId,
      });
    }
    if (operation === "prompt_child") {
      return yield* promptAgentChatEnvChildEffect({
        ...input.bind,
        childSessionId: input.childSessionId ?? "",
        prompt: input.prompt ?? "",
        repository: input.repository,
        repositoryFullName: input.repositoryFullName,
        repositoryId: input.repositoryId,
      });
    }
    if (operation === "wait_child") {
      return yield* waitAgentChatEnvChildEffect({
        ...input.bind,
        childSessionId: input.childSessionId ?? "",
        timeoutMs: input.timeoutMs,
      });
    }
    return yield* Effect.fail(new Error("Unknown environment operation"));
  });
