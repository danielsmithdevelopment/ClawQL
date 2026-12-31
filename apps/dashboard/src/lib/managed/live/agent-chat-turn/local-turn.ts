/**
 * Agent Chat local-model turn.
 */
import { recordAgentTurnMetric } from "clawql-api";
import { Effect } from "effect";

import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import { captureWorkspaceSnapshot } from "@/lib/managed/live/agent-chat-workspace";
import { diffTurnWorkspace } from "@/lib/managed/live/agent-chat-git-checkpoint";
import { completeLocalChat, type AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import {
  meshLocalHandoffIfVerifiedEffect,
  rememberBrowserLocalCompleteEffect,
} from "@/lib/managed/live/agent-chat-browser-local";
import { AGENT_CHAT_WAITING_FOR_LOCAL_REPLY } from "@/lib/managed/live/agent-chat-turn/browser-local";
import { endLiveTurn } from "@/lib/managed/live/agent-chat-runtime";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  type AgentChatSession,
  type TurnSource,
} from "@/lib/managed/live/agent-session-journal";

import { applyTurnContextToMessages } from "@/lib/managed/live/agent-chat-context";
import {
  attachTurnCheckpointEffect,
  audit,
  savedAuditId,
  notifyTurnCompleteIfEnabled,
  recordAgentChatUsageOrNote,
  saveSession,
} from "./save";

export function historyForLocal(
  session: AgentChatSession
): { role: "user" | "assistant"; content: string }[] {
  return session.messages
    .filter((message) => message.role === "operator" || message.role === "agent")
    .map((message) => ({
      role: message.role === "operator" ? ("user" as const) : ("assistant" as const),
      content: message.text,
    }));
}

export const completeLocalAgentChatTurnEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly provider: AgentChatProvider;
  readonly modelId: string;
  readonly workspace: string;
  readonly before: Awaited<ReturnType<typeof captureWorkspaceSnapshot>>["files"];
  readonly beforeCapture: Awaited<ReturnType<typeof captureWorkspaceSnapshot>>;
  readonly gitBefore: Awaited<
    ReturnType<typeof import("@/lib/managed/live/agent-chat-git-checkpoint").captureGitBeforeState>
  >;
  readonly beforeGitRef: string | null;
  readonly beforeUntrackedPaths: readonly string[] | null;
  readonly turnContextText?: string | null;
  readonly turnSources?: readonly TurnSource[];
}): Effect.Effect<AgentChatSession, Error> =>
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
    try {
      const baseMessages = historyForLocal(session);
      const meshHandoff = yield* meshLocalHandoffIfVerifiedEffect({
        orgId: input.orgId,
        model: modelId,
        messages: baseMessages,
        turnContextText: input.turnContextText,
        env,
      });
      if (meshHandoff) {
        yield* rememberBrowserLocalCompleteEffect({
          orgId: input.orgId,
          sessionId: session.id,
          ownerUserId: input.actorUserId,
          handoff: meshHandoff,
          env,
        });
        const waiting = {
          ...appendAgentChatActivity(
            session,
            "status",
            AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
            "The hosted console does not fetch a private tailnet name."
          ),
          status: "working" as const,
          reason: null,
          pendingTurnSources:
            input.turnSources && input.turnSources.length > 0 ? [...input.turnSources] : null,
          updatedAt: new Date().toISOString(),
        };
        const saved = yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, env, waiting),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        return saved;
      }
      const messages = applyTurnContextToMessages(baseMessages, input.turnContextText);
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
      const wormEntryId = savedAuditId(
        yield* Effect.promise(() =>
          audit(
            input.orgId,
            input.actor,
            "agent_chat.local_turn",
            `${provider.label} · ${modelId}`,
            "ok",
            env
          )
        )
      );
      const skipHostedDisk = isHostedExecutionBlocked(env);
      const afterCapture = skipHostedDisk
        ? { files: before, truncated: beforeCapture.truncated, maxFiles: beforeCapture.maxFiles }
        : yield* Effect.promise(() => captureWorkspaceSnapshot(workspace));
      const after = afterCapture.files;
      const diff = skipHostedDisk
        ? { changes: [], truncated: false, source: "walk" as const, fallbackNote: null }
        : yield* Effect.promise(() =>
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
          appendAgentChatMessage(session, "agent", reply, { sources: input.turnSources }),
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
        pendingTurnSources: null,
      };
      const finished = skipHostedDisk
        ? finishedBase
        : yield* attachTurnCheckpointEffect({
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
      recordAgentTurnMetric({ turnType: "local_model", outcome: "ok" });
      return metered;
    } catch (error) {
      recordAgentTurnMetric({ turnType: "local_model", outcome: "error" });
      const reason = error instanceof Error ? error.message : String(error);
      const current =
        (yield* getAgentChatSessionEffect({
          id: session.id,
          orgId: input.orgId,
          env,
        })) ?? session;
      const wormEntryId = savedAuditId(
        yield* Effect.promise(() =>
          audit(input.orgId, input.actor, "agent_chat.local_turn_failed", reason, "danger", env)
        )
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
  }).pipe(Effect.ensuring(Effect.sync(() => endLiveTurn(input.session.id))));
