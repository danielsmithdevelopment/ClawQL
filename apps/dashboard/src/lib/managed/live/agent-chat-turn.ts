/**
 * Cloud Agent Chat turn.
 * Starts the chosen coding agent over its official ACP command when it can be launched.
 * Missing CLIs and failed turns stay blocked with the agent's reason. No made-up reply.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import {
  AgentClientProtocol,
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  applyAcpSessionModelEffect,
  makeAgentClientProtocolLayer,
  type AcpPermissionOutcome,
  type SessionEnvelope,
} from "clawql-agents";
import { readableErrorText } from "clawql-core";
import { Effect } from "effect";

import { threadTitleFromPrompt } from "@/lib/managed/agent-chat-thread-title";
import { listAgentChatRegisteredAcpAgentsEffect } from "@/lib/managed/live/agent-chat-acp-hatch";
import {
  listOfficialCodingAgentsEffect,
  type AgentLaunch,
} from "@/lib/managed/live/agent-chat-inventory";
import {
  modelsFromConfig,
  readProviderModels,
  rememberProviderModels,
} from "@/lib/managed/live/agent-chat-models";
import {
  attachLiveCancel,
  beginLiveTurn,
  endLiveTurn,
  hasLiveTurn,
  liveTurnStopped,
  requestLiveStop,
} from "@/lib/managed/live/agent-chat-runtime";
import {
  assertSessionWorkspaceEffect,
  sessionWorkspaceLabel,
} from "@/lib/managed/live/agent-chat-workspace-invariant";
import { persistAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { persistAgentChatTipSnapshotEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import {
  anchorGitCheckpointRef,
  captureGitBeforeState,
  diffTurnWorkspace,
  GIT_DIFF_MAX_CHANGES,
} from "@/lib/managed/live/agent-chat-git-checkpoint";
import {
  captureWorkspaceSnapshot,
  serializeWorkspaceSnapshot,
  snapshotWorkspace,
  WORKSPACE_DIFF_MAX_CHANGES,
  type WorkspaceSnapshot,
} from "@/lib/managed/live/agent-chat-workspace";
import {
  completeLocalChat,
  probeLocalModelProviderEffect,
  resolvedLocalModelBaseUrl,
  type AgentChatProvider,
} from "@/lib/managed/live/agent-chat-local";
import {
  meshLocalHandoffIfVerifiedEffect,
  rememberBrowserLocalComplete,
  takeBrowserLocalComplete,
} from "@/lib/managed/live/agent-chat-browser-local";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  credentialSourceReason,
  isSelfAuthenticatingAgent,
  orgVaultGateBlocks,
  requireOrgVaultFromEnv,
  resolveAgentChatModelSecretsEffect,
} from "@/lib/managed/live/agent-chat-model-secrets";
import { piChatModels, piLaunchEnv } from "@/lib/managed/live/agent-chat-pi";
import { loadStoredSettingsEffect } from "@/lib/managed/live/settings-save";
import {
  isHighTierAgentChatPermission,
  permissionArgumentDigest,
  permissionTimeoutMs,
  resolveAgentPermission,
  waitForAgentPermission,
} from "@/lib/managed/live/agent-chat-permissions";
import {
  executeOpenAgentChatPullRequestEffect,
  parseOpenPullRequestArgs,
} from "@/lib/managed/live/agent-chat-pr";
import {
  notifyAgentChatParkedEffect,
  notifyAgentChatTurnCompleteEffect,
} from "@/lib/managed/live/agent-chat-push";
import {
  continuityJournalAlreadyRecorded,
  evaluateSessionContinuityEffect,
} from "@/lib/managed/live/agent-chat-continuity";
import {
  AGENT_CHAT_RULE,
  policyDecisionForAcpActivity,
  taintLabelsForActivity,
} from "@/lib/managed/live/agent-chat-governance";
import {
  gatewayTaintLabelsFromText,
  mcpInjectionForCodingAgent,
  policyDecisionForAcpToolActivity,
  publicMcpInjectionNote,
  resolveAgentChatMcpInjectionEffect,
} from "@/lib/managed/live/agent-chat-mcp-inject";
import {
  mergeProjectMcpInjection,
  resolveProjectTurnAttachmentsEffect,
  type AgentChatResolvedProjectTurn,
} from "@/lib/managed/live/agent-chat-project-mcp";
import { recordAgentChatUsage } from "@/lib/managed/live/agent-chat-usage";

async function recordAgentChatUsageOrNote(input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatSession> {
  try {
    await recordAgentChatUsage({
      orgId: input.orgId,
      sessionId: input.session.id,
      env: input.env,
    });
    return input.session;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const noted = {
      ...appendAgentChatActivity(
        input.session,
        "status",
        "Usage not recorded",
        `Agent Chat usage was not recorded: ${reason}`
      ),
      updatedAt: new Date().toISOString(),
    };
    return saveSession(input.orgId, input.env ?? process.env, noted);
  }
}
import {
  attachConsoleRunnerSessionEffect,
  postConsoleRunnerEnvelopeEffect,
  postRemoteRunnerControlEffect,
  resolveAgentChatRunnerHostEffect,
  type AgentChatRunnerHostBinding,
} from "@/lib/managed/live/agent-chat-runner-host";
import {
  deriveHttpsCloneUrl,
  normalizeRepositoryInput,
  provisionAgentChatWorkspaceEffect,
  type AgentChatRepositoryBinding,
  type AgentChatRepositoryInput,
} from "@/lib/managed/live/agent-chat-provision";
import { ensureAndMaterializeAgentChatRepositoryEffect } from "@/lib/managed/live/agent-chat-repo-materialize";
import { includeSkipNote } from "@/lib/managed/live/agent-chat-worktree-include";
import { runRecordedCommand } from "@/lib/managed/live/agent-chat-command-result";
import { resolveAgentChatRepoBaseDirEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import {
  findAgentChatRegisteredRepositoryByFullNameEffect,
  getAgentChatRegisteredRepositoryEffect,
  type AgentChatRegisteredRepository,
} from "@/lib/managed/live/agent-chat-repository-registry";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  normalizeAgentChatChange,
  replaceAgentChatSession,
  type AgentChatChange,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  childRepositoryConflict,
  surfaceChildApprovalOnParentEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
const PROMPT_LIMIT = 8_000;

export function agentErrorMessage(error: unknown): string {
  return readableErrorText(error, "The coding agent stopped without an error message.");
}

function envKeyPresent(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  return names.some((name) => Boolean(env[name]?.trim()));
}

function apiKeyAuthMethod(
  methods: readonly { readonly id?: string }[],
  env: NodeJS.ProcessEnv
): string | null {
  const ids = new Set(methods.map((method) => method.id).filter((id): id is string => Boolean(id)));
  if (ids.has("api-key") && envKeyPresent(env, ["CODEX_API_KEY", "OPENAI_API_KEY"])) {
    return "api-key";
  }
  if (ids.has("gemini-api-key") && envKeyPresent(env, ["GEMINI_API_KEY", "GOOGLE_API_KEY"])) {
    return "gemini-api-key";
  }
  if (ids.has("cursor_login")) return "cursor_login";
  return null;
}

function modelFromConfig(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  for (const option of configOptions) {
    if (!option || typeof option !== "object") continue;
    const row = option as { id?: unknown; category?: unknown; currentValue?: unknown };
    if (row.id === "model" || row.category === "model") {
      return typeof row.currentValue === "string" && row.currentValue.trim()
        ? row.currentValue.trim()
        : null;
    }
  }
  return null;
}

export function visibleAgentReply(text: string, providerId: string): string {
  const trimmed = text.trim();
  if (providerId !== "pi") return trimmed;
  return trimmed.replace(/^pi v\d+(?:\.\d+)*\s*\n---\s*\n?/, "").trim();
}

function titleFromPrompt(prompt: string): string {
  return threadTitleFromPrompt(prompt);
}

function journalProjectTurnAttachments(
  session: AgentChatSession,
  project: AgentChatResolvedProjectTurn
): AgentChatSession {
  let next = session;
  for (const note of project.customerNotes) {
    next = appendAgentChatActivity(next, "status", "Customer MCP attached", note);
  }
  for (const note of project.skillNotes) {
    next = appendAgentChatActivity(next, "status", "Project skills attached", note);
  }
  return next;
}

function withRunnerHost(
  session: AgentChatSession,
  host: AgentChatRunnerHostBinding
): AgentChatSession {
  return {
    ...session,
    runnerKind: host.runnerKind,
    hostLabel: host.hostLabel,
  };
}

function applyRunnerEnvelopeToSession(
  session: AgentChatSession,
  envelope: SessionEnvelope
): AgentChatSession {
  if (envelope.direction !== "runner_to_console") return session;
  const event = envelope.event;
  switch (event.type) {
    case "session.started":
      return {
        ...session,
        runnerKind: event.runnerKind,
        hostLabel: event.hostLabel,
        codingAgent: event.codingAgent ?? session.codingAgent,
        workspaceLabel: session.workspaceLabel ?? event.workspaceRoot,
        updatedAt: envelope.at,
      };
    case "session.status":
      return {
        ...session,
        status: event.status,
        reason: event.reason,
        updatedAt: envelope.at,
      };
    case "message.append":
      return {
        ...appendAgentChatMessage(session, event.role, event.text),
        updatedAt: envelope.at,
      };
    case "activity.append":
      return {
        ...appendAgentChatActivity(session, event.kind, event.title, event.detail, {
          policyDecision: event.policyDecision,
          taintLabels: event.taintLabels,
          wormEntryId: event.wormEntryId,
          checkpointRef: event.checkpointRef,
        }),
        updatedAt: envelope.at,
      };
    case "change.upsert": {
      // Protocol v1 carries path/status/diff only; C2 fields default via normalize.
      const nextChange = normalizeAgentChatChange({
        path: event.path,
        status: event.status,
        diff: event.diff,
        authoredBy: "agent",
      });
      const without = (session.changes ?? []).filter((row) => row.path !== event.path);
      return {
        ...session,
        changes: [...without, nextChange],
        updatedAt: envelope.at,
      };
    }
    case "permission.request":
      return {
        ...session,
        status: "waiting_approval",
        pendingPermission: {
          id: event.permissionId,
          prompt: event.prompt,
          createdAt: envelope.at,
          argumentDigest: event.argumentDigest,
          wormEntryId: event.wormEntryId,
          argumentsJson: null,
          decision: null,
          decidedBy: null,
          decidedAt: null,
        },
        updatedAt: envelope.at,
      };
    case "session.error":
      return {
        ...appendAgentChatActivity(
          appendAgentChatMessage(session, "system", event.message),
          "status",
          "Turn blocked",
          event.message,
          {
            policyDecision: { outcome: "blocked", ruleId: AGENT_CHAT_RULE.turnBlocked },
          }
        ),
        status: "blocked",
        reason: event.message,
        updatedAt: envelope.at,
      };
    case "session.heartbeat":
      return session;
    default:
      return session;
  }
}

const prepareAgentChatTurnWorkspaceEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId?: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly registered: AgentChatRegisteredRepository | null;
}): Effect.Effect<{ readonly session: AgentChatSession; readonly workspace: string }, Error> =>
  Effect.gen(function* () {
    let session = input.session;
    const confirmed = yield* assertSessionWorkspaceEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
      workspaceLabel: session.workspaceLabel,
      createIfMissing: true,
    });
    const workspace = confirmed.workspaceAbs;
    session = {
      ...session,
      workspaceLabel: confirmed.label,
    };
    if (session.repository) {
      let provisioned: AgentChatRepositoryBinding;
      const registryId = session.repository.repositoryId?.trim() || input.registered?.id || null;
      const registeredForProvision =
        registryId != null
          ? (input.registered ??
            (yield* getAgentChatRegisteredRepositoryEffect({
              orgId: input.orgId,
              repositoryId: registryId,
              env: input.env,
            })))
          : null;
      if (registeredForProvision) {
        const materialized = yield* ensureAndMaterializeAgentChatRepositoryEffect({
          orgId: input.orgId ?? "",
          registered: registeredForProvision,
          workspace,
          ref: session.repository.ref,
          env: input.env,
          cloneUrlOverride: session.repository.cloneUrl,
        });
        provisioned = materialized.repository;
        if (materialized.includedPaths.length > 0) {
          session = appendAgentChatActivity(
            session,
            "status",
            "Copied local files into the workspace",
            `Copied ${materialized.includedPaths.join(", ")} from the org base. These files can contain secrets, and the agent can read them.`
          );
        }
        const skippedNote = includeSkipNote(materialized.skippedIncludePaths);
        if (skippedNote) {
          session = appendAgentChatActivity(
            session,
            "status",
            "Include path skipped",
            `Skipped include paths: ${skippedNote}. Nothing was copied for those paths.`
          );
        }
      } else {
        const legacy = yield* provisionAgentChatWorkspaceEffect({
          workspace,
          repository: session.repository,
          env: input.env,
        });
        provisioned = {
          ...legacy,
          materialization: "clone",
          repositoryId: null,
          baseHeadSha: null,
        };
      }
      const strategyNote = provisioned.materialization ? ` · ${provisioned.materialization}` : "";
      session = {
        ...appendAgentChatActivity(
          session,
          "status",
          "Repository ready",
          `${provisioned.fullName}@${provisioned.ref}${
            provisioned.headSha ? ` (${provisioned.headSha.slice(0, 7)})` : ""
          }${strategyNote}${provisioned.refreshNote ? ` — ${provisioned.refreshNote}` : ""}`
        ),
        repository: {
          ...provisioned,
          cloneUrl: deriveHttpsCloneUrl(provisioned.owner, provisioned.name, input.env),
        },
      };
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, session),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const setupCommand = registeredForProvision?.setupCommand?.trim() ?? "";
      const alreadySetup =
        session.lastCommandResult?.kind === "setup" && session.lastCommandResult.passed;
      if (setupCommand && !alreadySetup && registeredForProvision) {
        const setupCwd =
          provisioned.materialization === "cow"
            ? yield* resolveAgentChatRepoBaseDirEffect({
                orgId: input.orgId ?? "",
                repositoryId: registeredForProvision.id,
                env: input.env,
              })
            : workspace;
        const setupResult = yield* Effect.tryPromise({
          try: () =>
            runRecordedCommand({
              cwd: setupCwd,
              command: setupCommand,
              sessionId: session.id,
              orgId: input.orgId ?? "",
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        session = {
          ...appendAgentChatActivity(
            session,
            "status",
            setupResult.passed ? "Setup passed" : "Setup failed",
            `${setupCommand} exited ${setupResult.exitCode ?? "without a status"}`
          ),
          lastCommandResult: { ...setupResult, kind: "setup" },
        };
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, input.env, session),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }
    }
    return { session, workspace };
  });

const runRemoteRunnerTurnEffect = (input: {
  readonly session: AgentChatSession;
  readonly host: AgentChatRunnerHostBinding;
  readonly prompt: string;
  readonly provider: AgentChatProvider;
  readonly modelId: string;
  readonly orgId?: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceAbs: string;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const baseUrl = input.host.runnerBaseUrl;
    if (!baseUrl) {
      return yield* Effect.fail(new Error("Remote runner URL missing after probe"));
    }
    // Same-process list/send must not treat a remote working turn as a restart.
    beginLiveTurn(input.session.id);
    let session = withRunnerHost(
      {
        ...input.session,
        status: "working",
        reason: null,
        updatedAt: new Date().toISOString(),
      },
      input.host
    );
    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, input.env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const at = new Date().toISOString();
    const orgId = input.orgId?.trim() || "";
    const requireOrgVault = orgId
      ? yield* loadRequireOrgVaultEffect({ orgId, env: input.env })
      : requireOrgVaultFromEnv(input.env);
    const secrets = orgId
      ? yield* resolveAgentChatModelSecretsEffect({
          orgId,
          env: input.env,
          providerId: input.provider.id,
          requireOrgVault,
        })
      : null;
    if (
      secrets &&
      orgVaultGateBlocks({
        requireOrgVault: secrets.requireOrgVault,
        providerId: input.provider.id,
        credentialSource: secrets.credentialSource,
      })
    ) {
      return yield* Effect.fail(
        new Error(
          credentialSourceReason(secrets.credentialSource, {
            requireOrgVault: true,
            refusedHostEnv: secrets.refusedHostEnv,
          }) ?? "Credentials: org vault required — add keys in Provider secrets / Connections"
        )
      );
    }
    const gatewayInjection = yield* resolveAgentChatMcpInjectionEffect({
      orgId: orgId || input.orgId || "",
      sessionId: session.id,
      actorSub: undefined,
      env: input.env,
    });
    const remoteWorkspace = yield* assertSessionWorkspaceEffect({
      orgId: orgId || input.orgId || "",
      sessionId: session.id,
      env: input.env,
      workspaceLabel: session.workspaceLabel,
      createIfMissing: true,
    });
    const projectTurn = yield* resolveProjectTurnAttachmentsEffect({
      orgId: orgId || input.orgId || "",
      repositoryId: session.repository?.repositoryId,
      fullName: session.repository?.fullName,
      workspaceAbs: remoteWorkspace.workspaceAbs,
      env: input.env,
    });
    const mcpInjection = mcpInjectionForCodingAgent(
      input.provider.id,
      mergeProjectMcpInjection(gatewayInjection, projectTurn)
    );
    const startEnvelope: SessionEnvelope = {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: session.id,
      seq: 1,
      at,
      event: {
        type: "session.start",
        orgId: orgId || input.orgId || "",
        workspaceRoot: input.workspaceAbs,
        codingAgent: input.provider.kind === "coding-agent" ? input.provider.id : null,
        modelId: input.modelId,
        hostPreference: "runner",
        repository: session.repository
          ? {
              fullName: session.repository.fullName,
              cloneUrl: session.repository.cloneUrl,
              ref: session.repository.ref,
            }
          : null,
        // ADR 0022: opaque refs only — never raw host/org secret values.
        ...(secrets && secrets.modelSecretRefs.length > 0
          ? { modelSecretRefs: [...secrets.modelSecretRefs] }
          : {}),
        ...(mcpInjection.servers.length > 0 ? { mcpServers: [...mcpInjection.servers] } : {}),
        ...(projectTurn.additionalDirectories.length > 0
          ? { additionalDirectories: [...projectTurn.additionalDirectories] }
          : {}),
      },
    };
    const beforeCapture = yield* Effect.promise(() => captureWorkspaceSnapshot(input.workspaceAbs));
    const before = beforeCapture.files;
    const gitBefore = yield* Effect.promise(() =>
      captureGitBeforeState(input.workspaceAbs, input.env)
    );
    const beforeGitRef = gitBefore?.beforeGitRef ?? null;
    const beforeUntrackedPaths = gitBefore?.beforeUntrackedPaths ?? null;

    const started = yield* postConsoleRunnerEnvelopeEffect({
      baseUrl,
      orgId: orgId || input.orgId || "",
      envelope: startEnvelope,
      env: input.env,
    });
    for (const envelope of started) {
      session = applyRunnerEnvelopeToSession(session, envelope);
    }
    if (session.runnerKind !== "remote") {
      return yield* Effect.fail(
        new Error("Runner did not confirm remote session.started; refusing local duplicate.")
      );
    }
    session = appendAgentChatActivity(
      session,
      "status",
      mcpInjection.attached ? "ClawQL MCP attached" : "ClawQL MCP skipped",
      publicMcpInjectionNote(mcpInjection)
    );
    session = journalProjectTurnAttachments(session, projectTurn);
    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, input.env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const promptEnvelope: SessionEnvelope = {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: session.id,
      seq: 2,
      at: new Date().toISOString(),
      event: {
        type: "session.prompt",
        text: input.prompt,
        queued: false,
      },
    };
    const replies = yield* postConsoleRunnerEnvelopeEffect({
      baseUrl,
      orgId: orgId || input.orgId || "",
      envelope: promptEnvelope,
      env: input.env,
    });
    for (const envelope of replies) {
      session = applyRunnerEnvelopeToSession(session, envelope);
    }
    if (session.status === "working") {
      session = {
        ...session,
        status: "idle",
        reason: null,
        updatedAt: new Date().toISOString(),
      };
    }
    const afterCapture = yield* Effect.promise(() => captureWorkspaceSnapshot(input.workspaceAbs));
    const after = afterCapture.files;
    const diff = yield* Effect.promise(() =>
      diffTurnWorkspace({
        workspace: input.workspaceAbs,
        before,
        after,
        beforeGitRef,
        beforeUntrackedPaths,
        beforeUntrackedHashes: gitBefore?.beforeUntrackedHashes ?? null,
        env: input.env,
        authoredBy: "agent",
      })
    );
    const checkpointed = input.orgId
      ? yield* attachTurnCheckpointEffect({
          orgId: input.orgId,
          env: input.env,
          session,
          changes: diff.changes,
          changesTruncated: diff.truncated,
          beforeSnapshot: before,
          beforeGitRef,
          beforeUntrackedPaths,
          beforeFilesTruncated: beforeCapture.truncated,
          afterSnapshot: after,
          workspace: input.workspaceAbs,
          diffSource: diff.source,
          diffFallbackNote: diff.fallbackNote,
        })
      : session;
    const saved = yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, input.env, checkpointed),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (input.orgId) {
      const metered = yield* Effect.promise(() =>
        recordAgentChatUsageOrNote({
          orgId: input.orgId!,
          session: saved,
          env: input.env,
        })
      );
      notifyTurnCompleteIfEnabled({
        orgId: input.orgId,
        session: metered,
        env: input.env,
      });
      return metered;
    }
    return saved;
  }).pipe(Effect.ensuring(Effect.sync(() => endLiveTurn(input.session.id))));

function permissionPrompt(params: Record<string, unknown> | undefined): string {
  if (!params) return "The coding agent asked for permission.";
  const tool = params.toolCall ?? params.tool ?? params.title ?? params.reason;
  if (typeof tool === "string" && tool.trim()) return tool.trim();
  if (tool && typeof tool === "object" && "title" in tool) {
    const title = (tool as { title?: unknown }).title;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  return "The coding agent asked for permission.";
}

async function saveSession(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv,
  session: AgentChatSession,
  replaceQueue = false
): Promise<AgentChatSession> {
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === session.id);
        const seen = new Set((current?.messages ?? []).map((message) => message.id));
        const messages = [
          ...(current?.messages ?? []),
          ...session.messages.filter((message) => !seen.has(message.id)),
        ];
        const queued =
          !replaceQueue && (session.queued?.length ?? 0) === 0 && (current?.queued?.length ?? 0) > 0
            ? (current?.queued ?? [])
            : (session.queued ?? []);
        const activity =
          (session.activity?.length ?? 0) >= (current?.activity?.length ?? 0)
            ? (session.activity ?? current?.activity ?? [])
            : (current?.activity ?? []);
        const changes =
          (session.changes?.length ?? 0) >= (current?.changes?.length ?? 0)
            ? (session.changes ?? current?.changes ?? [])
            : (current?.changes ?? []);
        const next = current ? { ...session, messages, queued, activity, changes } : session;
        return {
          sessions: replaceAgentChatSession(sessions, next),
          result: next,
        };
      },
    })
  );
}

async function audit(
  orgId: string,
  actor: string,
  action: string,
  outcome: string,
  tone: "ok" | "warn" | "danger",
  env?: NodeJS.ProcessEnv
): Promise<string | null> {
  try {
    const row = await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        entry: {
          id: `aud_${randomBytes(8).toString("hex")}`,
          orgId,
          time: clockTime(),
          actor,
          action,
          outcome,
          tone,
        },
        env,
      })
    );
    return row.id.trim() ? row.id : null;
  } catch {
    return null;
  }
}

const loadRequireOrgVaultEffect = (input: {
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, never> =>
  Effect.gen(function* () {
    if (requireOrgVaultFromEnv(input.env)) return true;
    const stored = yield* loadStoredSettingsEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    return stored?.agentChatRequireOrgVaultCredentials === true;
  });

type LaunchableCodingAgent = {
  readonly id: string;
  readonly label: string;
  readonly launch: AgentLaunch | null;
  readonly registered: boolean;
};

const listLaunchableCodingAgentsEffect = (
  env: NodeJS.ProcessEnv,
  orgId?: string | null
): Effect.Effect<readonly LaunchableCodingAgent[], Error> =>
  Effect.gen(function* () {
    const official = yield* listOfficialCodingAgentsEffect(env);
    const registered = orgId ? yield* listAgentChatRegisteredAcpAgentsEffect({ orgId, env }) : [];
    return [
      ...official.map((agent) => ({
        id: agent.id,
        label: agent.label,
        launch: agent.launch,
        registered: false,
      })),
      ...registered.map((agent) => ({
        id: agent.id,
        label: agent.name,
        launch: agent.launch,
        registered: true,
      })),
    ];
  });

export const listAgentChatProvidersEffect = (
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null
): Effect.Effect<readonly AgentChatProvider[], Error> =>
  Effect.gen(function* () {
    const local = yield* probeLocalModelProviderEffect(env, orgId);
    const agents = yield* listLaunchableCodingAgentsEffect(env, orgId);
    const requireOrgVault = orgId
      ? yield* loadRequireOrgVaultEffect({ orgId, env })
      : requireOrgVaultFromEnv(env);
    const coding: AgentChatProvider[] = [];
    for (const agent of agents) {
      const ready = agent.launch !== null;
      let models: readonly string[] = ready ? ["Agent default"] : [];
      if (agent.id === "pi" && ready) {
        models = yield* Effect.promise(() => piChatModels({ env, local }));
      } else if (ready && orgId) {
        const remembered = yield* Effect.promise(() => readProviderModels(orgId, agent.id, env));
        if (remembered.length > 0) {
          models = ["Agent default", ...remembered.filter((model) => model !== "Agent default")];
        }
      }
      const secrets = orgId
        ? yield* resolveAgentChatModelSecretsEffect({
            orgId,
            env,
            providerId: agent.id,
            requireOrgVault,
          })
        : null;
      const credentialSource = secrets?.credentialSource ?? "none";
      const credentialReason = ready
        ? credentialSourceReason(credentialSource, {
            requireOrgVault: secrets?.requireOrgVault,
            refusedHostEnv: secrets?.refusedHostEnv,
            selfAuthenticating: isSelfAuthenticatingAgent(agent.id),
          })
        : null;
      const installReason = ready ? null : `${agent.label} is not installed on this server.`;
      // Default-deny: with the org setting on, a key-based provider needs a vault
      // binding. Missing keys and uncatalogued agents stay unavailable.
      const vaultBlocked = Boolean(
        secrets &&
        orgVaultGateBlocks({
          requireOrgVault: secrets.requireOrgVault,
          providerId: agent.id,
          credentialSource,
        })
      );
      coding.push({
        id: agent.id,
        label: agent.label,
        kind: "coding-agent",
        available: ready && !vaultBlocked,
        // Official missing CLIs keep Agent default so a send can journal the
        // install reason (ADR 0020). A registered agent is selectable only
        // when its command is on PATH.
        models: ready ? models : agent.registered ? [] : ["Agent default"],
        reason: installReason ?? credentialReason,
        credentialSource: ready && !vaultBlocked ? credentialSource : "none",
        // Loopback local endpoint may back this ACP agent (OPENAI_BASE_URL extras).
        baseUrl: resolvedLocalModelBaseUrl(env),
      });
    }
    // Local provider stays for no-agent fallback only — not a bypass of the pipeline.
    return [local, ...coding];
  });

function historyForLocal(
  session: AgentChatSession
): { role: "user" | "assistant"; content: string }[] {
  return session.messages
    .filter((message) => message.role === "operator" || message.role === "agent")
    .map((message) => ({
      role: message.role === "operator" ? ("user" as const) : ("assistant" as const),
      content: message.text,
    }));
}

/** Prior operator/agent lines, excluding the current operator prompt when it is already stored. */
function priorConversationLines(session: AgentChatSession, currentPrompt: string): string[] {
  const rows = session.messages
    .filter((message) => message.role === "operator" || message.role === "agent")
    .map((message) => ({
      role: message.role,
      text: message.text,
    }));
  const last = rows[rows.length - 1];
  if (last?.role === "operator" && last.text === currentPrompt) {
    rows.pop();
  }
  return rows.map((row) =>
    row.role === "operator" ? `User: ${row.text}` : `Assistant: ${row.text}`
  );
}

