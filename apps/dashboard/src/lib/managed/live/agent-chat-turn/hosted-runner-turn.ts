/**
 * Hosted coding-agent turns run on the person's paired computer.
 * The hosted server queues channel commands and returns at once.
 */
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type ConsoleToRunnerEnvelope,
} from "clawql-agents";
import { Effect } from "effect";

import { type AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import {
  mcpInjectionForCodingAgent,
  publicMcpInjectionNote,
  resolveAgentChatMcpInjectionEffect,
} from "@/lib/managed/live/agent-chat-mcp-inject";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  listRunnerHostedQueuedDrainSessionsEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  assertCanAccessAgentChatSessionEffect,
  childRepositoryConflict,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  HostedExecutionBlockedError,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  enqueueRunnerCommandEffect,
  enqueueRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import {
  getRunnerRecordEffect,
  isRunnerOnline,
  listRunnersEffect,
  type RunnerRecord,
} from "@/lib/managed/live/runners";

import {
  memoryRecallRequesterUserId,
  mergeTurnContextIntoUserText,
  resolveTurnMemoryContextEffect,
  sessionTaintLabelsFromSession,
  withheldTurnNotesNotice,
} from "@/lib/managed/live/agent-chat-context";
import { isStillOrgAdminEffect } from "@/lib/managed/org-role";
import { titleFromPrompt } from "./providers";
import { saveSession } from "./save";

export const RUNNER_OFFLINE_MESSAGE =
  "Your computer is offline. This will not run until it is back.";
export const RUNNER_DISCONNECTED_MESSAGE = "This computer was disconnected.";
export const RUNNER_AGENT_MISSING_MESSAGE = "That agent is not installed on your computer.";
export const RUNNER_CHOOSE_COMPUTER_MESSAGE = "Choose a computer for this thread.";
export const CHILD_PROJECT_MESSAGE = "A child thread stays on the parent computer and project.";

function commandEnvelope(
  sessionId: string,
  event: ConsoleToRunnerEnvelope["event"]
): ConsoleToRunnerEnvelope {
  return {
    protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
    direction: "console_to_runner",
    sessionId,
    seq: 0,
    at: new Date().toISOString(),
    event,
  };
}

export function hostedPublicGatewayUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = env.CLAWQL_PUBLIC_GATEWAY_URL?.trim();
  return raw ? raw.replace(/\/$/, "") : null;
}

