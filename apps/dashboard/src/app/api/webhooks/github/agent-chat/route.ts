import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  AgentChatGithubWebhookError,
  receiveAgentChatGithubWebhookEffect,
} from "@/lib/managed/live/agent-chat-pr-webhook";
import {
  hostedExecutionBlockedBody,
  isHostedExecutionBlockedError,
} from "@/lib/managed/live/hosted-execution-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GitHub webhook for Agent Chat pull request follow-through.
 * Signature is the only credential. Console cookies are not accepted as a substitute.
 */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const rawBody = Buffer.from(await req.arrayBuffer());
  const exit = await Effect.runPromiseExit(
    receiveAgentChatGithubWebhookEffect({
      rawBody,
      headers: {
        signature256: req.headers.get("x-hub-signature-256"),
        event: req.headers.get("x-github-event"),
        delivery: req.headers.get("x-github-delivery"),
      },
    })
  );

  if (exit._tag === "Failure") {
    const tagged = firstEffectFailureError(exit.cause);
    if (tagged instanceof AgentChatGithubWebhookError) {
      return NextResponse.json({ error: tagged.reason }, { status: tagged.status });
    }
    if (isHostedExecutionBlockedError(tagged)) {
      return NextResponse.json(hostedExecutionBlockedBody(), { status: 409 });
    }
    return NextResponse.json({ error: "GitHub webhook refused" }, { status: 400 });
  }

  return NextResponse.json(exit.value);
}