/**
 * After a provider or model change, the next coding-agent prompt must include
 * the thread so far. Same-provider follow-ups keep the latest user message.
 */
function codingAgentPromptText(
  session: AgentChatSession,
  currentPrompt: string,
  carryContext: boolean
): string {
  if (!carryContext) return currentPrompt;
  const prior = priorConversationLines(session, currentPrompt);
  if (prior.length === 0) return currentPrompt;
  return [
    "Prior conversation in this thread:",
    ...prior,
    "",
    "Current message:",
    currentPrompt,
  ].join("\n");
}

export const sendAgentChatTurnEffect = (input: {
  readonly prompt: string;
  readonly sessionId?: string | null;
  readonly providerId?: string | null;
  readonly modelId?: string | null;
  readonly orgId: string;
  readonly actor: string;
  /** Console user id for ownership on new threads. */
  readonly actorUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly detach?: boolean;
  readonly changeAgent?: boolean;
  readonly resume?: boolean;
  /** ADR 0021: repository to clone for a new coding-agent thread. */
  readonly repository?: AgentChatRepositoryInput | null;
  /** ADR 0023: prefer a registered org repository when set. */
  readonly repositoryId?: string | null;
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
    const providers = yield* listAgentChatProvidersEffect(env, input.orgId);
    const provider = providers.find((row) => row.id === providerId);
    if (!provider) {
      return yield* Effect.fail(new Error("Unknown provider"));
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
    if (existing) {
      const conflict = childRepositoryConflict({
        session: existing,
        repositoryId,
        requestedFullName: requestedRepository?.fullName ?? null,
      });
      if (conflict) {
        return yield* Effect.fail(new Error(conflict));
      }
    }
    if (existing?.providerId && existing.providerId !== providerId && input.changeAgent !== true) {
      return yield* Effect.fail(
        new Error("This thread stays with its provider. Choose Change agent to switch.")
      );
    }
    const priorProviderId = existing?.providerId ?? null;
    const priorModelId = existing?.modelId ?? null;
    const hadConversation = Boolean(
      existing?.messages?.some((message) => message.role === "operator" || message.role === "agent")
    );
    // A coding-agent picker value is not the model the agent runs. Comparing it
    // with the model the agent reported would treat an ordinary follow-up as a switch.
    const localModelChanged =
      provider.kind === "local" && priorModelId != null && priorModelId !== modelId;
    const carryContext =
      hadConversation &&
      (input.changeAgent === true ||
        (priorProviderId != null && priorProviderId !== providerId) ||
        localModelChanged);
    const localModels =
      provider.kind === "coding-agent"
        ? (providers.find((row) => row.id === "local")?.models ?? [])
        : [];
    const foreignLocalModel =
      provider.kind === "coding-agent" &&
      localModels.includes(modelId) &&
      !provider.models.includes(modelId);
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
        const queued = {
          ...existing,
          queued: [
            ...(existing.queued ?? []),
            {
              id: `q_${Date.now().toString(16)}`,
              text: prompt,
              at: new Date().toISOString(),
            },
          ],
          updatedAt: new Date().toISOString(),
        };
        return yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, env, queued),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }
    }

    let session =
      existing ??
      createAgentChatSession({
        title: titleFromPrompt(prompt),
        codingAgent: provider.kind === "coding-agent" ? provider.label : null,
        providerId: provider.id,
        providerLabel: provider.label,
        modelId,
        repository: resolvedRepository,
        createdByUserId: input.actorUserId?.trim() || null,
      });
    if (provider.kind === "coding-agent" && !session.repository && !resolvedRepository) {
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
        provider.kind === "coding-agent" &&
        existing?.providerId === provider.id &&
        existing.modelId &&
        modelId === "Agent default"
          ? existing.modelId
          : modelId,
      codingAgent: provider.kind === "coding-agent" ? provider.label : session.codingAgent,
    };
    if (!input.resume) {
      session = appendAgentChatMessage(session, "operator", prompt);
    }
    const turnPrompt = codingAgentPromptText(session, prompt, carryContext);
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
      prefer: provider.kind === "local" ? "local_fallback" : "runner",
    });
    session = withRunnerHost(session, host);

    if (!provider.available) {
      const reason = provider.reason ?? `${provider.label} is not available on this server.`;
      const wormEntryId = yield* Effect.promise(() =>
        audit(input.orgId, input.actor, "agent_chat.unavailable", reason, "warn")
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
              ? await audit(
                  input.orgId,
                  input.actor,
                  "agent_chat.local_turn_failed",
                  reason,
                  "danger",
                  env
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

    // Track D2: when a runner is reachable, the console is a view over it
    // for coding-agent turns. A local-model turn has no ACP session for the
    // runner to own, so it stays on the console even when a runner is up.
    if (host.runnerKind === "remote" && provider.kind !== "local") {
      const prepared = yield* prepareAgentChatTurnWorkspaceEffect({
        session,
        orgId: input.orgId,
        env,
        registered,
      });
      return yield* runRemoteRunnerTurnEffect({
        session: prepared.session,
        host,
        prompt: turnPrompt,
        provider,
        modelId,
        orgId: input.orgId,
        env,
        workspaceAbs: prepared.workspace,
      });
    }

    // Local (no-agent) is a fallback after the shared workspace pipeline — not an
    // early return that skips journal fields, checkpoints, or ownership.
    const agents = yield* listLaunchableCodingAgentsEffect(env, input.orgId);
    const launch =
      provider.kind === "coding-agent"
        ? (agents.find((agent) => agent.id === provider.id)?.launch ?? null)
        : null;
    if (provider.kind === "coding-agent" && !launch) {
      const reason = `${provider.label} is not installed on this server.`;
      const wormEntryId = yield* Effect.promise(() =>
        audit(input.orgId, input.actor, "agent_chat.unavailable", reason, "warn", env)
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

    session = {
      ...session,
      status: "working",
      reason: null,
      codingAgent: provider.kind === "coding-agent" ? provider.label : session.codingAgent,
      pendingPermission: null,
      updatedAt: new Date().toISOString(),
    };
    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const prepared = yield* prepareAgentChatTurnWorkspaceEffect({
      session,
      orgId: input.orgId,
      env,
      registered,
    });
    session = prepared.session;
    const workspace = prepared.workspace;
    const beforeCapture = yield* Effect.promise(() => captureWorkspaceSnapshot(workspace));
    const before = beforeCapture.files;
    // L2: when `.git` exists, capture stash/HEAD + pre-turn untracked so revert/diff
    // are not capped by the file walk.
    const gitBefore = yield* Effect.promise(() => captureGitBeforeState(workspace, env));
    const beforeGitRef = gitBefore?.beforeGitRef ?? null;
    const beforeUntrackedPaths = gitBefore?.beforeUntrackedPaths ?? null;
    beginLiveTurn(session.id);

    if (provider.kind === "local") {
      try {
        const messages = historyForLocal(session);
        const meshHandoff = yield* meshLocalHandoffIfVerifiedEffect({
          orgId: input.orgId,
          model: modelId,
          messages,
          env,
        });
        if (meshHandoff) {
          rememberBrowserLocalComplete(session.id, meshHandoff);
          const waiting = {
            ...appendAgentChatActivity(
              session,
              "status",
              "Waiting for this browser to complete the local turn",
              "The hosted console does not fetch a private tailnet name."
            ),
            status: "working" as const,
            reason: null,
            updatedAt: new Date().toISOString(),
          };
          const saved = yield* Effect.tryPromise({
            try: () => saveSession(input.orgId, env, waiting),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          return saved;
        }
        const reply = yield* Effect.tryPromise({
          try: () =>
            completeLocalChat({
              model: modelId,
              messages,
              env,
              orgId: input.orgId,
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        const wormEntryId = yield* Effect.promise(() =>
          audit(
            input.orgId,
            input.actor,
            "agent_chat.local_turn",
            `${provider.label} · ${modelId}`,
            "ok",
            env
          )
        );
        const afterCapture = yield* Effect.promise(() => captureWorkspaceSnapshot(workspace));
        const after = afterCapture.files;
        const diff = yield* Effect.promise(() =>
          diffTurnWorkspace({
            workspace,
            before,
            after,
            beforeGitRef,
            beforeUntrackedPaths,
            beforeUntrackedHashes: gitBefore?.beforeUntrackedHashes ?? null,
            env,
            authoredBy: "agent",
          })
        );
        const changes = diff.changes;
        const changesTruncated = diff.truncated;
        const finishedBase = {
          ...appendAgentChatActivity(
            appendAgentChatMessage(session, "agent", reply),
            "status",
            "Local turn completed",
            `${provider.label} · ${modelId}`,
            {
              policyDecision: {
                outcome: "allowed",
                ruleId: AGENT_CHAT_RULE.localTurn,
              },
              wormEntryId,
            }
          ),
          status: "idle" as const,
          reason: null,
          pendingPermission: null,
        };
        const finished = yield* attachTurnCheckpointEffect({
          orgId: input.orgId,
          env,
          session: finishedBase,
          changes,
          changesTruncated,
          beforeSnapshot: before,
          beforeGitRef,
          beforeUntrackedPaths,
          beforeFilesTruncated: beforeCapture.truncated,
          afterSnapshot: after,
          workspace,
          diffSource: diff.source,
          diffFallbackNote: diff.fallbackNote,
        });
        endLiveTurn(session.id);
        const saved = yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, env, finished),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        const metered = yield* Effect.promise(() =>
          recordAgentChatUsageOrNote({
            orgId: input.orgId,
            session: saved,
            env,
          })
        );
        notifyTurnCompleteIfEnabled({
          orgId: input.orgId,
          session: metered,
          env,
        });
        return yield* drainQueuedPrompt(metered, input);
      } catch (error) {
        endLiveTurn(session.id);
        const reason = error instanceof Error ? error.message : String(error);
        const current =
          (yield* getAgentChatSessionEffect({
            id: session.id,
            orgId: input.orgId,
            env,
          })) ?? session;
        const wormEntryId = yield* Effect.promise(() =>
          audit(input.orgId, input.actor, "agent_chat.local_turn_failed", reason, "danger", env)
        );
        const blocked = {
          ...appendAgentChatActivity(
            appendAgentChatMessage(current, "system", reason),
            "status",
            "Local turn failed",
            reason,
            {
              policyDecision: {
                outcome: "blocked",
                ruleId: AGENT_CHAT_RULE.localTurnFailed,
              },
              wormEntryId,
            }
          ),
          status: "blocked" as const,
          reason,
          pendingPermission: null,
          updatedAt: new Date().toISOString(),
        };
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, env, blocked),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        return yield* Effect.fail(error instanceof Error ? error : new Error(String(error)));
      }
    }

    if (!launch) {
      endLiveTurn(session.id);
      return yield* Effect.fail(new Error("Coding agent launch is missing after workspace setup."));
    }

    const chunks: string[] = [];
    const sessionIdForPermission = session.id;
    let activityWrite = Promise.resolve();
    const gatewayInjection = yield* resolveAgentChatMcpInjectionEffect({
      orgId: input.orgId,
      sessionId: session.id,
      actorSub: input.actor,
      env,
    });
    const projectTurn = yield* resolveProjectTurnAttachmentsEffect({
      orgId: input.orgId,
      repositoryId: session.repository?.repositoryId,
      fullName: session.repository?.fullName,
      workspaceAbs: workspace,
      env,
    });
    const mcpInjection = mcpInjectionForCodingAgent(
      provider.id,
      mergeProjectMcpInjection(gatewayInjection, projectTurn)
    );
    const mcpAttached = mcpInjection.attached;
    session = {
      ...appendAgentChatActivity(
        session,
        "status",
        mcpAttached ? "ClawQL MCP attached" : "ClawQL MCP skipped",
        publicMcpInjectionNote(mcpInjection)
      ),
    };
    session = journalProjectTurnAttachments(session, projectTurn);
    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const recordUpdate = (update: {
      sessionUpdate?: string;
      content?: { text?: string };
      title?: unknown;
      kind?: unknown;
    }) => {
      const kindName = update.sessionUpdate ?? "";
      const text = typeof update.content?.text === "string" ? update.content.text : "";
      if (kindName === "agent_message_chunk") {
        if (text) chunks.push(text);
        return;
      }
      const title =
        kindName === "agent_thought_chunk"
          ? "Thinking"
          : typeof update.title === "string" && update.title.trim()
            ? update.title.trim()
            : kindName || "Agent activity";
      const kind = kindName === "agent_thought_chunk" ? ("thought" as const) : ("tool" as const);
      if (
        !text &&
        kindName !== "tool_call" &&
        kindName !== "tool_call_update" &&
        kindName !== "plan"
      ) {
        return;
      }
      activityWrite = activityWrite.then(async () => {
        const current = await Effect.runPromise(
          getAgentChatSessionEffect({ id: sessionIdForPermission, orgId: input.orgId, env })
        );
        if (!current) return;
        const detail = text || title;
        const wormEntryId = await audit(
          input.orgId,
          input.actor,
          kind === "thought" ? "agent_chat.thought" : "agent_chat.tool",
          `${title}: ${detail.slice(0, 200)}`,
          "ok"
        );
        const gatewayTaint = mcpAttached ? gatewayTaintLabelsFromText(detail) : null;
        const taintLabels =
          gatewayTaint ??
          (await taintLabelsForActivity({
            workspace,
            title,
            detail,
          }));
        await saveSession(
          input.orgId,
          env,
          appendAgentChatActivity(current, kind, title, detail, {
            // Thoughts stay Outside gateway. Tools surface real gate denies when
            // ClawQL MCP is attached; otherwise Outside gateway (ACP native / host).
            policyDecision:
              kind === "tool"
                ? policyDecisionForAcpToolActivity({
                    mcpAttached,
                    detail,
                  })
                : policyDecisionForAcpActivity(),
            taintLabels,
            wormEntryId,
          })
        );
      });
    };

    const local = yield* probeLocalModelProviderEffect(env, input.orgId);
    const requireOrgVault = yield* loadRequireOrgVaultEffect({
      orgId: input.orgId,
      env,
    });
    const modelSecrets = yield* resolveAgentChatModelSecretsEffect({
      orgId: input.orgId,
      env,
      providerId: provider.id,
      requireOrgVault,
    });
    // Default-deny: a key-based provider runs only with an org vault binding.
    if (
      orgVaultGateBlocks({
        requireOrgVault: modelSecrets.requireOrgVault,
        providerId: provider.id,
        credentialSource: modelSecrets.credentialSource,
      })
    ) {
      return yield* Effect.fail(
        new Error(
          credentialSourceReason(modelSecrets.credentialSource, {
            requireOrgVault: true,
            refusedHostEnv: modelSecrets.refusedHostEnv,
          }) ?? "Credentials: org vault required — add keys in Provider secrets / Connections"
        )
      );
    }
    const piEnv =
      provider.id === "pi"
        ? yield* Effect.promise(() =>
            piLaunchEnv({
              orgId: input.orgId,
              modelId,
              env,
              local,
            })
          )
        : { NODE_ENV: env.NODE_ENV };
    // Org vault values override host env for model keys (ADR 0022) — passed as
    // ACP extras only (child-env no longer allowlists host OPENAI_API_KEY etc.).
    const localBaseUrl = provider.baseUrl?.trim() || resolvedLocalModelBaseUrl(env);
    const launchEnv: NodeJS.ProcessEnv = {
      ...piEnv,
      ...modelSecrets.localFallbackEnv,
      ...(localBaseUrl
        ? {
            OPENAI_BASE_URL: `${localBaseUrl}/v1`,
            ANTHROPIC_BASE_URL: localBaseUrl,
          }
        : {}),
    };
    // Prefer resolved (org-first) env for ACP authenticate checks.
    const authEnv: NodeJS.ProcessEnv = { ...env, ...modelSecrets.localFallbackEnv };

    const layer = makeAgentClientProtocolLayer({
      command: launch.command,
      args: launch.args,
      cwd: workspace,
      env: launchEnv,
      clientInfo: { name: "clawql-cloud-agent-chat", version: "0.1.0" },
      handlers: {
        onUpdate: (update) => {
          recordUpdate(update);
        },
        onPermission: async (request) => {
          const permissionId = `perm_${sessionIdForPermission}_${String(request.id)}`;
          const parked = await Effect.runPromise(
            getAgentChatSessionEffect({
              id: sessionIdForPermission,
              orgId: input.orgId,
              env,
            })
          );
          if (parked) {
            const prompt = permissionPrompt(request.params);
            const parentId = parked.parentSessionId?.trim() || "";
            const wormEntryId = await audit(
              input.orgId,
              input.actor,
              "agent_chat.permission_parked",
              parentId ? `${permissionId}; parent=${parentId}; child=${parked.id}` : permissionId,
              "warn",
              env
            );
            const argumentsJson = JSON.stringify(request.params ?? null);
            const argumentDigest = permissionArgumentDigest(request.params ?? null);
            const withPark = appendAgentChatActivity(
              parked,
              "status",
              "Permission parked",
              prompt,
              {
                policyDecision: {
                  outcome: "parked",
                  ruleId: AGENT_CHAT_RULE.permissionPark,
                },
                wormEntryId,
              }
            );
            const parkedChild = await saveSession(input.orgId, env, {
              ...withPark,
              status: "waiting_approval",
              pendingPermission: {
                id: permissionId,
                prompt,
                createdAt: new Date().toISOString(),
                argumentDigest,
                wormEntryId,
                argumentsJson,
                decision: null,
                decidedBy: null,
                decidedAt: null,
              },
              updatedAt: new Date().toISOString(),
            });
            if (parkedChild.parentSessionId) {
              await Effect.runPromise(
                surfaceChildApprovalOnParentEffect({
                  orgId: input.orgId,
                  child: parkedChild,
                  kind: "parked",
                  permissionId,
                  wormEntryId,
                  env,
                })
              );
            }
            // Track E2: never block the park path on push delivery.
            void Effect.runPromise(
              notifyAgentChatParkedEffect({
                orgId: input.orgId,
                sessionId: sessionIdForPermission,
                permissionId,
                prompt,
                env,
              })
            );
          }
          const outcome = await waitForAgentPermission({
            permissionId,
            timeoutMs: permissionTimeoutMs(env),
            orgId: input.orgId,
            env,
            sessionId: sessionIdForPermission,
          });
          const after = await Effect.runPromise(
            getAgentChatSessionEffect({
              id: sessionIdForPermission,
              orgId: input.orgId,
              env,
            })
          );
          if (after?.pendingPermission?.id === permissionId) {
            await saveSession(input.orgId, env, {
              ...after,
              status: "working",
              pendingPermission: null,
              updatedAt: new Date().toISOString(),
            });
          }
          return outcome;
        },
      },
    });

    const turn = yield* Effect.tryPromise({
      try: async () => {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const acp = yield* AgentClientProtocol;
            return yield* Effect.ensuring(
              Effect.gen(function* () {
                const init = yield* acp.initialize();
                const method = apiKeyAuthMethod(init.authMethods ?? [], authEnv);
                if (method) {
                  yield* acp.authenticate(method);
                }
                // Re-verify before each ACP session (Track D3 fail-closed).
                const recheck = yield* assertSessionWorkspaceEffect({
                  orgId: input.orgId,
                  sessionId: session.id,
                  env,
                  workspaceLabel: session.workspaceLabel,
                  createIfMissing: false,
                });
                if (recheck.workspaceAbs !== workspace) {
                  return yield* Effect.fail(
                    new Error("Workspace changed underfoot; refusing to start the agent.")
                  );
                }
                const created = yield* acp.newSession({
                  cwd: recheck.workspaceAbs,
                  mcpServers: provider.id === "openclaw" ? null : mcpInjection.servers,
                  additionalDirectories: projectTurn.additionalDirectories,
                });
                attachLiveCancel(session.id, async () => {
                  await Effect.runPromise(acp.cancel(created.sessionId)).catch(() => undefined);
                  await Effect.runPromise(acp.close()).catch(() => undefined);
                });
                if (liveTurnStopped(session.id)) {
                  yield* acp.cancel(created.sessionId);
                  return { stopReason: "cancelled" };
                }
                const applied = yield* applyAcpSessionModelEffect({
                  sessionId: created.sessionId,
                  session: created,
                  requestedModelId: modelId,
                });
                const reportedModels = modelsFromConfig(
                  applied.configOptions ?? created.configOptions
                );
                const reportedModel =
                  applied.reportedModel ?? modelFromConfig(created.configOptions);
                if (reportedModels.length > 0) {
                  yield* Effect.promise(() =>
                    rememberProviderModels(input.orgId, provider.id, reportedModels, env)
                  );
                }
                const threadModelId = applied.applied
                  ? (reportedModel ?? session.modelId)
                  : (reportedModel ??
                    (session.modelId === modelId ? "Agent default" : session.modelId));
                session = {
                  ...session,
                  ...(threadModelId ? { modelId: threadModelId } : {}),
                };
                if (threadModelId || applied.note) {
                  yield* Effect.promise(async () => {
                    const current =
                      (await Effect.runPromise(
                        getAgentChatSessionEffect({
                          id: session.id,
                          orgId: input.orgId,
                          env,
                        })
                      )) ?? session;
                    const withNote = applied.note
                      ? appendAgentChatMessage(current, "system", applied.note)
                      : current;
                    await saveSession(input.orgId, env, {
                      ...withNote,
                      ...(threadModelId ? { modelId: threadModelId } : {}),
                      updatedAt: new Date().toISOString(),
                    });
                    session = {
                      ...session,
                      messages: withNote.messages,
                      ...(threadModelId ? { modelId: threadModelId } : {}),
                    };
                  });
                }
                return yield* acp.prompt({
                  sessionId: created.sessionId,
                  prompt: [{ type: "text", text: turnPrompt }],
                });
              }),
              acp.close()
            );
          }).pipe(Effect.provide(layer), Effect.timeout("90 seconds"))
        );
        return result;
      },
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ failed: true as const, message: agentErrorMessage(error) })
      )
    );

    yield* Effect.promise(() => activityWrite.catch(() => undefined));
    const after = yield* Effect.promise(() => snapshotWorkspace(workspace));
    const diff = yield* Effect.promise(() =>
      diffTurnWorkspace({
        workspace,
        before,
        after,
        beforeGitRef,
        beforeUntrackedPaths,
        beforeUntrackedHashes: gitBefore?.beforeUntrackedHashes ?? null,
        env,
        authoredBy: "agent",
      })
    );
    const changes = diff.changes;
    const changesTruncated = diff.truncated;
    const stopped = liveTurnStopped(session.id);
    endLiveTurn(session.id);

    const latest =
      (yield* getAgentChatSessionEffect({
        id: session.id,
        orgId: input.orgId,
        env,
      })) ?? session;
    const queued = latest.queued ?? [];

    if (stopped) {
      const stoppedBase = {
        ...appendAgentChatMessage(latest, "system", "A person stopped this turn."),
        status: "idle" as const,
        reason: null,
        pendingPermission: null,
        queued,
      };
      const stopped = yield* attachTurnCheckpointEffect({
        orgId: input.orgId,
        env,
        session: stoppedBase,
        changes,
        changesTruncated,
        beforeSnapshot: before,
        beforeGitRef,
        beforeUntrackedPaths,
        beforeFilesTruncated: beforeCapture.truncated,
        afterSnapshot: after,
        workspace,
        diffSource: diff.source,
        diffFallbackNote: diff.fallbackNote,
      });
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, stopped),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    if ("failed" in turn) {
      const reason = `The coding agent did not finish: ${turn.message}`;
      const wormEntryId = yield* Effect.promise(() =>
        audit(input.orgId, input.actor, "agent_chat.turn_failed", reason, "danger", env)
      );
      const blockedBase = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(latest, "system", reason),
          "status",
          "Turn blocked",
          reason,
          {
            policyDecision: { outcome: "blocked", ruleId: AGENT_CHAT_RULE.turnBlocked },
            wormEntryId,
          }
        ),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
        queued,
      };
      const blocked = yield* attachTurnCheckpointEffect({
        orgId: input.orgId,
        env,
        session: blockedBase,
        changes,
        changesTruncated,
        beforeSnapshot: before,
        beforeGitRef,
        beforeUntrackedPaths,
        beforeFilesTruncated: beforeCapture.truncated,
        afterSnapshot: after,
        workspace,
        diffSource: diff.source,
        diffFallbackNote: diff.fallbackNote,
      });
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const reply = visibleAgentReply(chunks.join(""), provider.id);
    const finishedBase = {
      ...appendAgentChatMessage(
        latest,
        reply ? "agent" : "system",
        reply || "The coding agent finished without a text reply."
      ),
      status: "idle" as const,
      reason: null,
      pendingPermission: null,
      queued,
    };
    const finished = yield* attachTurnCheckpointEffect({
      orgId: input.orgId,
      env,
      session: finishedBase,
      changes,
      changesTruncated,
      beforeSnapshot: before,
      beforeGitRef,
      beforeUntrackedPaths,
      beforeFilesTruncated: beforeCapture.truncated,
      afterSnapshot: after,
      workspace,
      diffSource: diff.source,
      diffFallbackNote: diff.fallbackNote,
    });
    yield* Effect.promise(() =>
      audit(input.orgId, input.actor, "agent_chat.turn", finished.id, "ok")
    );
    const saved = yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, finished),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const metered = yield* Effect.promise(() =>
      recordAgentChatUsageOrNote({
        orgId: input.orgId,
        session: saved,
        env,
      })
    );
    notifyTurnCompleteIfEnabled({
      orgId: input.orgId,
      session: metered,
      env,
    });
    return yield* drainQueuedPrompt(metered, input);
  });

