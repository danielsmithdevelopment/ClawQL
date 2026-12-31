/**
 * Agent Chat send-turn orchestration.
 */
import { destinationFromAiProvider, threadUsedLocalOnlyDocumentText } from "clawql-core";
import { Effect } from "effect";
import { loadManagedDocumentDataPolicyEffect } from "@/lib/managed/live/data-policy";
import { loadDocumentDataPolicyEffect } from "clawql-core";

import { sessionWorkspaceLabel } from "@/lib/managed/live/agent-chat-workspace-invariant";
import { captureGitBeforeState } from "@/lib/managed/live/agent-chat-git-checkpoint";
import { captureWorkspaceSnapshot } from "@/lib/managed/live/agent-chat-workspace";
import {
  normalizeAgentChatProviderKind,
  type AgentChatProvider,
} from "@/lib/managed/live/agent-chat-local";
import {
  completeCloudModelAgentChatTurnEffect,
  isCloudModelProviderId,
} from "@/lib/managed/live/agent-chat-cloud-model";
import { beginLiveTurn, endLiveTurn } from "@/lib/managed/live/agent-chat-runtime";
import {
  continuityJournalAlreadyRecorded,
  evaluateSessionContinuityEffect,
} from "@/lib/managed/live/agent-chat-continuity";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import {
  deriveHttpsCloneUrl,
  normalizeRepositoryInput,
  type AgentChatRepositoryBinding,
  type AgentChatRepositoryInput,
} from "@/lib/managed/live/agent-chat-provision";
import {
  findAgentChatRegisteredRepositoryByFullNameEffect,
  getAgentChatRegisteredRepositoryEffect,
} from "@/lib/managed/live/agent-chat-repository-registry";
import { resolveAgentChatRunnerHostEffect } from "@/lib/managed/live/agent-chat-runner-host";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  assertCanAccessAgentChatSessionEffect,
  childRepositoryConflict,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import { startCloudTurnSignalEffect } from "@/lib/managed/live/agent-chat-cloud-turn-signals";
import { assertActorMayRunCodingAgentOnRunnerEffect } from "@/lib/managed/live/runners";

import { codingAgentPromptText } from "./coding-agent-prompt";
import { runCodingAgentTurnEffect } from "./coding-agent-turn";
import { completeLocalAgentChatTurnEffect } from "./local-turn";
import {
  listAgentChatProvidersEffect,
  listLaunchableCodingAgentsEffect,
  PROMPT_LIMIT,
  titleFromPrompt,
} from "./providers";
import { applyRunnerEnvelopeToSession, withRunnerHost } from "./recovery";
import { childComputerConflict, sendHostedCodingAgentTurnEffect } from "./hosted-runner-turn";
import {
  prepareAgentChatTurnWorkspaceEffect,
  runRemoteRunnerTurnEffect,
} from "./remote-runner-turn";
import {
  memoryRecallRequesterUserId,
  mergeTurnContextIntoUserText,
  resolveTurnMemoryContextEffect,
  sessionTaintLabelsFromSession,
  withheldTurnNotesNotice,
  type BuildTurnContextInput,
} from "@/lib/managed/live/agent-chat-context";
import { isStillOrgAdminEffect } from "@/lib/managed/org-role";
import { audit, queueAgentChatPrompt, savedAuditId, saveSession } from "./save";

