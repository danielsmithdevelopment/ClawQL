import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectCauseFailNodes } from "@/lib/effect-exit-message";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  cancelPasskeyRecoveryEffect,
  completePasskeyRecoveryEffect,
  listPasskeyRecoveryEffect,
  PasskeyRecoveryError,
  requestPasskeyRecoveryEffect,
} from "@/lib/managed/live/passkey-recovery";
import {
  clientIpFromRequest,
  enforceManagedRateLimitAsync,
  UNKNOWN_CLIENT_IP,
} from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

function fail(err: unknown): NextResponse {
  if (err instanceof PasskeyRecoveryError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  }
  captureManagedServerError(err, { route: "/api/managed/passkey-recovery", method: "POST" });
  return NextResponse.json({ error: "Recovery request failed" }, { status: 500 });
}

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;
  const requests = await Effect.runPromise(
    listPasskeyRecoveryEffect({ orgId: auth.session.orgId })
  );
  return NextResponse.json({
    requests: requests.map((row) => ({
      id: row.id,
      status: row.status,
      holdUntil: row.holdUntil,
      subjectEmail: row.subjectEmail,
      noticeCount: row.notices.length,
      createdAt: row.createdAt,
      cancelledAt: row.cancelledAt ?? null,
      completedAt: row.completedAt ?? null,
    })),
  });
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    reason?: string;
    requestId?: string;
    orgId?: string;
  };
  const action = body.action?.trim() || "";

  if (action === "complete") {
    const ip = clientIpFromRequest(req);
    const completeLimited = await enforceManagedRateLimitAsync({
      req,
      route: "passkey-recovery",
      userId: ip === UNKNOWN_CLIENT_IP ? "passkey-recovery-complete" : ip,
    });
    if (completeLimited) return completeLimited;
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const orgId = body.orgId?.trim() || "";
    if (!orgId || !body.requestId?.trim()) {
      return NextResponse.json({ error: "orgId and requestId required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      completePasskeyRecoveryEffect({
        orgId,
        requestId: body.requestId.trim(),
        supportToken: token,
      })
    );
    if (exit._tag === "Failure") {
      const err = exit.cause;
      const found = walkRecoveryError(err);
      return fail(found ?? new Error("complete_failed"));
    }
    return NextResponse.json({
      ok: true,
      request: {
        id: exit.value.request.id,
        status: exit.value.request.status,
        completedAt: exit.value.request.completedAt,
      },
      removed: exit.value.removed,
    });
  }

  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "passkey-recovery",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  if (action === "request") {
    const exit = await Effect.runPromiseExit(
      requestPasskeyRecoveryEffect({
        orgId: auth.session.orgId,
        subjectId: auth.session.userId,
        subjectEmail: auth.session.email,
        requestedBy: auth.session.email || auth.session.userId,
        reason: body.reason ?? "",
      })
    );
    if (exit._tag === "Failure")
      return fail(walkRecoveryError(exit.cause) ?? new Error("request_failed"));
    return NextResponse.json({
      ok: true,
      request: {
        id: exit.value.id,
        status: exit.value.status,
        holdUntil: exit.value.holdUntil,
        noticeCount: exit.value.notices.length,
        noticesSent: exit.value.noticesSent,
      },
    });
  }

  if (action === "cancel") {
    const exit = await Effect.runPromiseExit(
      cancelPasskeyRecoveryEffect({
        orgId: auth.session.orgId,
        requestId: body.requestId ?? "",
        cancelledBy: auth.session.email || auth.session.userId,
      })
    );
    if (exit._tag === "Failure")
      return fail(walkRecoveryError(exit.cause) ?? new Error("cancel_failed"));
    return NextResponse.json({
      ok: true,
      request: {
        id: exit.value.id,
        status: exit.value.status,
        cancelledAt: exit.value.cancelledAt,
      },
    });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}

function asRecoveryError(cause: unknown): PasskeyRecoveryError | null {
  if (cause instanceof PasskeyRecoveryError) return cause;
  if (!cause || typeof cause !== "object") return null;
  const rec = cause as { name?: unknown; message?: unknown; status?: unknown; code?: unknown };
  if (
    rec.name === "PasskeyRecoveryError" &&
    typeof rec.message === "string" &&
    typeof rec.status === "number" &&
    typeof rec.code === "string"
  ) {
    return new PasskeyRecoveryError(rec.message, rec.status, rec.code);
  }
  return null;
}

function walkRecoveryError(cause: unknown): PasskeyRecoveryError | null {
  const direct = asRecoveryError(cause);
  if (direct) return direct;
  if (cause && typeof cause === "object") {
    if ("error" in cause) {
      const hit = walkRecoveryError((cause as { error: unknown }).error);
      if (hit) return hit;
    }
    if ("failure" in cause) {
      const hit = walkRecoveryError((cause as { failure: unknown }).failure);
      if (hit) return hit;
    }
    for (const node of effectCauseFailNodes(cause)) {
      const hit = walkRecoveryError(node);
      if (hit) return hit;
    }
  }
  return null;
}
