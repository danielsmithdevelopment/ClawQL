import { Effect } from "effect";
import { NextResponse } from "next/server";

import {
  requireManagedAdminSession,
  requireManagedOrgSession,
  sessionIsAdmin,
} from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import {
  createAgentChatAutomationEffect,
  ensureAgentChatAutomationTicker,
  listAgentChatAutomationsEffect,
  tickAgentChatAutomationsEffect,
  toPublicAutomation,
  type AgentChatAutomationKind,
} from "@/lib/managed/live/agent-chat-automations";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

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

  ensureAgentChatAutomationTicker(auth.session.orgId);
  const listed = await Effect.runPromiseExit(
    listAgentChatAutomationsEffect({ orgId: auth.session.orgId })
  );
  if (listed._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(listed, "Could not load automations") },
      { status: 500 }
    );
  }
  const admin = sessionIsAdmin(auth.session);
  return NextResponse.json({
    automations: listed.value.automations.map((row) =>
      toPublicAutomation(row, { includeWebhookSecret: admin })
    ),
    triggers: listed.value.triggers,
    source: "live",
    scheduler: "in-process",
  });
}

export async function POST(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "agent-chat",
    userId: admin.session.userId,
  });
  if (limited) return limited;

  ensureAgentChatAutomationTicker(admin.session.orgId);

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    kind?: string;
    name?: string;
    repositoryId?: string;
    providerId?: string;
    modelId?: string;
    prompt?: string;
    intervalMs?: number;
  };

  if (body.action === "tick") {
    const exit = await Effect.runPromiseExit(
      tickAgentChatAutomationsEffect({ orgId: admin.session.orgId })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not tick schedules") },
        { status: 500 }
      );
    }
    return NextResponse.json({ fired: exit.value, source: "live", scheduler: "in-process" });
  }

  const kind: AgentChatAutomationKind | null =
    body.kind === "schedule" || body.kind === "webhook" ? body.kind : null;
  if (!kind) {
    return NextResponse.json({ error: "kind must be schedule or webhook" }, { status: 400 });
  }
  if (!body.repositoryId?.trim()) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }

  const exit = await Effect.runPromiseExit(
    createAgentChatAutomationEffect({
      orgId: admin.session.orgId,
      actor: admin.session.email || admin.session.userId,
      actorUserId: admin.session.userId,
      kind,
      name: body.name ?? null,
      repositoryId: body.repositoryId.trim(),
      providerId: body.providerId ?? "",
      modelId: body.modelId ?? "",
      prompt: body.prompt ?? "",
      intervalMs: body.intervalMs ?? null,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not create automation") },
      { status: 400 }
    );
  }
  return NextResponse.json({
    automation: toPublicAutomation(exit.value, { includeWebhookSecret: true }),
    source: "live",
  });
}
