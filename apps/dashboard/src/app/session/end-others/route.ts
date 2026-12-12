import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { postSessionEndOthers } from "@/lib/managed/e2e/handlers";
import { endOtherConsoleSessionsEffect } from "@/lib/managed/live/console-sessions";
import { runHarnessOrLive } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Production “sign out everywhere else” — no CLAWQL_E2E_HARNESS. */
async function liveSessionEndOthers(req: Request): Promise<NextResponse> {
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  try {
    const result = await Effect.runPromise(
      endOtherConsoleSessionsEffect({ session: auth.session, req }),
    );
    return NextResponse.json(result);
  } catch (cause) {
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
