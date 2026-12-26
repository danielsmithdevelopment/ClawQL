/** Agent Chat memory controls POST actions (T15 step 6). */
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { sessionIsAdmin } from "@/lib/api-auth";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import { saveAgentChatMessageToMemoryEffect } from "@/lib/managed/live/agent-chat-save-memory";
import {
  isAgentChatSessionForbiddenError,
  setAgentChatSessionMemoryEnabledEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";

import type { AgentChatActionContext } from "./types";

export async function handleSetMemoryEnabled(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  const sessionId = body.sessionId?.trim() || "";
  if (!sessionId || typeof body.memoryEnabled !== "boolean") {
    return NextResponse.json(
      { error: "sessionId and boolean memoryEnabled are required" },
      { status: 400 }
    );
  }
  const exit = await Effect.runPromiseExit(
    setAgentChatSessionMemoryEnabledEffect({
      sessionId,
      memoryEnabled: body.memoryEnabled,
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    const message = effectExitFailureMessage(exit, "Could not update memory setting");
    const status = isAgentChatSessionForbiddenError(first)
      ? 403
      : message === "Session not found"
        ? 404
        : 400;
    return NextResponse.json({ error: message }, { status });
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}

export async function handleSaveToMemory(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  const sessionId = body.sessionId?.trim() || "";
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const visibility =
    body.visibility === "org"
      ? "org"
      : body.visibility === "private" || !body.visibility
        ? "private"
        : null;
  if (!visibility) {
    return NextResponse.json({ error: "visibility must be private or org" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    saveAgentChatMessageToMemoryEffect({
      orgId: auth.session.orgId,
      sessionId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
      title: body.title ?? "",
      content: body.content ?? "",
      visibility,
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    const message = effectExitFailureMessage(exit, "Could not save note to memory");
    const status = isAgentChatSessionForbiddenError(first)
      ? 403
      : message === "Session not found"
        ? 404
        : 400;
    return NextResponse.json({ error: message }, { status });
  }
  return NextResponse.json({ ...exit.value, source: "live" });
}