function drainQueuedPrompt(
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
    yield* Effect.promise(() => saveSession(input.orgId, input.env ?? process.env, cleared, true));
    return yield* sendAgentChatTurnEffect({
      prompt: next.text,
      sessionId: session.id,
      providerId: session.providerId ?? input.providerId,
      modelId: session.modelId ?? input.modelId,
      orgId: input.orgId,
      actor: input.actor,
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

/**
 * A journal row can stay `working` after the process that owned the turn is
 * gone. List/get must name whether the runner still has the agent process.
 * Decision durability is not process survival.
 */
export const reconcileOrphanAgentChatSessionsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    for (const session of sessions) {
      const continuity = yield* evaluateSessionContinuityEffect({
        session,
        orgId: input.orgId,
        env,
        fetchImpl: input.fetchImpl,
      });
      if (!continuity.needed || !continuity.reason) continue;
      if (continuity.keepWorking) {
        if (continuityJournalAlreadyRecorded(session, continuity.reason)) continue;
        let next = appendAgentChatMessage(session, "system", continuity.reason);
        for (const envelope of continuity.envelopes) {
          next = applyRunnerEnvelopeToSession(next, envelope);
        }
        if (next.status !== "working" && next.status !== "waiting_approval") {
          // Attach caught the turn up; keep the runner status and the sentence.
        } else {
          next = {
            ...next,
            status: next.status === "waiting_approval" ? "waiting_approval" : "working",
            reason: next.status === "waiting_approval" ? next.reason : null,
          };
        }
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, env, next),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        continue;
      }
      const already = continuityJournalAlreadyRecorded(session, continuity.reason);
      const noted = already
        ? session
        : appendAgentChatMessage(session, "system", continuity.reason);
      const next = {
        ...noted,
        status: "blocked" as const,
        reason: session.reason ?? continuity.reason,
        updatedAt: new Date().toISOString(),
      };
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, next),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
  });

