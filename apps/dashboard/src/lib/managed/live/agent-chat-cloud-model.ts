/**
 * Cloud-model Agent Chat turns.
 * T14 has not wired a provider yet: refuse the turn. Do not call a model,
 * read API keys, or invent a reply.
 */
import { Effect } from "effect";

import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

import { audit, savedAuditId, saveSession } from "./agent-chat-turn/save";

export const CLOUD_MODEL_UNAVAILABLE_MESSAGE = "Cloud models are not available yet.";

export const refuseCloudModelAgentChatTurnEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const reason = CLOUD_MODEL_UNAVAILABLE_MESSAGE;
    const wormEntryId = savedAuditId(
      yield* Effect.promise(() =>
        audit(input.orgId, input.actor, "agent_chat.unavailable", reason, "warn", input.env)
      )
    );
    const blocked = {
      ...appendAgentChatActivity(
        appendAgentChatMessage(input.session, "system", reason),
        "status",
        "Cloud models unavailable",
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
      try: () => saveSession(input.orgId, input.env, blocked),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });
