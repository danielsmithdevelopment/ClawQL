import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession, sessionCanApprove } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import { listOfficialCodingAgentsEffect } from "@/lib/managed/live/agent-chat-inventory";
import {
  decideAgentChatPermissionEffect,
  sendAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-turn";
import {
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
} from "@/lib/managed/live/agent-session-journal";
import { enforceManagedRateLimit } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function managedOnly(): NextResponse | null {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

export async function GET(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId")?.trim();
  const agents = await Effect.runPromise(listOfficialCodingAgentsEffect());
  const inventory = agents.map((row) => ({
    id: row.id,
    label: row.label,
    present: row.present,
    launchReady: row.id === "cursor" && Boolean(row.resolvedPath?.endsWith("/agent")),
  }));

  if (sessionId) {
    const exit = await Effect.runPromiseExit(
      getAgentChatSessionEffect({ id: sessionId, orgId: auth.session.orgId }),
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not load session", detail: effectExitFailureMessage(exit) },
        { status: 500 },
      );
    }
    if (!exit.value) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ session: exit.value, agents: inventory, source: "live" });
  }

  const exit = await Effect.runPromiseExit(
    listAgentChatSessionsEffect({ orgId: auth.session.orgId }),
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: "Could not load sessions", detail: effectExitFailureMessage(exit) },
      { status: 500 },
    );
  }
  return NextResponse.json({ sessions: exit.value, agents: inventory, source: "live" });
}

export async function POST(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const limited = enforceManagedRateLimit({
    req,
    route: "agent-chat",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    prompt?: string;
    sessionId?: string;
    permissionId?: string;
    decision?: "allow-once" | "reject-once";
  };

  if (body.action === "decide_permission") {
    if (!sessionCanApprove(auth.session)) {
      return NextResponse.json({ error: "Approver role required" }, { status: 403 });
    }
    if (!body.permissionId?.trim() || (body.decision !== "allow-once" && body.decision !== "reject-once")) {
      return NextResponse.json(
        { error: "permissionId and decision are required" },
        { status: 400 },
      );
    }
    const exit = await Effect.runPromiseExit(
      decideAgentChatPermissionEffect({
        permissionId: body.permissionId.trim(),
        decision: body.decision,
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
      }),
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Decision failed") },
        { status: 400 },
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  const exit = await Effect.runPromiseExit(
    sendAgentChatTurnEffect({
      prompt: body.prompt ?? "",
      sessionId: body.sessionId,
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
    }),
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not send message") },
      { status: 400 },
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}
