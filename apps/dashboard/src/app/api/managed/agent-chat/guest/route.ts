import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  AgentChatGuestLinkError,
  readAgentChatGuestViewEffect,
  refuseAgentChatGuestWrite,
} from "@/lib/managed/live/agent-chat-guest-links";
import {
  clientIpFromRequest,
  enforceManagedRateLimitAsync,
  UNKNOWN_CLIENT_IP,
} from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function managedOnly(): NextResponse | null {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

function guestErrorStatus(exit: { readonly _tag: "Failure"; readonly cause: unknown }): number {
  const first = firstEffectFailureError(exit.cause);
  if (first instanceof AgentChatGuestLinkError) return first.status;
  if (first && typeof first === "object" && "status" in first) {
    const status = (first as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return 404;
}

function guestTokenFromRequest(req: Request): { orgId: string; token: string } {
  const url = new URL(req.url);
  const header = req.headers.get("x-clawql-guest-token")?.trim() ?? "";
  return {
    orgId: url.searchParams.get("org")?.trim() || url.searchParams.get("orgId")?.trim() || "",
    token: url.searchParams.get("token")?.trim() || header,
  };
}

export async function GET(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const ip = clientIpFromRequest(req);
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "agent-chat-guest",
    userId: ip === UNKNOWN_CLIENT_IP ? "agent-chat-guest" : ip,
  });
  if (limited) return limited;
  const { orgId, token } = guestTokenFromRequest(req);
  const exit = await Effect.runPromiseExit(
    readAgentChatGuestViewEffect({ orgId, token, env: process.env })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Guest link is not valid") },
      { status: guestErrorStatus(exit) }
    );
  }
  return NextResponse.json({ view: exit.value, source: "live" });
}

export async function POST(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const refused = refuseAgentChatGuestWrite();
  return NextResponse.json({ error: refused.message }, { status: refused.status });
}

export async function PUT(req: Request) {
  return POST(req);
}

export async function PATCH(req: Request) {
  return POST(req);
}

export async function DELETE(req: Request) {
  return POST(req);
}