export const resolveHostedCodingRunnerEffect = (input: {
  readonly orgId: string;
  readonly actorUserId: string;
  readonly runnerId?: string | null;
  readonly agentId: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<RunnerRecord, Error> =>
  Effect.gen(function* () {
    const actorUserId = input.actorUserId.trim();
    if (!actorUserId) {
      return yield* Effect.fail(
        new HostedExecutionBlockedError({ operation: "sendAgentChatTurn" })
      );
    }
    const requested = input.runnerId?.trim() || "";
    let runner: RunnerRecord | null = null;
    if (requested) {
      runner = yield* getRunnerRecordEffect({
        orgId: input.orgId,
        runnerId: requested,
        env: input.env,
      }).pipe(Effect.mapError((err) => new Error(err.message)));
      if (!runner) {
        return yield* Effect.fail(new Error("Computer not found"));
      }
    } else {
      const listed = yield* listRunnersEffect({
        orgId: input.orgId,
        env: input.env,
      }).pipe(Effect.mapError((err) => new Error(err.message)));
      const mine = listed.filter((row) => row.ownerUserId === actorUserId);
      if (mine.length === 0) {
        return yield* Effect.fail(
          new HostedExecutionBlockedError({ operation: "sendAgentChatTurn" })
        );
      }
      const ready = mine.filter(
        (row) =>
          isRunnerOnline(row, new Date()) &&
          row.capabilities?.agents.some((agent) => agent.id === input.agentId && agent.available)
      );
      runner = ready[0] ?? mine.find((row) => isRunnerOnline(row, new Date())) ?? mine[0] ?? null;
      if (!runner) {
        return yield* Effect.fail(new Error(RUNNER_CHOOSE_COMPUTER_MESSAGE));
      }
    }
    if (runner.ownerUserId !== actorUserId) {
      return yield* Effect.fail(new Error("Only the owner can run coding agents on this computer"));
    }
    if (runner.revokedAt) {
      return yield* Effect.fail(new Error(RUNNER_DISCONNECTED_MESSAGE));
    }
    if (!isRunnerOnline(runner, new Date())) {
      return yield* Effect.fail(new Error(RUNNER_OFFLINE_MESSAGE));
    }
    const agent = runner.capabilities?.agents.find((row) => row.id === input.agentId);
    if (!agent?.available) {
      return yield* Effect.fail(new Error(agent?.reason?.trim() || RUNNER_AGENT_MISSING_MESSAGE));
    }
    return runner;
  });

export function childComputerConflict(input: {
  readonly session: AgentChatSession;
  readonly runnerId?: string | null;
  readonly projectId?: string | null;
}): string | null {
  if (!input.session.parentSessionId?.trim()) return null;
  const requestedRunner = input.runnerId?.trim() || "";
  const requestedProject = input.projectId?.trim() || "";
  const boundRunner = input.session.runnerId?.trim() || "";
  const boundProject = input.session.projectId?.trim() || "";
  if (requestedRunner && boundRunner && requestedRunner !== boundRunner) {
    return CHILD_PROJECT_MESSAGE;
  }
  if (requestedProject && boundProject && requestedProject !== boundProject) {
    return CHILD_PROJECT_MESSAGE;
  }
  if (requestedProject && !boundProject) {
    return CHILD_PROJECT_MESSAGE;
  }
  return null;
}

export const sendHostedCodingAgentTurnEffect = (input: {
  readonly prompt: string;
  readonly sessionId?: string | null;
  readonly provider: AgentChatProvider;
  readonly modelId: string;
  readonly orgId: string;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly resume?: boolean;
  readonly runnerId?: string | null;
  readonly projectId?: string | null;
  readonly repositoryId?: string | null;
  readonly requestedFullName?: string | null;
  readonly memoryEnabled?: boolean;
  readonly attachedNotePaths?: readonly string[];
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    if (!isHostedExecutionBlocked(input.env)) {
      return yield* Effect.fail(new Error("Hosted runner turns require hosted mode."));
    }
    let existing = input.sessionId
      ? yield* getAgentChatSessionEffect({
          id: input.sessionId,
          orgId: input.orgId,
          env: input.env,
        })
      : null;
    if (input.sessionId && !existing) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    if (
      existing &&
      (input.isAdmin !== undefined ||
        (Boolean(input.actorUserId?.trim()) && Boolean(existing.createdByUserId?.trim())))
    ) {
      yield* assertCanAccessAgentChatSessionEffect({
        session: existing,
        orgId: input.orgId,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
        env: input.env,
      });
    }
    if (existing && !input.resume) {
      if (existing.status === "working" || existing.status === "waiting_approval") {
        const queued = {
          ...existing,
          queued: [
            ...(existing.queued ?? []),
            {
              id: `q_${Date.now().toString(16)}`,
              text: input.prompt,
              at: new Date().toISOString(),
              senderUserId: input.actorUserId?.trim() || null,
              ...(input.isAdmin === true ? { senderIsAdmin: true } : {}),
            },
          ],
          updatedAt: new Date().toISOString(),
        };
        return yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, input.env, queued),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }
    }
    if (existing) {
      const repoConflict = childRepositoryConflict({
        session: existing,
        repositoryId: input.repositoryId,
        requestedFullName: input.requestedFullName,
      });
      if (repoConflict) return yield* Effect.fail(new Error(repoConflict));
      const computerConflict = childComputerConflict({
        session: existing,
        runnerId: input.runnerId,
        projectId: input.projectId,
      });
      if (computerConflict) return yield* Effect.fail(new Error(computerConflict));
    }

    const runner = yield* resolveHostedCodingRunnerEffect({
      orgId: input.orgId,
      actorUserId: input.actorUserId?.trim() || existing?.createdByUserId || "",
      runnerId: existing?.runnerId || input.runnerId,
      agentId: input.provider.id,
      env: input.env,
    });

    const projectId = existing?.projectId?.trim() || input.projectId?.trim() || null;
    if (projectId) {
      const known = runner.capabilities?.projects.some((row) => row.id === projectId);
      if (!known) {
        return yield* Effect.fail(new Error("That project is not on this computer."));
      }
    }

    let session =
      existing ??
      createAgentChatSession({
        title: titleFromPrompt(input.prompt),
        codingAgent: input.provider.label,
        providerId: input.provider.id,
        providerLabel: input.provider.label,
        modelId: input.modelId,
        createdByUserId: input.actorUserId?.trim() || null,
        memoryEnabled: input.memoryEnabled,
      });
    const effectiveMemoryEnabled =
      typeof input.memoryEnabled === "boolean" ? input.memoryEnabled : session.memoryEnabled;
    if (typeof input.memoryEnabled === "boolean") {
      session = { ...session, memoryEnabled: input.memoryEnabled };
    }
    if (!input.resume) {
      session = appendAgentChatMessage(session, "operator", input.prompt);
    }
    const requesterUserId = memoryRecallRequesterUserId({
      sessionOwnerUserId: session.createdByUserId,
      actorUserId: input.actorUserId,
    });
    const turnMemory = yield* resolveTurnMemoryContextEffect({
      orgId: input.orgId,
      userId: requesterUserId,
      sessionId: session.id,
      query: input.prompt,
      providerKind: "coding-agent",
      providerId: input.provider.id,
      env: input.env,
      attachedNotePaths: input.attachedNotePaths,
      memoryEnabled: effectiveMemoryEnabled,
    });
    if (turnMemory.error) {
      session = appendAgentChatMessage(session, "system", turnMemory.error);
    }
    const withheldNotice = withheldTurnNotesNotice(turnMemory.withheld, "runner-agent");
    if (withheldNotice) {
      session = appendAgentChatMessage(session, "system", withheldNotice);
    }
    if (turnMemory.usedLocalOnly) {
      session = { ...session, localOnly: true };
    }
    if (turnMemory.usedPrivateNote) {
      session = { ...session, usedPrivateNote: true };
    }
    if (turnMemory.sessionIfcLabels.length > 0) {
      session = appendAgentChatActivity(
        session,
        "status",
        "Memory notes quoted",
        "Untrusted note text was included as quoted data for this turn.",
        {
          taintLabels: turnMemory.sessionIfcLabels,
        }
      );
    }
    const sessionIfcLabels = sessionTaintLabelsFromSession(session, turnMemory.sessionIfcLabels);
    const runnerPrompt = mergeTurnContextIntoUserText(input.prompt, turnMemory.contextText);
    session = {
      ...session,
      providerId: input.provider.id,
      providerLabel: input.provider.label,
      modelId: input.modelId,
      codingAgent: input.provider.label,
      runnerId: runner.id,
      projectId,
      runnerKind: "remote",
      hostLabel: runner.label,
      status: "working",
      reason: null,
      pendingPermission: null,
      pendingTurnSources: turnMemory.sources.length > 0 ? [...turnMemory.sources] : null,
      updatedAt: new Date().toISOString(),
    };

    const injectionEnv: NodeJS.ProcessEnv = {
      ...input.env,
      CLAWQL_PUBLIC_GATEWAY_URL: hostedPublicGatewayUrl(input.env) ?? "",
    };
    const gatewayInjection = yield* resolveAgentChatMcpInjectionEffect({
      orgId: input.orgId,
      sessionId: session.id,
      actorSub: input.actorUserId?.trim() || session.createdByUserId,
      ownerUserId: session.createdByUserId,
      codingAgent: session.codingAgent,
      localModel: false,
      sessionIfcLabels,
      env: injectionEnv,
    });
    const mcpInjection = mcpInjectionForCodingAgent(input.provider.id, gatewayInjection);
    session = appendAgentChatActivity(
      session,
      "status",
      mcpInjection.attached ? "Ontologiql tools attached" : "Ontologiql tools not attached",
      mcpInjection.attached
        ? publicMcpInjectionNote(mcpInjection)
        : hostedPublicGatewayUrl(input.env)
          ? publicMcpInjectionNote(mcpInjection)
          : "Ontologiql tools were not attached because the public gateway address is missing."
    );
    if (runner.capabilities?.sandbox === "none") {
      session = appendAgentChatActivity(
        session,
        "status",
        "Not sandboxed",
        "This computer is not sandboxed."
      );
    }

    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, input.env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const lastSeq = session.runnerEventSeq ?? 0;
    const ownerUserId = session.createdByUserId?.trim() || "";
    const startEvent = commandEnvelope(session.id, {
      type: "session.start",
      orgId: input.orgId,
      workspaceRoot: "",
      codingAgent: input.provider.id,
      modelId: input.modelId,
      hostPreference: "runner",
      ...(ownerUserId ? { ownerUserId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(mcpInjection.servers.length > 0 ? { mcpServers: [...mcpInjection.servers] } : {}),
      lastSeq,
    });
    const promptEvent = commandEnvelope(session.id, {
      type: "session.prompt",
      text: runnerPrompt,
      queued: false,
    });
    const envelopes = [startEvent, promptEvent];
    yield* enqueueRunnerCommandsEffect({
      orgId: input.orgId,
      runnerId: runner.id,
      env: input.env,
      envelopes,
    }).pipe(
      Effect.catch((err) =>
        Effect.gen(function* () {
          const reason = err.message || "Could not reach your computer";
          const blocked = {
            ...appendAgentChatMessage(session, "system", reason),
            status: "blocked" as const,
            reason,
            pendingPermission: null,
            updatedAt: new Date().toISOString(),
          };
          yield* Effect.tryPromise({
            try: () => saveSession(input.orgId, input.env, blocked),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          return yield* Effect.fail(new Error(reason));
        })
      )
    );
    return session;
  });

export const drainHostedQueuedPromptEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const claimed = yield* Effect.tryPromise({
      try: async () => {
        const { mutateAgentChatJournalEffect, replaceAgentChatSession } =
          await import("@/lib/managed/live/agent-session-journal");
        return Effect.runPromise(
          mutateAgentChatJournalEffect({
            orgId: input.orgId,
            env,
            mutate: (sessions) => {
              const current = sessions.find((row) => row.id === input.sessionId);
              if (!current) return { sessions, result: null };
              if (current.status === "working" || current.status === "waiting_approval") {
                return { sessions, result: null };
              }
              const nextPrompt = current.queued?.[0];
              if (!nextPrompt) return { sessions, result: null };
              const next = {
                ...appendAgentChatMessage(current, "operator", nextPrompt.text),
                queued: current.queued.slice(1),
                status: "working" as const,
                updatedAt: new Date().toISOString(),
              };
              return { sessions: replaceAgentChatSession(sessions, next), result: nextPrompt };
            },
          })
        );
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!claimed) {
      return yield* getAgentChatSessionEffect({
        id: input.sessionId,
        orgId: input.orgId,
        env,
      });
    }
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session?.providerId || !session.modelId) {
      return session;
    }
    const senderIsAdmin =
      claimed.senderIsAdmin === true
        ? yield* isStillOrgAdminEffect({
            orgId: input.orgId,
            userId: claimed.senderUserId,
            env,
          })
        : undefined;
    if (senderIsAdmin === false) {
      const access = yield* Effect.exit(
        assertCanAccessAgentChatSessionEffect({
          session,
          orgId: input.orgId,
          actorUserId: claimed.senderUserId,
          isAdmin: false,
          env,
        })
      );
      if (access._tag === "Failure") {
        const reason =
          "Queued message did not start: the person who sent it can no longer use this thread.";
        return yield* Effect.tryPromise({
          try: () =>
            saveSession(input.orgId, env, {
              ...appendAgentChatMessage(session, "system", reason),
              status: "blocked" as const,
              reason,
              pendingPermission: null,
              updatedAt: new Date().toISOString(),
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }
    }
    return yield* sendHostedCodingAgentTurnEffect({
      prompt: claimed.text,
      sessionId: input.sessionId,
      provider: {
        id: session.providerId,
        label: session.providerLabel ?? session.providerId,
        kind: "coding-agent",
        available: true,
        models: [session.modelId, "Agent default"],
        reason: null,
      },
      modelId: session.modelId,
      orgId: input.orgId,
      actorUserId: claimed.senderUserId?.trim() || null,
      ...(senderIsAdmin === undefined ? {} : { isAdmin: senderIsAdmin }),
      env,
      resume: true,
      runnerId: session.runnerId,
      projectId: session.projectId,
    });
  });

/** Send any queued follow-ups left after a failed drain when the runner checks in. */
export const drainHostedQueuedPromptsForRunnerEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessions = yield* listRunnerHostedQueuedDrainSessionsEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      env,
      includeArchived: true,
    });
    for (const session of sessions) {
      yield* drainHostedQueuedPromptEffect({
        orgId: input.orgId,
        sessionId: session.id,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
  });

export const enqueueHostedRunnerControlEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly event: ConsoleToRunnerEnvelope["event"];
  readonly persist?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const runnerId = input.session.runnerId?.trim() ?? "";
    if (!runnerId) return;
    yield* enqueueRunnerCommandEffect({
      orgId: input.orgId,
      runnerId,
      env: input.env,
      persist: input.persist === true,
      envelope: commandEnvelope(input.session.id, input.event),
    }).pipe(Effect.mapError((err) => new Error(err.message || "Could not reach your computer")));
  });

export const blockSessionsForRevokedRunnerEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const { closeHostedTerminalsForRunnerEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/agent-chat-terminal-store")
    );
    const { clearRunnerActiveTerminalsEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/runner-channel")
    );
    yield* closeHostedTerminalsForRunnerEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      reason: RUNNER_DISCONNECTED_MESSAGE,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => 0));
    yield* clearRunnerActiveTerminalsEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const { listAgentChatSessionsEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/agent-session-journal")
    );
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env: input.env,
      includeArchived: true,
    });
    for (const session of sessions) {
      if (session.runnerId !== input.runnerId) continue;
      if (session.status !== "working" && session.status !== "waiting_approval") continue;
      yield* Effect.tryPromise({
        try: () =>
          saveSession(input.orgId, input.env ?? process.env, {
            ...appendAgentChatMessage(session, "system", RUNNER_DISCONNECTED_MESSAGE),
            status: "blocked",
            reason: RUNNER_DISCONNECTED_MESSAGE,
            pendingPermission: null,
            updatedAt: new Date().toISOString(),
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
  });
