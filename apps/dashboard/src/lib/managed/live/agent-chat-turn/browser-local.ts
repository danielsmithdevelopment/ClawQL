/**
 * Browser-local Agent Chat reply and failure recording.
 */
import { Effect } from "effect";

import { takeBrowserLocalComplete } from "@/lib/managed/live/agent-chat-browser-local";
import { endLiveTurn } from "@/lib/managed/live/agent-chat-runtime";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

import { audit, notifyTurnCompleteIfEnabled, saveSession } from "./save";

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
