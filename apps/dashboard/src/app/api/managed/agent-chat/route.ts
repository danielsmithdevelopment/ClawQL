import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession, sessionCanApprove } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import { getAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { listAgentChatDiffEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import { revertAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-revert";
import {
  decideAgentChatPermissionEffect,
  listAgentChatProvidersEffect,
  reattachAgentChatSessionEffect,
  sendAgentChatTurnEffect,
  stopAgentChatTurnEffect,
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
  const checkpointRef = url.searchParams.get("checkpointRef")?.trim();
  const diffScopeRaw = url.searchParams.get("diffScope")?.trim();
  const hideWhitespace = url.searchParams.get("hideWhitespace") === "1";
  const personOnly = url.searchParams.get("personOnly") === "1";
  const providers = await Effect.runPromise(
    listAgentChatProvidersEffect(process.env, auth.session.orgId)
  );

  if (
    sessionId &&
    (diffScopeRaw === "turn" || diffScopeRaw === "branch" || diffScopeRaw === "unstaged")
  ) {
    const exit = await Effect.runPromiseExit(
      listAgentChatDiffEffect({
        sessionId,
        scope: diffScopeRaw,
        checkpointRef: checkpointRef || null,
        hideWhitespace,
        personOnly,
        orgId: auth.session.orgId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not load diff", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    return NextResponse.json({ ...exit.value, providers, source: "live" });
  }

  if (sessionId && checkpointRef) {
    const exit = await Effect.runPromiseExit(
      getAgentChatCheckpointEffect({
        sessionId,
        checkpointId: checkpointRef,
        orgId: auth.session.orgId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not load checkpoint", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    if (!exit.value) {
      return NextResponse.json({ error: "Checkpoint not found" }, { status: 404 });
    }
    return NextResponse.json({ checkpoint: exit.value, providers, source: "live" });
  }

  if (sessionId) {
    const exit = await Effect.runPromiseExit(
      getAgentChatSessionEffect({ id: sessionId, orgId: auth.session.orgId }).pipe(
        Effect.flatMap((session) => {
          if (!session) return Effect.succeed(null);
          // Track D4: reopen mid-turn reattaches to a remote runner without stop_turn.
          return reattachAgentChatSessionEffect({
            session,
            orgId: auth.session.orgId,
          }).pipe(Effect.orElseSucceed(() => session));
        })
      )
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not load session", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    if (!exit.value) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ session: exit.value, providers, source: "live" });
  }

  const exit = await Effect.runPromiseExit(
    listAgentChatSessionsEffect({ orgId: auth.session.orgId })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: "Could not load sessions", detail: effectExitFailureMessage(exit) },
      { status: 500 }
    );
  }
  return NextResponse.json({ sessions: exit.value, providers, source: "live" });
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
    providerId?: string;
    modelId?: string;
    permissionId?: string;
    decision?: "allow-once" | "reject-once";
    changeAgent?: boolean;
    checkpointRef?: string;
  };

  if (body.action === "revert_turn") {
    if (!body.sessionId?.trim() || !body.checkpointRef?.trim()) {
      return NextResponse.json(
        { error: "sessionId and checkpointRef are required" },
        { status: 400 }
      );
    }
    const exit = await Effect.runPromiseExit(
      revertAgentChatTurnEffect({
        sessionId: body.sessionId.trim(),
        checkpointRef: body.checkpointRef.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not revert the turn") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "stop_turn") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      stopAgentChatTurnEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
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

  if (body.action === "decide_permission") {
    if (!sessionCanApprove(auth.session)) {
      return NextResponse.json({ error: "Approver role required" }, { status: 403 });
    }
    if (
      !body.permissionId?.trim() ||
      (body.decision !== "allow-once" && body.decision !== "reject-once")
    ) {
      return NextResponse.json(
        { error: "permissionId and decision are required" },
        { status: 400 }
      );
    }
    const exit = await Effect.runPromiseExit(
      decideAgentChatPermissionEffect({
        permissionId: body.permissionId.trim(),
        decision: body.decision,
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Decision failed") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  const exit = await Effect.runPromiseExit(
    sendAgentChatTurnEffect({
      prompt: body.prompt ?? "",
      sessionId: body.sessionId,
      providerId: body.providerId,
      modelId: body.modelId,
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      detach: true,
      changeAgent: body.changeAgent === true,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not send message") },
      { status: 400 }
    );
  }
  return NextResponse.json({ session: exit.value, source: "live" });
}
