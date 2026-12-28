/**
 * Browser-local Agent Chat reply and failure recording.
 */
import { recordAgentTurnMetric } from "clawql-api";
import { Effect } from "effect";

import { clearBrowserLocalCompleteEffect } from "@/lib/managed/live/agent-chat-browser-local";
import { endLiveTurn } from "@/lib/managed/live/agent-chat-runtime";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import { assertCanMutateAgentChatSession } from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

import { audit, notifyTurnCompleteIfEnabled, savedAuditId } from "./save";

export {
  claimBrowserLocalCompleteEffect,
  peekBrowserLocalCompleteEffect,
  takeBrowserLocalCompleteEffect,
} from "@/lib/managed/live/agent-chat-browser-local";

export const AGENT_CHAT_WAITING_FOR_LOCAL_REPLY =
  "Waiting for this browser to complete the local turn";

export function sessionWaitingForLocalReply(session: AgentChatSession): boolean {
  if (session.providerId !== "local" || session.status !== "working") return false;
  return session.activity.some((row) => row.title === AGENT_CHAT_WAITING_FOR_LOCAL_REPLY);
}

function assertOwnerAndWaiting(input: {
  readonly session: AgentChatSession;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
}): void {
  assertCanMutateAgentChatSession({
    session: input.session,
    actorUserId: input.actorUserId,
    isAdmin: input.isAdmin,
  });
  if (!sessionWaitingForLocalReply(input.session)) {
    throw new Error("This thread is not waiting for a local reply.");
  }
}

export const recordBrowserLocalReplyEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly reply: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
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
    try {
      assertOwnerAndWaiting({
        session,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
      });
    } catch (error) {
      return yield* Effect.fail(error instanceof Error ? error : new Error(String(error)));
    }
    if (session.providerId !== "local") {
      return yield* Effect.fail(
        new Error("Browser local replies are only for the local provider.")
      );
    }
    const wormEntryId = savedAuditId(
      yield* Effect.promise(() =>
        audit(
          input.orgId,
          input.actor,
          "agent_chat.local_turn",
          `Local model · ${session.modelId ?? "local"}`,
          "ok",
          env
        )
      )
    );
    const saved = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === input.sessionId);
        if (!current) {
          throw new Error("Session not found");
        }
        assertOwnerAndWaiting({
          session: current,
          actorUserId: input.actorUserId,
          isAdmin: input.isAdmin,
        });
        if (current.providerId !== "local") {
          throw new Error("Browser local replies are only for the local provider.");
        }
        const finished = {
          ...appendAgentChatActivity(
            appendAgentChatMessage(current, "agent", reply, {
              sources: current.pendingTurnSources ?? undefined,
            }),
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
          pendingTurnSources: null,
          updatedAt: new Date().toISOString(),
        };
        return {
          sessions: replaceAgentChatSession(sessions, finished),
          result: finished,
        };
      },
    });
    endLiveTurn(session.id);
    yield* clearBrowserLocalCompleteEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env,
    });
    notifyTurnCompleteIfEnabled({
      orgId: input.orgId,
      session: saved,
      env,
    });
    recordAgentTurnMetric({ turnType: "local_model", outcome: "ok" });
    return saved;
  });

export const recordBrowserLocalFailureEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly reason: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly isAdmin?: boolean;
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
    try {
      assertOwnerAndWaiting({
        session,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
      });
    } catch (error) {
      return yield* Effect.fail(error instanceof Error ? error : new Error(String(error)));
    }
    if (session.providerId !== "local") {
      return yield* Effect.fail(
        new Error("Browser local failures are only for the local provider.")
      );
    }
    const wormEntryId = savedAuditId(
      yield* Effect.promise(() =>
        audit(input.orgId, input.actor, "agent_chat.local_turn_failed", reason, "danger", env)
      )
    );
    const saved = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === input.sessionId);
        if (!current) {
          throw new Error("Session not found");
        }
        assertOwnerAndWaiting({
          session: current,
          actorUserId: input.actorUserId,
          isAdmin: input.isAdmin,
        });
        if (current.providerId !== "local") {
          throw new Error("Browser local failures are only for the local provider.");
        }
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
          pendingTurnSources: null,
          updatedAt: new Date().toISOString(),
        };
        return {
          sessions: replaceAgentChatSession(sessions, blocked),
          result: blocked,
        };
      },
    });
    endLiveTurn(session.id);
    yield* clearBrowserLocalCompleteEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env,
    });
    recordAgentTurnMetric({ turnType: "local_model", outcome: "error" });
    return saved;
  });
