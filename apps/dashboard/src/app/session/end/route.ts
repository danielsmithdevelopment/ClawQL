import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { postSessionEnd } from "@/lib/managed/e2e/handlers";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  applyDeviceSessionCookie,
  endSingleConsoleSessionEffect,
} from "@/lib/managed/live/console-sessions";
import { runHarnessOrLive } from "@/lib/managed/prod-shaped-route";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Production per-device Sign out — revokes other Supabase sessions + audits. */
async function liveSessionEnd(req: Request): Promise<Response> {
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "session-control",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  let body: { sessionId?: string; person?: string } = {};
  try {
    body = (await req.json()) as { sessionId?: string; person?: string };
  } catch {
    body = {};
  }
  const sessionId = body.sessionId?.trim();
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }

  try {
    const result = await Effect.runPromise(
      endSingleConsoleSessionEffect({
        session: auth.session,
        req,
        sessionId,
      })
    );
    const res = NextResponse.json(result);
    applyDeviceSessionCookie(res.cookies, result.currentId);
    return res;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/Cannot end the current device/i.test(message)) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    captureManagedServerError(cause, {
      route: "/session/end",
      method: "POST",
      orgId: auth.session.orgId,
    });
    return NextResponse.json(
      {
        error: "end session failed",
        detail: message,
      },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  return runHarnessOrLive(req, postSessionEnd, liveSessionEnd);
}
