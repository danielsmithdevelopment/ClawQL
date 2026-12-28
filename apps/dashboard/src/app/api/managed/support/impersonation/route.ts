import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  getActiveImpersonationEffect,
  startImpersonationEffect,
  stopImpersonationEffect,
} from "@/lib/managed/live/impersonation";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

const COOKIE = "clawql-support-impersonation";

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;
  const session = auth.session;
  const active = await Effect.runPromise(
    getActiveImpersonationEffect(session.userId, { orgId: session.orgId })
  );
  return NextResponse.json({
    active,
    canImpersonate: /admin|owner/i.test(session.role),
    actor: {
      userId: session.userId,
      email: session.email,
      role: session.role,
    },
  });
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "impersonation",
    userId: session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: "start" | "stop";
    targetUserId?: string;
    targetEmail?: string;
    targetDisplayName?: string;
    reason?: string;
  };

  if (body.action === "stop") {
    const stopResult = await Effect.runPromise(
      stopImpersonationEffect({
        actorUserId: session.userId,
        actorEmail: session.email,
        orgId: session.orgId,
      })
    );
    // Always clear the cookie / session; surface durable-audit failure without 503.
    const bodyJson = {
      ok: true as const,
      ended: stopResult?.ended ?? null,
      auditWritten: stopResult?.auditWritten ?? true,
      ...(stopResult && !stopResult.auditWritten
        ? { auditError: stopResult.auditError, warning: "durable_audit_write_failed" }
        : {}),
    };
    const res = NextResponse.json(bodyJson, {
      status: stopResult && !stopResult.auditWritten ? 207 : 200,
    });
    res.cookies.set(COOKIE, "", { path: "/", maxAge: 0 });
    return res;
  }

  if (body.action !== "start") {
    return NextResponse.json({ error: "action must be start or stop" }, { status: 400 });
  }

  const result = await Effect.runPromise(
    startImpersonationEffect({
      actor: session,
      targetUserId: body.targetUserId ?? "",
      targetEmail: body.targetEmail ?? "",
      targetDisplayName: body.targetDisplayName ?? body.targetEmail ?? "user",
      reason: body.reason ?? "",
    }).pipe(
      Effect.map((active) => ({ ok: true as const, active })),
      Effect.catch((err: { _tag: string; message: string }) =>
        Effect.succeed({
          ok: false as const,
          status: err._tag === "Forbidden" ? 403 : err._tag === "AuditWriteFailed" ? 503 : 400,
          error: err.message,
        })
      )
    )
  );

  if (!result.ok) {
    if (result.status >= 500) {
      captureManagedServerError(new Error(result.error), {
        route: "/api/managed/support/impersonation",
        method: "POST",
        orgId: session.orgId,
      });
    }
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  const res = NextResponse.json(result);
  res.cookies.set(COOKIE, result.active.id, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: 60 * 60 * 8,
  });
  return res;
}