function notifyTurnCompleteIfEnabled(input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  if (input.session.status !== "idle" && input.session.status !== "done") return;
  void Effect.runPromise(
    notifyAgentChatTurnCompleteEffect({
      orgId: input.orgId,
      sessionId: input.session.id,
      env: input.env,
    })
  ).catch(() => undefined);
}

const CONSOLE_STARTED_AT = new Date().toISOString();

/**
 * A blocked thread must have a work-log row a reviewer can open. Older journals
 * stored the reason only on the thread.
 */
export const reconcileBlockedAgentChatSessionsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    for (const session of sessions) {
      if (session.status !== "blocked" || !session.reason) continue;
      if (session.activity.some((row) => row.policyDecision?.outcome === "blocked")) continue;
      const wormEntryId = yield* Effect.promise(() =>
        audit(
          input.orgId,
          "agent-chat",
          "agent_chat.turn_failed",
          session.reason ?? "",
          "danger",
          env
        )
      );
      const next = appendAgentChatActivity(session, "status", "Turn blocked", session.reason, {
        policyDecision: { outcome: "blocked", ruleId: AGENT_CHAT_RULE.turnBlocked },
        wormEntryId,
      });
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, next),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
    const latest = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    for (const session of latest) {
      let changed = false;
      const activity: AgentChatSession["activity"][number][] = [];
      for (const row of session.activity) {
        if (
          (row.title === "Managed dev server start" ||
            row.title === "Managed dev server started") &&
          !row.policyDecision
        ) {
          activity.push({
            ...row,
            policyDecision: { outcome: "allowed" as const, ruleId: AGENT_CHAT_RULE.devServerStart },
          });
          changed = true;
          continue;
        }
        if (row.title === "Turn checkpoint" && row.checkpointRef && !row.wormEntryId) {
          const wormEntryId = yield* Effect.promise(() =>
            audit(
              input.orgId,
              "agent-chat",
              "agent_chat.checkpoint",
              `${row.checkpointRef} session=${session.id}`,
              "ok",
              env
            )
          );
          activity.push({ ...row, wormEntryId });
          changed = true;
          continue;
        }
        activity.push(row);
      }
      if (!changed) continue;
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, { ...session, activity }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
  });

