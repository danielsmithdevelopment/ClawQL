/**
 * Agent Chat coding-agent ACP turn.
 */
import {
  AgentClientProtocol,
  applyAcpSessionModelEffect,
  gatewayRefusalText,
  makeAgentClientProtocolLayer,
} from "clawql-agents";
import { recordAgentTurnMetric } from "clawql-api";
import { Effect } from "effect";

import { type AgentLaunch } from "@/lib/managed/live/agent-chat-inventory";
import { modelsFromConfig, rememberProviderModels } from "@/lib/managed/live/agent-chat-models";
import {
  attachLiveCancel,
  endLiveTurn,
  liveTurnStopped,
} from "@/lib/managed/live/agent-chat-runtime";
import { assertSessionWorkspaceEffect } from "@/lib/managed/live/agent-chat-workspace-invariant";
import { diffTurnWorkspace } from "@/lib/managed/live/agent-chat-git-checkpoint";
import {
  captureWorkspaceSnapshot,
  snapshotWorkspace,
} from "@/lib/managed/live/agent-chat-workspace";
import {
  probeLocalModelProviderEffect,
  resolvedLocalModelBaseUrl,
  type AgentChatProvider,
} from "@/lib/managed/live/agent-chat-local";
import {
  credentialSourceReason,
  orgVaultGateBlocks,
  resolveAgentChatModelSecretsEffect,
} from "@/lib/managed/live/agent-chat-model-secrets";
import { piLaunchEnv } from "@/lib/managed/live/agent-chat-pi";
import {
  permissionArgumentDigest,
  permissionTimeoutMs,
  waitForAgentPermission,
} from "@/lib/managed/live/agent-chat-permissions";
import { notifyAgentChatParkedEffect } from "@/lib/managed/live/agent-chat-push";
import {
  AGENT_CHAT_RULE,
  policyDecisionForAcpActivity,
  taintLabelsForActivity,
} from "@/lib/managed/live/agent-chat-governance";
import {
  gatewayRecordIdForCall,
  gatewayTaintLabelsFromText,
  skipConsoleToolCallEntry,
  mcpInjectionForCodingAgent,
  policyDecisionForAcpToolActivity,
  publicMcpInjectionNote,
  resolveAgentChatMcpInjectionEffect,
} from "@/lib/managed/live/agent-chat-mcp-inject";
import {
  mergeProjectMcpInjection,
  resolveProjectTurnAttachmentsEffect,
} from "@/lib/managed/live/agent-chat-project-mcp";
import { surfaceChildApprovalOnParentEffect } from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  type AgentChatSession,
  type TurnSource,
} from "@/lib/managed/live/agent-session-journal";

import { journalProjectTurnAttachments } from "./remote-runner-turn";
import {
  apiKeyAuthMethod,
  agentErrorMessage,
  loadRequireOrgVaultEffect,
  modelFromConfig,
  visibleAgentReply,
} from "./providers";
import { parkAndWaitForCodingAgentPermission } from "./coding-agent-permission";
import {
  attachTurnCheckpointEffect,
  audit,
  savedAuditId,
  notifyTurnCompleteIfEnabled,
  recordAgentChatUsageOrNote,
  saveSession,
} from "./save";

export const runCodingAgentTurnEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly provider: AgentChatProvider;
  readonly modelId: string;
  readonly turnPrompt: string;
  readonly launch: AgentLaunch;
  readonly workspace: string;
  readonly before: Awaited<ReturnType<typeof captureWorkspaceSnapshot>>["files"];
  readonly beforeCapture: Awaited<ReturnType<typeof captureWorkspaceSnapshot>>;
  readonly gitBefore: Awaited<
    ReturnType<typeof import("@/lib/managed/live/agent-chat-git-checkpoint").captureGitBeforeState>
  >;
  readonly beforeGitRef: string | null;
  readonly beforeUntrackedPaths: readonly string[] | null;
  readonly sessionIfcLabels?: readonly string[];
  readonly turnSources?: readonly TurnSource[];
}): Effect.Effect<{ readonly session: AgentChatSession; readonly drain: boolean }, Error> =>
  Effect.gen(function* () {
    const env = input.env;
    const modelId = input.modelId;
    const provider = input.provider;
    let session = input.session;
    const workspace = input.workspace;
    const before = input.before;
    const beforeCapture = input.beforeCapture;
    const gitBefore = input.gitBefore;
    const beforeGitRef = input.beforeGitRef;
    const beforeUntrackedPaths = input.beforeUntrackedPaths;
    const launch = input.launch;
    const turnPrompt = input.turnPrompt;
    const chunks: string[] = [];
    const sessionIdForPermission = session.id;
    let activityWrite = Promise.resolve();
    const gatewayInjection = yield* resolveAgentChatMcpInjectionEffect({
      orgId: input.orgId,
      sessionId: session.id,
      actorSub: input.actor,
      ownerUserId: session.createdByUserId,
      codingAgent: session.codingAgent ?? input.provider.id,
      localModel: false,
      sessionIfcLabels: input.sessionIfcLabels,
      env,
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
        mcpAttached ? "Ontologiql MCP attached" : "Ontologiql MCP skipped",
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
        const detail = gatewayRefusalText(update) ?? (text || title);
        const wormEntryId =
          kind === "tool" && mcpAttached && skipConsoleToolCallEntry(gatewayRecordIdForCall(update))
            ? null
            : savedAuditId(
                await audit(
                  input.orgId,
                  input.actor,
                  kind === "thought" ? "agent_chat.thought" : "agent_chat.tool",
                  `${title}: ${detail.slice(0, 200)}`,
                  "ok",
                  env
                )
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
        onPermission: async (request) =>
          parkAndWaitForCodingAgentPermission({
            orgId: input.orgId,
            actor: input.actor,
            env,
            sessionId: sessionIdForPermission,
            request,
          }),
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
      const savedStopped = yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, stopped),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      recordAgentTurnMetric({ turnType: "runner", outcome: "cancelled" });
      return { session: savedStopped, drain: false };
    }

    if ("failed" in turn) {
      recordAgentTurnMetric({ turnType: "runner", outcome: "error" });
      const reason = `The coding agent did not finish: ${turn.message}`;
      const wormEntryId = savedAuditId(
        yield* Effect.promise(() =>
          audit(input.orgId, input.actor, "agent_chat.turn_failed", reason, "danger", env)
        )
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
      const savedBlocked = yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return { session: savedBlocked, drain: false };
    }

    recordAgentTurnMetric({ turnType: "runner", outcome: "ok" });
    const reply = visibleAgentReply(chunks.join(""), provider.id);
    const finishedBase = {
      ...appendAgentChatMessage(
        latest,
        reply ? "agent" : "system",
        reply || "The coding agent finished without a text reply.",
        reply ? { sources: input.turnSources } : undefined
      ),
      status: "idle" as const,
      reason: null,
      pendingPermission: null,
      pendingTurnSources: null,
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
      audit(input.orgId, input.actor, "agent_chat.turn", finished.id, "ok", env)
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
    return { session: metered, drain: true };
    // The turn stays live until its result is saved. A list refresh in between
    // would otherwise report it as lost in a console restart.
  }).pipe(Effect.ensuring(Effect.sync(() => endLiveTurn(input.session.id))));
