import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { getSession } from "@/lib/managed/e2e/handlers";
import {
  applyDeviceSessionCookie,
  loadOrInitConsoleSessionsEffect,
} from "@/lib/managed/live/console-sessions";
import { runHarnessOrLive } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function liveSessionGet(req: Request): Promise<NextResponse> {
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  try {
    const { store, currentId } = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({ session: auth.session, req }),
    );
    const active = store.sessions.filter((s) => !s.ended);
    const ended = store.sessions.filter((s) => s.ended);
    const res = NextResponse.json({
      signedIn: active.length > 0,
      idleTimeoutMinutes: store.idleTimeoutMinutes,
      maxSessionMinutes: store.maxSessionMinutes,
      sessions: store.sessions.map((s) => ({
        id: s.id,
        device: s.device,
        path: s.path,
        ended: s.ended,
        signedInAt: s.signedInAt,
        lastActiveAt: s.lastActiveAt,
        current: s.id === currentId && !s.ended,
      })),
      returnPath: ended[0]?.path ?? active[0]?.path ?? "/home",
      currentId,
      source: "live",
    });
    applyDeviceSessionCookie(res.cookies, currentId);
    return res;
  } catch (cause) {
    return NextResponse.json(
      {
        error: "session snapshot failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      },
      { status: 500 },
    );
  }
}

export async function GET(req: Request) {
  return runHarnessOrLive(req, getSession, liveSessionGet);
}
