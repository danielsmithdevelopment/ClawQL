import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { postSessionEndOthers } from "@/lib/managed/e2e/handlers";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  applyDeviceSessionCookie,
  endOtherConsoleSessionsEffect,
} from "@/lib/managed/live/console-sessions";
import { runHarnessOrLive } from "@/lib/managed/prod-shaped-route";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Production “sign out everywhere else” — no CLAWQL_E2E_HARNESS. */
async function liveSessionEndOthers(req: Request): Promise<Response> {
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

  try {
    const result = await Effect.runPromise(
      endOtherConsoleSessionsEffect({ session: auth.session, req }),
    );
    const res = NextResponse.json(result);
    applyDeviceSessionCookie(res.cookies, result.currentId);
    return res;
  } catch (cause) {
    captureManagedServerError(cause, {
      route: "/session/end-others",
      method: "POST",
      orgId: auth.session.orgId,
    });
    return NextResponse.json(
      {
        error: "end-others failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  return runHarnessOrLive(req, postSessionEndOthers, liveSessionEndOthers);
}
