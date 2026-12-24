/** Agent Chat send-turn POST action. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import { normalizeRepositoryInput } from "@/lib/managed/live/agent-chat-provision";
import {
  sendAgentChatTurnEffect,
  takeBrowserLocalComplete,
} from "@/lib/managed/live/agent-chat-turn";

import type { AgentChatActionContext } from "./types";

export async function handleSendAgentChatTurn(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const repository = normalizeRepositoryInput(
    body.repository?.fullName
      ? {
          fullName: body.repository.fullName,
          ref: body.repository.ref ?? null,
        }
      : null,
    { env: process.env }
  );

  const exit = await Effect.runPromiseExit(
    sendAgentChatTurnEffect({
      prompt: body.prompt ?? "",
      sessionId: body.sessionId,
      providerId: body.providerId,
      modelId: body.modelId,
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      detach: true,
      changeAgent: body.changeAgent === true,
      repository,
      repositoryId: body.repositoryId?.trim() || null,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not send message") },
      { status: 400 }
    );
  }
  return NextResponse.json({
    session: exit.value,
    source: "live",
    browserComplete: takeBrowserLocalComplete(exit.value.id),
  });
}
