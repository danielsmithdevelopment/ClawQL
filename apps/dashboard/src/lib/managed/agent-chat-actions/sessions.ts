/** Agent Chat session lifecycle POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { sessionIsAdmin } from "@/lib/api-auth";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  previewRevertAgentChatTurnEffect,
  revertAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-revert";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import {
  HostedExecutionBlockedError,
  hostedExecutionBlockedBody,
} from "@/lib/managed/live/hosted-execution-guard";
import { stopAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import {
  AgentChatSessionForbiddenError,
  archiveAgentChatSessionEffect,
  delegateAgentChatSessionEffect,
  deleteAgentChatSessionEffect,
  forkAgentChatSessionEffect,
  renameAgentChatSessionEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";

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

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

export async function handleRenameSession(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    renameAgentChatSessionEffect({
      sessionId: body.sessionId.trim(),
      title: body.title ?? "",
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not rename the session") },
      { status: isSessionForbiddenExit(exit) ? 403 : 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleArchiveSession(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    archiveAgentChatSessionEffect({
      sessionId: body.sessionId.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not archive the session") },
      { status: isSessionForbiddenExit(exit) ? 403 : 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleDeleteSession(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    deleteAgentChatSessionEffect({
      sessionId: body.sessionId.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not delete the session") },
      { status: isSessionForbiddenExit(exit) ? 403 : 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleForkSession(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    forkAgentChatSessionEffect({
      sessionId: body.sessionId.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
      handoff: body.handoff === true,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not fork the session") },
      { status: isSessionForbiddenExit(exit) ? 403 : 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleDelegateSession(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    delegateAgentChatSessionEffect({
      sessionId: body.sessionId.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not start a child thread") },
      { status: isSessionForbiddenExit(exit) ? 403 : 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handlePreviewRevertTurn(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.checkpointRef?.trim()) {
    return NextResponse.json(
      { error: "sessionId and checkpointRef are required" },
      { status: 400 }
    );
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const exit = await Effect.runPromiseExit(
    previewRevertAgentChatTurnEffect({
      sessionId: body.sessionId.trim(),
      checkpointRef: body.checkpointRef.trim(),
      orgId: auth.session.orgId,
      actorUserId: auth.session.userId,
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
      { error: effectExitFailureMessage(exit, "Could not preview rewind") },
      { status: 400 }
    );
  }
  return NextResponse.json({ preview: exit.value, source: "live" });
}

export async function handleRevertTurn(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.checkpointRef?.trim()) {
    return NextResponse.json(
      { error: "sessionId and checkpointRef are required" },
      { status: 400 }
    );
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const exit = await Effect.runPromiseExit(
    revertAgentChatTurnEffect({
      sessionId: body.sessionId.trim(),
      checkpointRef: body.checkpointRef.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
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
      { error: effectExitFailureMessage(exit, "Could not revert the turn") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleStopTurn(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const exit = await Effect.runPromiseExit(
    stopAgentChatTurnEffect({
      sessionId: body.sessionId.trim(),
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not stop the turn") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}