export const sendAgentChatTurnEffect = (input: {
  readonly prompt: string;
  readonly sessionId?: string | null;
  readonly providerId?: string | null;
  readonly modelId?: string | null;
  readonly orgId: string;
  readonly actor: string;
  /** Console user id for ownership on new threads. */
  readonly actorUserId?: string | null;
  /** Org admin status for thread access checks on existing threads. */
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly detach?: boolean;
  readonly changeAgent?: boolean;
  readonly resume?: boolean;
  /** ADR 0021: repository to clone for a new coding-agent thread. */
  readonly repository?: AgentChatRepositoryInput | null;
  /** ADR 0023: prefer a registered org repository when set. */
  readonly repositoryId?: string | null;
  /** T07: paired computer. Only the owner may run coding agents on it. */
  readonly runnerId?: string | null;
  /** T10: project on the person's computer. */
  readonly projectId?: string | null;
  /** T15 step 6: when false, skip memory recall for this turn. */
  readonly memoryEnabled?: boolean;
  /** T16: attached document note paths to prioritize ahead of recalled notes. */
  readonly attachedNotePaths?: readonly string[];
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const prompt = input.prompt.trim();
    if (!prompt) {
      return yield* Effect.fail(new Error("Message is required"));
    }
    if (prompt.length > PROMPT_LIMIT) {
      return yield* Effect.fail(new Error("Message is too long"));
    }
    const providerId = input.providerId?.trim() || "";
    const modelId = input.modelId?.trim() || "";
    if (!providerId || !modelId) {
      return yield* Effect.fail(
        new Error("Choose who you are talking to and which model before sending.")
      );
    }
    const requestedRepository = normalizeRepositoryInput(input.repository ?? null, { env });
    const repositoryId = input.repositoryId?.trim() || null;
    let registered =
      repositoryId != null
        ? yield* getAgentChatRegisteredRepositoryEffect({
            orgId: input.orgId,
            repositoryId,
            env,
          })
        : null;
    if (!registered && requestedRepository) {
      registered = yield* findAgentChatRegisteredRepositoryByFullNameEffect({
        orgId: input.orgId,
        fullName: requestedRepository.fullName,
        env,
      });
    }
    if (repositoryId && !registered) {
      return yield* Effect.fail(new Error("Registered repository not found."));
    }
    const resolvedRepository: AgentChatRepositoryBinding | null = registered
      ? {
          owner: registered.owner,
          name: registered.name,
          fullName: registered.fullName,
          ref: requestedRepository?.ref ?? registered.defaultRef,
          cloneUrl:
            requestedRepository?.cloneUrl &&
            /^file:\/\//i.test(requestedRepository.cloneUrl) &&
            env.NODE_ENV !== "production" &&
            env.CLAWQL_E2E_HARNESS === "1"
              ? requestedRepository.cloneUrl
              : deriveHttpsCloneUrl(registered.owner, registered.name, env),
          headSha: registered.baseState.headSha,
          provisionedAt: null,
          repositoryId: registered.id,
          materialization: null,
          baseHeadSha: registered.baseState.headSha,
        }
      : requestedRepository;
    const providers = yield* listAgentChatProvidersEffect(env, input.orgId, input.actorUserId);
    const provider = providers.find((row) => row.id === providerId);
    if (!provider) {
      return yield* Effect.fail(new Error("Unknown provider"));
    }
    const providerKind = normalizeAgentChatProviderKind(provider.kind);
    if (!providerKind) {
      return yield* Effect.fail(new Error("Unknown provider"));
    }
    const hosted = isHostedExecutionBlocked(env);
    const requestedRunnerId = input.runnerId?.trim() || "";
    if (providerKind === "coding-agent" && requestedRunnerId) {
      const actorUserId = input.actorUserId?.trim() || "";
      if (!actorUserId) {
        return yield* Effect.fail(
          new Error("Only the owner can run coding agents on this computer")
        );
      }
      yield* assertActorMayRunCodingAgentOnRunnerEffect({
        orgId: input.orgId,
        runnerId: requestedRunnerId,
        actorUserId,
        env,
      });
    }
    let existing = input.sessionId
      ? yield* getAgentChatSessionEffect({
          id: input.sessionId,
          orgId: input.orgId,
          env,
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
        env,
      });
    }
    if (hosted && providerKind === "coding-agent") {
      if (
        existing?.providerId &&
        existing.providerId !== providerId &&
        input.changeAgent !== true
      ) {
        return yield* Effect.fail(
          new Error("This thread stays with its provider. Choose Change agent to switch.")
        );
      }
      const policy = input.orgId?.trim()
        ? yield* loadManagedDocumentDataPolicyEffect({ orgId: input.orgId, env })
        : yield* loadDocumentDataPolicyEffect({ env });
      const { aiProviderForConsoleAgent } = yield* Effect.promise(() => import("clawql-agents"));
      const threadProvider = aiProviderForConsoleAgent({
        agentId: providerId,
        localModel: false,
      });
      const destination = destinationFromAiProvider(
        threadProvider === "unknown" ? null : threadProvider
      );
      const texts = [
        ...(existing?.messages ?? []).map((message) => message.text),
        ...(existing?.activity ?? []).map((row) => `${row.title}\n${row.detail}`),
        prompt,
      ];
      if (existing?.localOnly || threadUsedLocalOnlyDocumentText({ texts, policy, destination })) {
        return yield* Effect.fail(
          new Error(
            "This thread used local-only document text. Start a new thread to use a cloud model or coding agent."
          )
        );
      }
      const localModels = providers.find((row) => row.id === "local")?.models ?? [];
      const foreignLocalModel = localModels.includes(modelId) && !provider.models.includes(modelId);
      const modelAllowed =
        !foreignLocalModel &&
        (provider.models.includes(modelId) ||
          (existing?.providerId === provider.id && existing.modelId === modelId));
      if (!modelAllowed) {
        return yield* Effect.fail(
          new Error(
            foreignLocalModel
              ? `${modelId} is a local model. ${provider.label} cannot run it.`
              : (provider.reason ?? "That model is not available.")
          )
        );
      }
      return yield* sendHostedCodingAgentTurnEffect({
        prompt,
        sessionId: input.sessionId,
        provider,
        modelId,
        orgId: input.orgId,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
        env,
        resume: input.resume,
        runnerId: input.runnerId,
        projectId: input.projectId,
        repositoryId,
        requestedFullName: requestedRepository?.fullName ?? null,
        memoryEnabled: input.memoryEnabled,
        attachedNotePaths: input.attachedNotePaths,
      });
    }

    if (existing) {
      const conflict = childRepositoryConflict({
        session: existing,
        repositoryId,
        requestedFullName: requestedRepository?.fullName ?? null,
      });
      if (conflict) {
        return yield* Effect.fail(new Error(conflict));
      }
      const computerConflict = childComputerConflict({
        session: existing,
        runnerId: input.runnerId,
        projectId: input.projectId,
      });
      if (computerConflict) {
        return yield* Effect.fail(new Error(computerConflict));
      }
    }
    if (existing?.providerId && existing.providerId !== providerId && input.changeAgent !== true) {
      return yield* Effect.fail(
        new Error("This thread stays with its provider. Choose Change agent to switch.")
      );
    }
    if (providerKind !== "local") {
      const policy = input.orgId?.trim()
        ? yield* loadManagedDocumentDataPolicyEffect({ orgId: input.orgId, env })
        : yield* loadDocumentDataPolicyEffect({ env });
      const { aiProviderForConsoleAgent } = yield* Effect.promise(() => import("clawql-agents"));
      const threadProvider =
        providerKind === "cloud-model" && isCloudModelProviderId(providerId)
          ? providerId
          : aiProviderForConsoleAgent({
              agentId: providerId,
              localModel: false,
            });
      const destination = destinationFromAiProvider(
        threadProvider === "unknown" ? null : threadProvider
      );
      const texts = [
        ...(existing?.messages ?? []).map((message) => message.text),
        ...(existing?.activity ?? []).map((row) => `${row.title}\n${row.detail}`),
        prompt,
      ];
      if (existing?.localOnly || threadUsedLocalOnlyDocumentText({ texts, policy, destination })) {
        return yield* Effect.fail(
          new Error(
            "This thread used local-only document text. Start a new thread to use a cloud model or coding agent."
          )
        );
      }
    }
    const priorProviderId = existing?.providerId ?? null;
    const priorModelId = existing?.modelId ?? null;
    const hadConversation = Boolean(
      existing?.messages?.some((message) => message.role === "operator" || message.role === "agent")
    );
    // A coding-agent picker value is not the model the agent runs. Comparing it
    // with the model the agent reported would treat an ordinary follow-up as a switch.
    const localModelChanged =
      providerKind === "local" && priorModelId != null && priorModelId !== modelId;
    const carryContext =
      hadConversation &&
      (input.changeAgent === true ||
        (priorProviderId != null && priorProviderId !== providerId) ||
        localModelChanged);
    const localModels =
      providerKind === "coding-agent"
        ? (providers.find((row) => row.id === "local")?.models ?? [])
        : [];
    const foreignLocalModel =
      providerKind === "coding-agent" &&
      localModels.includes(modelId) &&
      !provider.models.includes(modelId);
    const cloudTypedModel =
      providerKind === "cloud-model" && provider.available && Boolean(modelId.trim());
    const modelAllowed =
      !foreignLocalModel &&
      (provider.models.includes(modelId) ||
        (existing?.providerId === provider.id && existing.modelId === modelId) ||
        cloudTypedModel);
    if (!modelAllowed) {
      return yield* Effect.fail(
        new Error(
          foreignLocalModel
            ? `${modelId} is a local model. ${provider.label} cannot run it.`
            : (provider.reason ?? "That model is not available.")
        )
      );
    }
    if (existing && input.resume !== true) {
      const continuity = yield* evaluateSessionContinuityEffect({
        session: existing,
        orgId: input.orgId,
        env,
      });
      if (continuity.needed && continuity.reason && !continuity.keepWorking) {
        if (!continuityJournalAlreadyRecorded(existing, continuity.reason)) {
          existing = appendAgentChatMessage(existing, "system", continuity.reason);
        }
        existing = {
          ...existing,
          status: "blocked",
          reason: continuity.reason,
          updatedAt: new Date().toISOString(),
        };
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, env, existing!),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      } else if (continuity.needed && continuity.keepWorking && continuity.reason) {
        if (!continuityJournalAlreadyRecorded(existing, continuity.reason)) {
          existing = appendAgentChatMessage(existing, "system", continuity.reason);
          for (const envelope of continuity.envelopes) {
            existing = applyRunnerEnvelopeToSession(existing, envelope);
          }
          yield* Effect.tryPromise({
            try: () => saveSession(input.orgId, env, existing!),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
        }
      }
      if (
        !input.resume &&
        (existing.status === "working" || existing.status === "waiting_approval")
      ) {
        const { id: sessionId } = existing;
        return yield* Effect.tryPromise({
          try: () =>
            queueAgentChatPrompt({
              orgId: input.orgId,
              env,
              sessionId,
              prompt,
              senderUserId: input.actorUserId,
              senderIsAdmin: input.isAdmin,
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }
    }

    let session =
      existing ??
      createAgentChatSession({
        title: titleFromPrompt(prompt),
        codingAgent: providerKind === "coding-agent" ? provider.label : null,
        providerId: provider.id,
        providerLabel: provider.label,
        modelId,
        repository: resolvedRepository,
        createdByUserId: input.actorUserId?.trim() || null,
        memoryEnabled: input.memoryEnabled,
      });
    if (providerKind === "coding-agent" && !session.repository && !resolvedRepository) {
      return yield* Effect.fail(
        new Error(
          "Choose a repository (owner/name) and branch before starting a coding agent. Agent Chat clones a real checkout into the session workspace."
        )
      );
    }
    if (!session.repository && resolvedRepository) {
      session = { ...session, repository: resolvedRepository };
    }
    session = {
      ...session,
      providerId: provider.id,
      providerLabel: provider.label,
      // A coding-agent follow-up with Agent default keeps the model the agent
      // already reported. A specific picker model is applied on the next ACP start.
      modelId:
        providerKind === "coding-agent" &&
        existing?.providerId === provider.id &&
        existing.modelId &&
        modelId === "Agent default"
          ? existing.modelId
          : modelId,
      codingAgent:
        providerKind === "coding-agent"
          ? provider.label
          : providerKind === "cloud-model"
            ? null
            : session.codingAgent,
      keySource: providerKind === "cloud-model" ? "org" : session.keySource,
      memoryEnabled:
        typeof input.memoryEnabled === "boolean" ? input.memoryEnabled : session.memoryEnabled,
    };
    if (!input.resume) {
      session = appendAgentChatMessage(session, "operator", prompt);
    }
    session = {
      ...session,
      workspaceLabel: session.workspaceLabel ?? sessionWorkspaceLabel(session.id),
      activity: session.activity ?? [],
      changes: session.changes ?? [],
      queued: session.queued ?? [],
    };

    const host = yield* resolveAgentChatRunnerHostEffect({
      env,
      // A local-model turn is completed by the console. Labeling it remote
      // makes a later reattach ask the runner for a session it never started.
      prefer: providerKind === "coding-agent" ? "runner" : "local_fallback",
    });
    session = withRunnerHost(session, host);

    if (!provider.available) {
      const reason = provider.reason ?? `${provider.label} is not available on this server.`;
      const wormEntryId = savedAuditId(
        yield* Effect.promise(() =>
          audit(input.orgId, input.actor, "agent_chat.unavailable", reason, "warn", env)
        )
      );
      const blocked = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(session, "system", reason),
          "status",
          "Agent unavailable",
          reason,
          {
            policyDecision: {
              outcome: "blocked",
              ruleId: AGENT_CHAT_RULE.unavailable,
            },
            wormEntryId,
          }
        ),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
        updatedAt: new Date().toISOString(),
      };
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    if (input.detach) {
      const running = {
        ...session,
        status: "working" as const,
        reason: null,
        updatedAt: new Date().toISOString(),
      };
      // Register before the journal says working. The detached resume starts
      // immediately; without this, orphanWorkingAfterRestart treats the turn
      // as a console restart and the provision error can be swallowed.
      beginLiveTurn(running.id);
      if (providerKind === "cloud-model") {
        yield* startCloudTurnSignalEffect({ orgId: input.orgId, sessionId: running.id, env });
      }
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, running),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      void Effect.runPromise(
        sendAgentChatTurnEffect({
          ...input,
          detach: false,
          resume: true,
          sessionId: running.id,
          prompt,
        })
      ).catch((cause: unknown) => {
        const reason = cause instanceof Error ? cause.message : String(cause);
        void Effect.runPromise(
          getAgentChatSessionEffect({
            id: running.id,
            orgId: input.orgId,
            env,
          })
        )
          .then(async (current) => {
            if (!current || current.status !== "working") return;
            const localFailure = current.providerId === "local";
            const wormEntryId = localFailure
              ? savedAuditId(
                  await audit(
                    input.orgId,
                    input.actor,
                    "agent_chat.local_turn_failed",
                    reason,
                    "danger",
                    env
                  )
                )
              : null;
            const noted = appendAgentChatMessage(current, "system", reason);
            const blocked = {
              ...(localFailure
                ? appendAgentChatActivity(noted, "status", "Local turn failed", reason, {
                    policyDecision: {
                      outcome: "blocked",
                      ruleId: AGENT_CHAT_RULE.localTurnFailed,
                    },
                    wormEntryId,
                  })
                : noted),
              status: "blocked" as const,
              reason,
              updatedAt: new Date().toISOString(),
            };
            return saveSession(input.orgId, env, blocked);
          })
          .catch(() => undefined)
          .finally(() => endLiveTurn(running.id));
      });
      return running;
    }

    // Local (no-agent) is a fallback after the shared workspace pipeline — not an
    // early return that skips journal fields, checkpoints, or ownership.
    const launch =
      providerKind === "coding-agent" && host.runnerKind !== "remote"
        ? ((yield* listLaunchableCodingAgentsEffect(env, input.orgId)).find(
            (agent) => agent.id === provider.id
          )?.launch ?? null)
        : null;
    if (providerKind === "coding-agent" && host.runnerKind !== "remote" && !launch) {
      const reason = `${provider.label} is not installed on this server.`;
      const wormEntryId = savedAuditId(
        yield* Effect.promise(() =>
          audit(input.orgId, input.actor, "agent_chat.unavailable", reason, "warn", env)
        )
      );
      const blocked = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(session, "system", reason),
          "status",
          "Agent unavailable",
          reason,
          {
            policyDecision: {
              outcome: "blocked",
              ruleId: AGENT_CHAT_RULE.unavailable,
            },
            wormEntryId,
          }
        ),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
        updatedAt: new Date().toISOString(),
      };
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const turnPrompt = codingAgentPromptText(session, prompt, carryContext);
    const requesterUserId = memoryRecallRequesterUserId({
      sessionOwnerUserId: session.createdByUserId,
      actorUserId: input.actorUserId,
    });
    const effectiveMemoryEnabled =
      typeof input.memoryEnabled === "boolean" ? input.memoryEnabled : session.memoryEnabled;
    const turnMemory = yield* resolveTurnMemoryContextEffect({
      orgId: input.orgId,
      userId: requesterUserId,
      sessionId: session.id,
      query: prompt,
      providerKind,
      providerId: provider.id,
      env,
      attachedNotePaths: input.attachedNotePaths,
      memoryEnabled: effectiveMemoryEnabled,
    });
    if (turnMemory.error) {
      session = appendAgentChatMessage(session, "system", turnMemory.error);
    }
    const turnDestination: BuildTurnContextInput["destination"] =
      providerKind === "cloud-model"
        ? "cloud-model"
        : providerKind === "local"
          ? "local-model"
          : "runner-agent";
    const withheldNotice =
      turnMemory.withheld > 0
        ? withheldTurnNotesNotice(turnMemory.withheld, turnDestination)
        : null;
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
    const augmentedTurnPrompt = mergeTurnContextIntoUserText(turnPrompt, turnMemory.contextText);
    session = {
      ...session,
      pendingTurnSources: turnMemory.sources.length > 0 ? [...turnMemory.sources] : null,
    };

    // Track D2: when a runner is reachable, the console is a view over it
    // for coding-agent turns. A local-model turn has no ACP session for the
    // runner to own, so it stays on the console even when a runner is up.
    if (host.runnerKind === "remote" && providerKind === "coding-agent") {
      const prepared = yield* prepareAgentChatTurnWorkspaceEffect({
        session,
        orgId: input.orgId,
        env,
        registered,
      });
      return yield* runRemoteRunnerTurnEffect({
        session: prepared.session,
        host,
        prompt: augmentedTurnPrompt,
        provider,
        modelId,
        orgId: input.orgId,
        env,
        workspaceAbs: prepared.workspace,
        sessionIfcLabels,
      });
    }

    if (providerKind === "cloud-model") {
      yield* startCloudTurnSignalEffect({ orgId: input.orgId, sessionId: session.id, env });
    }
    session = {
      ...session,
      status: "working",
      reason: null,
      codingAgent: providerKind === "coding-agent" ? provider.label : session.codingAgent,
      pendingPermission: null,
      updatedAt: new Date().toISOString(),
    };
    // Register before the thread reads as working, or a page refresh while the
    // checkout is prepared reports this turn as lost in a console restart.
    beginLiveTurn(session.id);
    const endOnFailure = <A>(effect: Effect.Effect<A, Error>): Effect.Effect<A, Error> =>
      effect.pipe(Effect.onError(() => Effect.sync(() => endLiveTurn(session.id))));
    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(endOnFailure);

    const skipHostedLocalDisk =
      (hosted && providerKind === "local") || providerKind === "cloud-model";
    const prepared = skipHostedLocalDisk
      ? { session, workspace: "" }
      : yield* prepareAgentChatTurnWorkspaceEffect({
          session,
          orgId: input.orgId,
          env,
          registered,
        }).pipe(endOnFailure);
    session = prepared.session;
    const workspace = prepared.workspace;
    const beforeCapture = skipHostedLocalDisk
      ? { files: new Map(), truncated: false, maxFiles: 0 }
      : yield* Effect.promise(() => captureWorkspaceSnapshot(workspace));
    const before = beforeCapture.files;
    // L2: when `.git` exists, capture stash/HEAD + pre-turn untracked so revert/diff
    // are not capped by the file walk.
    const gitBefore = skipHostedLocalDisk
      ? null
      : yield* Effect.promise(() => captureGitBeforeState(workspace, env));
    const beforeGitRef = gitBefore?.beforeGitRef ?? null;
    const beforeUntrackedPaths = gitBefore?.beforeUntrackedPaths ?? null;

    if (providerKind === "local") {
      const metered = yield* completeLocalAgentChatTurnEffect({
        orgId: input.orgId,
        actor: input.actor,
        actorUserId: input.actorUserId,
        env,
        session,
        provider,
        modelId,
        workspace,
        before,
        beforeCapture,
        gitBefore,
        beforeGitRef,
        beforeUntrackedPaths,
        turnContextText: turnMemory.contextText,
        turnSources: turnMemory.sources,
      });
      return yield* drainQueuedPrompt(metered, input);
    }

    if (providerKind === "cloud-model") {
      const cloud = yield* completeCloudModelAgentChatTurnEffect({
        orgId: input.orgId,
        actor: input.actor,
        env,
        session,
        provider,
        modelId,
        turnContextText: turnMemory.contextText,
        turnSources: turnMemory.sources,
      });
      return yield* drainQueuedPrompt(cloud, input);
    }

    if (providerKind !== "coding-agent" || !launch) {
      endLiveTurn(session.id);
      return yield* Effect.fail(new Error("Coding agent launch is missing after workspace setup."));
    }

    const coding = yield* runCodingAgentTurnEffect({
      orgId: input.orgId,
      actor: input.actor,
      env,
      session,
      provider,
      modelId,
      turnPrompt: augmentedTurnPrompt,
      launch,
      workspace,
      before,
      beforeCapture,
      gitBefore,
      beforeGitRef,
      beforeUntrackedPaths,
      sessionIfcLabels,
      turnSources: turnMemory.sources,
    });
    if (!coding.drain) return coding.session;
    return yield* drainQueuedPrompt(coding.session, input);
  });

export function drainQueuedPrompt(
  session: AgentChatSession,
  input: {
    readonly orgId: string;
    readonly actor: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly providerId?: string | null;
    readonly modelId?: string | null;
  }
): Effect.Effect<AgentChatSession, Error> {
  const next = session.queued?.[0];
  if (!next || session.status === "working" || session.status === "waiting_approval") {
    return Effect.succeed(session);
  }
  return Effect.gen(function* () {
    const cleared = { ...session, queued: session.queued.slice(1) };
    const senderIsAdmin =
      next.senderIsAdmin === true
        ? yield* isStillOrgAdminEffect({
            orgId: input.orgId,
            userId: next.senderUserId,
            env: input.env,
          })
        : undefined;
    yield* Effect.promise(() => saveSession(input.orgId, input.env ?? process.env, cleared, true));
    return yield* sendAgentChatTurnEffect({
      prompt: next.text,
      sessionId: session.id,
      providerId: session.providerId ?? input.providerId,
      modelId: session.modelId ?? input.modelId,
      orgId: input.orgId,
      actor: input.actor,
      actorUserId: next.senderUserId?.trim() || null,
      ...(senderIsAdmin === undefined ? {} : { isAdmin: senderIsAdmin }),
      runnerId: session.runnerId,
      projectId: session.projectId,
      env: input.env,
    }).pipe(
      Effect.catch((error) =>
        Effect.promise(async () => {
          endLiveTurn(session.id);
          const current =
            (await Effect.runPromise(
              getAgentChatSessionEffect({
                id: session.id,
                orgId: input.orgId,
                env: input.env,
              })
            )) ?? cleared;
          const reason = `Queued message did not start: ${error.message}`;
          const noted = appendAgentChatMessage(current, "system", reason);
          // The failed send may already have saved `working`. Leaving that
          // status with no live turn strands the thread until orphan reconcile.
          const next =
            current.status === "working" || current.status === "waiting_approval"
              ? {
                  ...noted,
                  status: "blocked" as const,
                  reason,
                  pendingPermission: null,
                  updatedAt: new Date().toISOString(),
                }
              : noted;
          return saveSession(input.orgId, input.env ?? process.env, next);
        })
      )
    );
  });
}
