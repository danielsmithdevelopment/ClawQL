/** Shared HTTP authorization helper for Agent Chat POST actions targeting a thread. */
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { sessionIsAdmin } from "@/lib/api-auth";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  isAgentChatSessionForbiddenError,
  loadAuthorizedAgentChatSessionEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";

import type { AgentChatOrgAuth } from "./types";

export async function authorizeActionSession(input: {
  readonly auth: AgentChatOrgAuth;
  readonly sessionId: string;
}): Promise<
  | { readonly ok: true; readonly session: AgentChatSession }
  | { readonly ok: false; readonly response: NextResponse }
> {
  const exit = await Effect.runPromiseExit(
    loadAuthorizedAgentChatSessionEffect({
      sessionId: input.sessionId,
      orgId: input.auth.session.orgId,
      actorUserId: input.auth.session.userId,
      isAdmin: sessionIsAdmin(input.auth.session),
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    if (isAgentChatSessionForbiddenError(first)) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: effectExitFailureMessage(exit, "Forbidden") },
          { status: 403 }
        ),
      };
    }
    return {
      ok: false,
      response: NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not load session") },
        { status: 500 }
      ),
    };
  }
  if (!exit.value) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Session not found" }, { status: 404 }),
    };
  }
  return { ok: true, session: exit.value };
}
