/** Agent Chat send-turn POST action. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  hostedExecutionBlockedBody,
  isHostedExecutionBlockedError,
} from "@/lib/managed/live/hosted-execution-guard";
import { normalizeRepositoryInput } from "@/lib/managed/live/agent-chat-provision";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import { peekBrowserLocalCompleteOrNullEffect } from "@/lib/managed/live/agent-chat-browser-local";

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
      runnerId: body.runnerId?.trim() || null,
      projectId: body.projectId?.trim() || null,
      ...(typeof body.memoryEnabled === "boolean" ? { memoryEnabled: body.memoryEnabled } : {}),
    })
  );
  if (exit._tag === "Failure") {
    if (isHostedExecutionBlockedError(firstEffectFailureError(exit.cause))) {
      return NextResponse.json(hostedExecutionBlockedBody(), { status: 409 });
    }
    const message = effectExitFailureMessage(exit, "Could not send message");
    if (/Only the owner can run coding agents/.test(message)) {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
  const browserComplete = await Effect.runPromise(
    peekBrowserLocalCompleteOrNullEffect({
      orgId: auth.session.orgId,
      sessionId: exit.value.id,
      actorUserId: auth.session.userId,
    })
  );
  return NextResponse.json({
    session: exit.value,
    source: "live",
    browserComplete,
  });
}
