import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  acceptAgentChatWebhookEffect,
  AgentChatWebhookAuthError,
} from "@/lib/managed/live/agent-chat-automations";
import {
  hostedExecutionBlockedBody,
  isHostedExecutionBlockedError,
} from "@/lib/managed/live/hosted-execution-guard";

export const runtime = "nodejs";

function tokenFromRequest(req: Request): string | null {
  const url = new URL(req.url);
  const query = url.searchParams.get("token")?.trim();
  if (query) return query;
  const header = req.headers.get("x-clawql-webhook-token")?.trim();
  return header || null;
}

function isWebhookAuthFailure(cause: unknown): boolean {
  const first = firstEffectFailureError(cause);
  if (first instanceof AgentChatWebhookAuthError) return true;
  if (!first || typeof first !== "object") {
    return typeof first === "string" && /token missing|token wrong/i.test(first);
  }
  const name = "name" in first ? String((first as { name?: unknown }).name ?? "") : "";
  const message = first instanceof Error ? first.message : "";
  return name === "AgentChatWebhookAuthError" || /token missing|token wrong/i.test(message);
}

async function handle(req: Request, automationId: string): Promise<NextResponse> {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const token = tokenFromRequest(req);
  const exit = await Effect.runPromiseExit(
    acceptAgentChatWebhookEffect({
      automationId,
      token,
    })
  );
  if (exit._tag === "Failure") {
    if (isWebhookAuthFailure(exit.cause)) {
      return NextResponse.json({ error: "Webhook token missing or wrong" }, { status: 401 });
    }
    if (isHostedExecutionBlockedError(firstEffectFailureError(exit.cause))) {
      return NextResponse.json(hostedExecutionBlockedBody(), { status: 409 });
    }
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Webhook refused") },
      { status: 400 }
    );
  }
  return NextResponse.json({
    trigger: exit.value,
    source: "live",
  });
}

export async function POST(req: Request, context: { params: Promise<{ automationId: string }> }) {
  const { automationId } = await context.params;
  return handle(req, automationId);
}

export async function GET(req: Request, context: { params: Promise<{ automationId: string }> }) {
  const { automationId } = await context.params;
  return handle(req, automationId);
}