/**
 * After this console process starts, say whether the agent process is still
 * on the runner. Replies in the journal are not that process.
 */
export const noteAgentChatConsoleRestartEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (input.session.createdAt >= CONSOLE_STARTED_AT) return input.session;
    if (
      input.session.activity.some(
        (row) => row.title === "Console restart" && row.at >= CONSOLE_STARTED_AT
      )
    ) {
      return input.session;
    }
    let survived = false;
    if (input.session.runnerKind === "remote") {
      const host = yield* resolveAgentChatRunnerHostEffect({ env });
      if (host.runnerKind === "remote" && host.runnerBaseUrl) {
        const envelopes = yield* attachConsoleRunnerSessionEffect({
          baseUrl: host.runnerBaseUrl,
          sessionId: input.session.id,
          orgId: input.orgId,
          env,
        }).pipe(Effect.orElseSucceed(() => [] as SessionEnvelope[]));
        survived = envelopes.some(
          (envelope) =>
            !(envelope.event.type === "session.error" && envelope.event.code === "unknown_session")
        );
      }
    }
    const detail =
      input.session.runnerKind === "remote"
        ? survived
          ? "Decisions on this thread stay in the journal. The runner still has the agent process."
          : "Decisions on this thread stay in the journal. The runner has no live agent process for this thread."
        : "Decisions on this thread stay in the journal. A local coding-agent process does not survive a console restart.";
    const wormEntryId = yield* Effect.promise(() =>
      audit(input.orgId, "agent-chat", "agent_chat.console_restart", detail, "warn", env)
    );
    const next = appendAgentChatActivity(input.session, "status", "Console restart", detail, {
      wormEntryId,
    });
    return yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, next),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Track D4 — when the browser reopens a remote-runner thread, reattach so the
 * turn keeps running on the runner. Local fallback cannot survive a console
 * process restart (never-build: no second runner); attach is a no-op there.
 */
