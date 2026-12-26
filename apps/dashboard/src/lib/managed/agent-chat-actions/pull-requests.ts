/** Agent Chat pull-request POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { sessionCanApprove } from "@/lib/api-auth";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import { requestOpenAgentChatPullRequestEffect } from "@/lib/managed/live/agent-chat-pr";
import { watchAgentChatPullRequestChecksEffect } from "@/lib/managed/live/agent-chat-pr-watch";

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

export async function handleOpenPullRequest(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!sessionCanApprove(auth.session)) {
    return NextResponse.json({ error: "Approver role required" }, { status: 403 });
  }
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const exit = await Effect.runPromiseExit(
    requestOpenAgentChatPullRequestEffect({
      sessionId: body.sessionId.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not park pull request approval") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleWatchPullRequest(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const exit = await Effect.runPromiseExit(
    watchAgentChatPullRequestChecksEffect({
      sessionId: body.sessionId.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not read pull request checks") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}
