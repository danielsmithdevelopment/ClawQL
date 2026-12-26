/**
 * Agent Chat remote-runner turn and workspace prepare.
 */
import { CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION, type SessionEnvelope } from "clawql-agents";
import { Effect } from "effect";

import { assertSessionWorkspaceEffect } from "@/lib/managed/live/agent-chat-workspace-invariant";
import {
  captureGitBeforeState,
  diffTurnWorkspace,
} from "@/lib/managed/live/agent-chat-git-checkpoint";
import { captureWorkspaceSnapshot } from "@/lib/managed/live/agent-chat-workspace";
import { type AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import { beginLiveTurn, endLiveTurn } from "@/lib/managed/live/agent-chat-runtime";
import {
  credentialSourceReason,
  orgVaultGateBlocks,
  requireOrgVaultFromEnv,
  resolveAgentChatModelSecretsEffect,
} from "@/lib/managed/live/agent-chat-model-secrets";
import {
  mcpInjectionForCodingAgent,
  publicMcpInjectionNote,
  resolveAgentChatMcpInjectionEffect,
} from "@/lib/managed/live/agent-chat-mcp-inject";
import {
  mergeProjectMcpInjection,
  resolveProjectTurnAttachmentsEffect,
  type AgentChatResolvedProjectTurn,
} from "@/lib/managed/live/agent-chat-project-mcp";
import {
  postConsoleRunnerEnvelopeEffect,
  type AgentChatRunnerHostBinding,
} from "@/lib/managed/live/agent-chat-runner-host";
import {
  deriveHttpsCloneUrl,
  provisionAgentChatWorkspaceEffect,
  type AgentChatRepositoryBinding,
} from "@/lib/managed/live/agent-chat-provision";
import { ensureAndMaterializeAgentChatRepositoryEffect } from "@/lib/managed/live/agent-chat-repo-materialize";
import { includeSkipNote } from "@/lib/managed/live/agent-chat-worktree-include";
import { runRecordedCommand } from "@/lib/managed/live/agent-chat-command-result";
import {
  getAgentChatRegisteredRepositoryEffect,
  resolveAgentChatRepoBaseDirEffect,
  type AgentChatRegisteredRepository,
} from "@/lib/managed/live/agent-chat-repository-registry";
import {
  appendAgentChatActivity,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

import { loadRequireOrgVaultEffect } from "./providers";
import { applyRunnerEnvelopeToSession, withRunnerHost } from "./recovery";
import {
  attachTurnCheckpointEffect,
  recordAgentChatUsageOrNote,
  notifyTurnCompleteIfEnabled,
  saveSession,
} from "./save";

export function journalProjectTurnAttachments(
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

export const prepareAgentChatTurnWorkspaceEffect = (input: {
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
          orgId: input.orgId,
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
              env: input.env,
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

export const runRemoteRunnerTurnEffect = (input: {
  readonly session: AgentChatSession;
  readonly host: AgentChatRunnerHostBinding;
  readonly prompt: string;
  readonly provider: AgentChatProvider;
  readonly modelId: string;
  readonly orgId?: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceAbs: string;
  readonly sessionIfcLabels?: readonly string[];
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
      ownerUserId: session.createdByUserId,
      codingAgent: session.codingAgent,
      localModel: false,
      sessionIfcLabels: input.sessionIfcLabels,
      env: input.env,
    });
    const remoteWorkspace = yield* assertSessionWorkspaceEffect({
      orgId: orgId || input.orgId || "",
      sessionId: session.id,
      env: input.env,
      workspaceLabel: session.workspaceLabel,
      createIfMissing: true,
    });
    const projectTurn = session.localOnly
      ? {
          servers: [],
          additionalDirectories: [],
          customerNotes: [
            "Custom MCP servers were not attached because this thread used local-only document text.",
          ],
          skillNotes: [],
        }
      : yield* resolveProjectTurnAttachmentsEffect({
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
        lastSeq: session.runnerEventSeq ?? 0,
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
      mcpInjection.attached ? "Ontologiql MCP attached" : "Ontologiql MCP skipped",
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