export const reattachAgentChatSessionEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly lastSeq?: number | null;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    let session = input.session;
    if (session.runnerKind !== "remote") return session;
    if (session.status !== "working" && session.status !== "waiting_approval") {
      return session;
    }
    const host = yield* resolveAgentChatRunnerHostEffect({ env });
    if (host.runnerKind !== "remote" || !host.runnerBaseUrl) {
      return session;
    }
    const envelopes = yield* attachConsoleRunnerSessionEffect({
      baseUrl: host.runnerBaseUrl,
      sessionId: session.id,
      orgId: input.orgId?.trim() || "",
      lastSeq: input.lastSeq ?? null,
      env,
    });
    // Detach returns while the runner session is still being started. An attach
    // in that window sees unknown_session even though this console still owns
    // the turn. Do not journal that race as a finished failure.
    const runnerMissing =
      envelopes.length > 0 &&
      envelopes.every(
        (envelope) =>
          envelope.event.type === "session.error" && envelope.event.code === "unknown_session"
      );
    if (runnerMissing && hasLiveTurn(session.id)) {
      return input.session;
    }
    const liveStatus = session.status;
    const liveReason = session.reason;
    for (const envelope of envelopes) {
      session = applyRunnerEnvelopeToSession(session, envelope);
    }
    // Start replies with idle before the prompt finishes. Replaying that idle
    // must not mark a turn this console still owns as finished.
    if (
      hasLiveTurn(session.id) &&
      session.status === "idle" &&
      (liveStatus === "working" || liveStatus === "waiting_approval")
    ) {
      session = { ...session, status: liveStatus, reason: liveReason };
    }
    session = withRunnerHost(session, host);
    return yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const stopAgentChatTurnEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (existing?.runnerKind === "remote") {
      yield* postRemoteRunnerControlEffect({
        sessionId: input.sessionId,
        orgId: input.orgId,
        event: { type: "session.cancel" },
        env,
      });
    }
    const stopped = yield* Effect.promise(() => requestLiveStop(input.sessionId));
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) return yield* Effect.fail(new Error("Session not found"));
    if (!stopped && session.status !== "working" && session.status !== "waiting_approval") {
      return session;
    }
    const next = {
      ...appendAgentChatMessage(session, "system", "Stop requested."),
      status:
        session.status === "waiting_approval" ? ("waiting_approval" as const) : session.status,
      updatedAt: new Date().toISOString(),
    };
    return yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, next),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const decideAgentChatPermissionEffect = (input: {
  readonly permissionId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly orgId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly argumentDigest?: string | null;
  readonly approvalProof?: { readonly method: "webauthn"; readonly response: unknown } | null;
  /** Set by the API route after WebAuthn / e2e proof verify (Track B3). */
  readonly approvalProofVerified?: boolean;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const listed = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    const current = listed.find((row) => row.pendingPermission?.id === input.permissionId);
    if (!current || !current.pendingPermission) {
      return yield* Effect.fail(new Error("No parked permission with that id"));
    }
    const pending = current.pendingPermission;

    if (
      input.argumentDigest &&
      pending.argumentDigest &&
      input.argumentDigest !== pending.argumentDigest
    ) {
      return yield* Effect.fail(
        new Error(
          "Permission arguments changed since park (digest mismatch). Request stays parked."
        )
      );
    }

    const highTier = isHighTierAgentChatPermission({
      prompt: pending.prompt,
      argumentsJson: pending.argumentsJson,
    });
    if (input.decision === "allow-once" && highTier) {
      // Match isE2eApprovalProof: skip flag is never enough alone in production.
      const skipVerifyAllowed =
        env.NODE_ENV !== "production" &&
        env.CLAWQL_E2E_HARNESS === "1" &&
        env.CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY === "1";
      const verified =
        input.approvalProofVerified === true || (skipVerifyAllowed && Boolean(input.approvalProof));
      if (!verified) {
        return yield* Effect.fail(
          new Error("Passkey required for this high-tier Agent Chat approval.")
        );
      }
      if (!pending.argumentDigest) {
        return yield* Effect.fail(
          new Error("High-tier permission is missing an argument digest; refuse allow.")
        );
      }
    }

    if (current.runnerKind === "remote") {
      yield* postRemoteRunnerControlEffect({
        sessionId: current.id,
        orgId: input.orgId,
        event: {
          type: "permission.decide",
          permissionId: input.permissionId,
          outcome: input.decision,
          argumentDigest: pending.argumentDigest ?? null,
          highTierProof: null,
        },
        env,
      });
    }

    const parentId = current.parentSessionId?.trim() || "";
    const wormEntryId = yield* Effect.promise(() =>
      audit(
        input.orgId,
        input.actor,
        "agent_chat.permission_decided",
        parentId
          ? `${input.permissionId}:${input.decision}:digest=${pending.argumentDigest ?? "none"}:by=${input.actor}; parent=${parentId}; child=${current.id}`
          : `${input.permissionId}:${input.decision}:digest=${pending.argumentDigest ?? "none"}:by=${input.actor}`,
        input.decision === "allow-once" ? "ok" : "warn",
        env
      )
    );

    const decidedAt = new Date().toISOString();
    const withDecision = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (rows) => {
        const row = rows.find((session) => session.pendingPermission?.id === input.permissionId);
        if (!row || !row.pendingPermission) {
          throw new Error("No parked permission with that id");
        }
        const next = {
          ...row,
          pendingPermission: {
            ...row.pendingPermission,
            decision: input.decision,
            decidedBy: input.actor,
            decidedAt,
            wormEntryId: wormEntryId ?? row.pendingPermission.wormEntryId,
          },
          updatedAt: decidedAt,
        };
        return { sessions: replaceAgentChatSession(rows, next), result: next };
      },
    });

    const outcome: AcpPermissionOutcome = {
      outcome: "selected",
      optionId: input.decision,
    };
    const resumed = resolveAgentPermission(input.permissionId, outcome);

    const decisionText =
      input.decision === "allow-once"
        ? `A person (${input.actor}) allowed this action once` +
          (pending.argumentDigest ? ` against ${pending.argumentDigest}.` : ".")
        : `A person (${input.actor}) rejected this action` +
          (pending.argumentDigest ? ` against ${pending.argumentDigest}.` : ".");

    const nextStatus = resumed
      ? ("working" as const)
      : input.decision === "allow-once"
        ? ("idle" as const)
        : current.codingAgent
          ? ("idle" as const)
          : ("blocked" as const);

    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (rows) => {
        const row = rows.find((session) => session.id === withDecision.id) ?? withDecision;
        const withMessage = appendAgentChatMessage(
          {
            ...row,
            status: nextStatus,
            reason:
              input.decision === "reject-once"
                ? (row.reason ?? "A person rejected this permission.")
                : resumed
                  ? null
                  : (row.reason ??
                    "Decision recorded. The coding agent is no longer waiting on this process."),
            pendingPermission: null,
            lastPermissionDecision: {
              id: input.permissionId,
              decision: input.decision,
              decidedBy: input.actor,
              decidedAt,
              argumentDigest: pending.argumentDigest,
            },
            updatedAt: new Date().toISOString(),
          },
          "system",
          decisionText
        );
        const decided = appendAgentChatActivity(
          withMessage,
          "status",
          input.decision === "allow-once" ? "Permission allowed" : "Permission rejected",
          decisionText,
          {
            policyDecision: {
              outcome: input.decision === "allow-once" ? "allowed" : "blocked",
              ruleId:
                input.decision === "allow-once"
                  ? AGENT_CHAT_RULE.permissionAllow
                  : AGENT_CHAT_RULE.permissionReject,
            },
            wormEntryId,
          }
        );
        return {
          sessions: replaceAgentChatSession(rows, decided),
          result: decided,
        };
      },
    }).pipe(
      Effect.flatMap((decided) => {
        if (!decided.parentSessionId) return Effect.succeed(decided);
        return surfaceChildApprovalOnParentEffect({
          orgId: input.orgId,
          child: decided,
          kind: "decided",
          permissionId: input.permissionId,
          decision: input.decision,
          wormEntryId,
          env,
        }).pipe(Effect.map(() => decided));
      }),
      Effect.flatMap((decided) => {
        if (input.decision !== "allow-once") return Effect.succeed(decided);
        const openPrArgs = parseOpenPullRequestArgs(pending.argumentsJson);
        if (!openPrArgs) return Effect.succeed(decided);
        return executeOpenAgentChatPullRequestEffect({
          session: decided,
          args: openPrArgs,
          orgId: input.orgId,
          actor: input.actor,
          env,
        });
      })
    );
  });

