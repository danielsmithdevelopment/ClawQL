/** Agent Chat local-reply POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { sessionIsAdmin } from "@/lib/api-auth";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  claimBrowserLocalCompleteEffect,
  recordBrowserLocalFailureEffect,
  recordBrowserLocalReplyEffect,
} from "@/lib/managed/live/agent-chat-turn";
import { AgentChatSessionForbiddenError } from "@/lib/managed/live/agent-chat-session-lifecycle";

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

function isSessionForbiddenExit(exit: {
  readonly _tag: "Failure";
  readonly cause: unknown;
}): boolean {
  const first = firstEffectFailureError(exit.cause);
  if (first instanceof AgentChatSessionForbiddenError) return true;
  if (!first || typeof first !== "object") return false;
  const name = "name" in first ? String((first as { name?: unknown }).name ?? "") : "";
  const tag = "_tag" in first ? String((first as { _tag?: unknown })._tag ?? "") : "";
  return name === "AgentChatSessionForbiddenError" || tag === "AgentChatSessionForbiddenError";
}

export async function handleClaimLocalComplete(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.claimId?.trim()) {
    return NextResponse.json({ error: "sessionId and claimId are required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const claimed = await Effect.runPromiseExit(
    claimBrowserLocalCompleteEffect({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      actorUserId: auth.session.userId,
      claimId: body.claimId.trim(),
    })
  );
  if (claimed._tag === "Failure") {
    return NextResponse.json({ browserComplete: null, source: "live" });
  }
  return NextResponse.json({ browserComplete: claimed.value, source: "live" });
}

export async function handleRecordLocalReply(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.reply?.trim()) {
    return NextResponse.json({ error: "sessionId and reply are required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const recorded = await Effect.runPromiseExit(
    recordBrowserLocalReplyEffect({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      reply: body.reply,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (recorded._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(recorded, "Could not record the local reply") },
      { status: isSessionForbiddenExit(recorded) ? 403 : 400 }
    );
  }
  return NextResponse.json({ session: recorded.value, source: "live" });
}

export async function handleRecordLocalFailure(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.reason?.trim()) {
    return NextResponse.json({ error: "sessionId and reason are required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const recorded = await Effect.runPromiseExit(
    recordBrowserLocalFailureEffect({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      reason: body.reason,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (recorded._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(recorded, "Could not record the local failure") },
      { status: isSessionForbiddenExit(recorded) ? 403 : 400 }
    );
  }
  return NextResponse.json({ session: recorded.value, source: "live" });
}
