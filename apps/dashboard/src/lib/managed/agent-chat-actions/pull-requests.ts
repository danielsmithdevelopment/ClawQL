/** Agent Chat pull-request POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { sessionCanApprove } from "@/lib/api-auth";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import { requestOpenAgentChatPullRequestEffect } from "@/lib/managed/live/agent-chat-pr";
import { watchAgentChatPullRequestChecksEffect } from "@/lib/managed/live/agent-chat-pr-watch";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import {
  HostedExecutionBlockedError,
  hostedExecutionBlockedBody,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

export async function handleOpenPullRequest(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  const sessionId = body.sessionId?.trim();
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId });
  if (!allowed.ok) return allowed.response;
  const hosted = isHostedExecutionBlocked(process.env);
  if (!sessionCanApprove(auth.session)) {
    if (!hosted) {
      return NextResponse.json({ error: "Approver role required" }, { status: 403 });
    }
    const existing = allowed.session;
    if (!existing.runnerId?.trim()) {
      return NextResponse.json(hostedExecutionBlockedBody(), { status: 409 });
    }
    if (existing.createdByUserId?.trim() !== auth.session.userId.trim()) {
      return NextResponse.json(
        { error: "Only the thread owner may use this control." },
        { status: 403 }
      );
    }
  }
  const exit = await Effect.runPromiseExit(
    requestOpenAgentChatPullRequestEffect({
      sessionId,
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      repository: body.repository?.fullName ?? body.fullName ?? null,
      branch: body.branch ?? null,
      base: body.base ?? null,
      title: body.title ?? null,
      body: typeof body.body === "string" ? body.body : null,
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    if (first instanceof HostedExecutionBlockedError) {
      return NextResponse.json(hostedExecutionBlockedBody(), { status: 409 });
    }
    if (first instanceof RunnerControlError) {
      return NextResponse.json(
        { error: first.message, ...(first.code ? { code: first.code } : {}) },
        { status: first.status }
      );
    }
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not park pull request approval") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleWatchPullRequest(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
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
