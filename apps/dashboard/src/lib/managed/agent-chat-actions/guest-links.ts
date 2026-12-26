/** Agent Chat guest-link POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { sessionIsAdmin } from "@/lib/api-auth";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  AgentChatGuestLinkError,
  createAgentChatGuestLinkEffect,
  revokeAgentChatGuestLinkEffect,
} from "@/lib/managed/live/agent-chat-guest-links";

import type { AgentChatActionContext } from "./types";

export async function handleCreateGuestLink(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const ttlHours =
    typeof body.ttlHours === "number" && Number.isFinite(body.ttlHours) ? body.ttlHours : null;
  const exit = await Effect.runPromiseExit(
    createAgentChatGuestLinkEffect({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      actorUserId: auth.session.userId,
      actor: auth.session.email || auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
      expiresAt: body.expiresAt ?? null,
      ttlMs: ttlHours != null ? ttlHours * 60 * 60 * 1000 : null,
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    const status =
      first instanceof AgentChatGuestLinkError
        ? first.status
        : first && typeof first === "object" && "status" in first
          ? Number((first as { status?: unknown }).status) || 400
          : 400;
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not create a guest link") },
      { status }
    );
  }
  return NextResponse.json({
    link: exit.value.link,
    token: exit.value.token,
    path: exit.value.path,
    source: "live",
  });
}

export async function handleRevokeGuestLink(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim() || !body.linkId?.trim()) {
    return NextResponse.json({ error: "sessionId and linkId are required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    revokeAgentChatGuestLinkEffect({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      linkId: body.linkId.trim(),
      actorUserId: auth.session.userId,
      actor: auth.session.email || auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    const status =
      first instanceof AgentChatGuestLinkError
        ? first.status
        : first && typeof first === "object" && "status" in first
          ? Number((first as { status?: unknown }).status) || 400
          : 400;
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not revoke the guest link") },
      { status }
    );
  }
  return NextResponse.json({ link: exit.value, source: "live" });
}