/**
 * Persist a per-turn checkpoint (Track C1) and hang its id off the session tip
 * and a work-log row so the Changes pane can show that turn's diff later.
 */
export function attachTurnCheckpointEffect(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly changes: readonly AgentChatChange[];
  readonly changesTruncated?: boolean;
  readonly beforeSnapshot?: WorkspaceSnapshot;
  readonly beforeGitRef?: string | null;
  readonly beforeUntrackedPaths?: readonly string[] | null;
  readonly beforeFilesTruncated?: boolean;
  readonly afterSnapshot?: WorkspaceSnapshot;
  /** Session workspace root — required to anchor beforeGitRef against gc. */
  readonly workspace?: string | null;
  readonly diffSource?: "git" | "walk";
  readonly diffFallbackNote?: string | null;
}): Effect.Effect<AgentChatSession, Error> {
  return Effect.gen(function* () {
    const lastMessage = input.session.messages[input.session.messages.length - 1] ?? null;
    const checkpoint = yield* persistAgentChatCheckpointEffect({
      orgId: input.orgId,
      env: input.env,
      sessionId: input.session.id,
      messageId: lastMessage?.id ?? null,
      changes: input.changes,
      changesTruncated: input.changesTruncated === true,
      beforeFiles: input.beforeSnapshot ? serializeWorkspaceSnapshot(input.beforeSnapshot) : null,
      beforeGitRef: input.beforeGitRef ?? null,
      beforeUntrackedPaths: input.beforeUntrackedPaths ?? null,
      beforeFilesTruncated: input.beforeFilesTruncated === true,
    });
    // Make stash-create objects reachable so gc --auto cannot prune them.
    if (input.beforeGitRef && input.workspace) {
      yield* Effect.tryPromise({
        try: () =>
          anchorGitCheckpointRef(input.workspace!, checkpoint.id, input.beforeGitRef!, input.env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.ignore);
    }
    if (input.afterSnapshot) {
      yield* persistAgentChatTipSnapshotEffect({
        orgId: input.orgId,
        env: input.env,
        sessionId: input.session.id,
        snapshot: input.afterSnapshot,
      });
    }
    const withTip: AgentChatSession = {
      ...input.session,
      changes: [...input.changes],
      checkpointRef: checkpoint.id,
      updatedAt: new Date().toISOString(),
    };
    const changeCap =
      input.diffSource === "git" ? GIT_DIFF_MAX_CHANGES : WORKSPACE_DIFF_MAX_CHANGES;
    const truncatedNote = input.changesTruncated
      ? ` Change list hit the ${changeCap}-change cap and is incomplete.`
      : "";
    const fallbackNote = input.diffFallbackNote ? ` ${input.diffFallbackNote}` : "";
    const wormEntryId = input.orgId
      ? yield* Effect.promise(() =>
          audit(
            input.orgId!,
            "agent-chat",
            "agent_chat.checkpoint",
            `${checkpoint.id} session=${input.session.id}`,
            "ok",
            input.env
          )
        )
      : null;
    return appendAgentChatActivity(
      withTip,
      "status",
      "Turn checkpoint",
      input.changes.length === 0
        ? `No file changes this turn.${truncatedNote}${fallbackNote}`
        : `${input.changes.length} file change${input.changes.length === 1 ? "" : "s"} this turn.${truncatedNote}${fallbackNote}`,
      { checkpointRef: checkpoint.id, wormEntryId }
    );
  });
}

export function agentWorkspaceHint(home: string, sessionId: string): string {
  return join(home, "Dashboard", "agent-workspaces", sessionId);
}

export { takeBrowserLocalComplete };

export const recordBrowserLocalReplyEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly reply: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const reply = input.reply.trim();
    if (!reply) {
      return yield* Effect.fail(new Error("The local model returned no text"));
    }
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    if (session.providerId !== "local") {
      return yield* Effect.fail(
        new Error("Browser local replies are only for the local provider.")
      );
    }
    const wormEntryId = yield* Effect.promise(() =>
      audit(
        input.orgId,
        input.actor,
        "agent_chat.local_turn",
        `Local model · ${session.modelId ?? "local"}`,
        "ok",
        env
      )
    );
    const finished = {
      ...appendAgentChatActivity(
        appendAgentChatMessage(session, "agent", reply),
        "status",
        "Local turn completed",
        "Completed in the joined browser. The hosted console did not fetch the node.",
        {
          policyDecision: {
            outcome: "allowed" as const,
            ruleId: AGENT_CHAT_RULE.localTurn,
          },
          wormEntryId,
        }
      ),
      status: "idle" as const,
      reason: null,
      pendingPermission: null,
      updatedAt: new Date().toISOString(),
    };
    endLiveTurn(session.id);
    takeBrowserLocalComplete(session.id);
    const saved = yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, finished),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    notifyTurnCompleteIfEnabled({
      orgId: input.orgId,
      session: saved,
      env,
    });
    return saved;
  });

export const recordBrowserLocalFailureEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly reason: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const reason = input.reason.trim();
    if (!reason) {
      return yield* Effect.fail(new Error("The local turn failed without a reason."));
    }
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) {
      return yield* Effect.fail(new Error("Session not found"));
    }
    if (session.providerId !== "local") {
      return yield* Effect.fail(
        new Error("Browser local failures are only for the local provider.")
      );
    }
    const wormEntryId = yield* Effect.promise(() =>
      audit(input.orgId, input.actor, "agent_chat.local_turn_failed", reason, "danger", env)
    );
    const blocked = {
      ...appendAgentChatActivity(
        appendAgentChatMessage(session, "system", reason),
        "status",
        "Local turn failed",
        reason,
        {
          policyDecision: {
            outcome: "blocked",
            ruleId: AGENT_CHAT_RULE.localTurnFailed,
          },
          wormEntryId,
        }
      ),
      status: "blocked" as const,
      reason,
      pendingPermission: null,
      updatedAt: new Date().toISOString(),
    };
    endLiveTurn(session.id);
    takeBrowserLocalComplete(session.id);
    return yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, blocked),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });
