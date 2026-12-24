/** Agent Chat local-reply POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import {
  recordBrowserLocalFailureEffect,
  recordBrowserLocalReplyEffect,
} from "@/lib/managed/live/agent-chat-turn";

import type { AgentChatActionContext } from "./types";

export async function handleRecordLocalReply(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.reply?.trim()) {
    return NextResponse.json({ error: "sessionId and reply are required" }, { status: 400 });
  }
  const recorded = await Effect.runPromiseExit(
    recordBrowserLocalReplyEffect({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      reply: body.reply,
      actor: auth.session.email || auth.session.userId,
    })
  );
  if (recorded._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(recorded, "Could not record the local reply") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: recorded.value, source: "live" });
}

export async function handleRecordLocalFailure(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.reason?.trim()) {
    return NextResponse.json({ error: "sessionId and reason are required" }, { status: 400 });
  }
  const recorded = await Effect.runPromiseExit(
    recordBrowserLocalFailureEffect({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      reason: body.reason,
      actor: auth.session.email || auth.session.userId,
    })
  );
  if (recorded._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(recorded, "Could not record the local failure") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: recorded.value, source: "live" });
}
