import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession, sessionIsAdmin } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  issuePairingCodeEffect,
  listRunnersEffect,
  publicRunnerView,
  renameRunnerEffect,
  revokeRunnerEffect,
  RunnerStoreError,
} from "@/lib/managed/live/runners";
import { blockSessionsForRevokedRunnerEffect } from "@/lib/managed/live/agent-chat-turn/hosted-runner-turn";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function guard() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

function runnerErrorResponse(cause: unknown): NextResponse {
  const first = firstEffectFailureError(cause);
  if (first instanceof RunnerStoreError) {
    if (first.reason === "unavailable") {
      return NextResponse.json({ error: first.message }, { status: 503 });
    }
    if (first.reason === "forbidden") {
      return NextResponse.json({ error: first.message }, { status: 403 });
    }
    if (first.reason === "not_found") {
      return NextResponse.json({ error: first.message }, { status: 404 });
    }
    if (first.reason === "invalid_label") {
      return NextResponse.json({ error: first.message }, { status: 400 });
    }
  }
  return NextResponse.json({ error: "Could not update computers" }, { status: 400 });
}

export async function GET(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "runners",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const isAdmin = sessionIsAdmin(auth.session);
  const listed = await Effect.runPromiseExit(listRunnersEffect({ orgId: auth.session.orgId }));
  if (listed._tag === "Failure") return runnerErrorResponse(listed.cause);

  const now = new Date();
  const runners = listed.value
    .filter((row) => isAdmin || row.ownerUserId === auth.session.userId)
    .map((row) => publicRunnerView(row, { actorUserId: auth.session.userId, now }));

  return NextResponse.json({ runners });
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "runners",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    runnerId?: string;
    label?: string;
  };
  const actor = auth.session.displayName || auth.session.email || auth.session.userId;
  const isAdmin = sessionIsAdmin(auth.session);

  if (body.action === "issue_code") {
    const issued = await Effect.runPromiseExit(
      issuePairingCodeEffect({
        orgId: auth.session.orgId,
        ownerUserId: auth.session.userId,
      })
    );
    if (issued._tag === "Failure") return runnerErrorResponse(issued.cause);
    await Effect.runPromise(
      appendManagedAuditRuntimeEffect({
        orgId: auth.session.orgId,
        actor,
        action: "runner.issue",
        outcome: "Issued a computer pairing code",
        tone: "ok",
      })
    );
    return NextResponse.json({
      code: issued.value.code,
      expiresAt: issued.value.expiresAt,
      command: issued.value.command,
    });
  }

  if (body.action === "revoke") {
    const runnerId = body.runnerId?.trim() ?? "";
    if (!runnerId) {
      return NextResponse.json({ error: "runnerId required" }, { status: 400 });
    }
    const revoked = await Effect.runPromiseExit(
      revokeRunnerEffect({
        orgId: auth.session.orgId,
        runnerId,
        actorUserId: auth.session.userId,
        actorIsAdmin: isAdmin,
      })
    );
    if (revoked._tag === "Failure") return runnerErrorResponse(revoked.cause);
    await Effect.runPromise(
      blockSessionsForRevokedRunnerEffect({
        orgId: auth.session.orgId,
        runnerId: revoked.value.id,
      })
    ).catch(() => undefined);
    await Effect.runPromise(
      appendManagedAuditRuntimeEffect({
        orgId: auth.session.orgId,
        actor,
        action: "runner.revoke",
        outcome: `Disconnected computer ${revoked.value.id}`,
        tone: "warn",
      })
    );
    return NextResponse.json({ ok: true, runnerId: revoked.value.id });
  }

  if (body.action === "rename") {
    const runnerId = body.runnerId?.trim() ?? "";
    if (!runnerId) {
      return NextResponse.json({ error: "runnerId required" }, { status: 400 });
    }
    const renamed = await Effect.runPromiseExit(
      renameRunnerEffect({
        orgId: auth.session.orgId,
        runnerId,
        actorUserId: auth.session.userId,
        label: body.label ?? "",
      })
    );
    if (renamed._tag === "Failure") return runnerErrorResponse(renamed.cause);
    await Effect.runPromise(
      appendManagedAuditRuntimeEffect({
        orgId: auth.session.orgId,
        actor,
        action: "runner.rename",
        outcome: `Renamed computer ${renamed.value.id}`,
        tone: "ok",
      })
    );
    return NextResponse.json({
      runner: publicRunnerView(renamed.value, { actorUserId: auth.session.userId }),
    });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
