import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { postSessionEnforce } from "@/lib/managed/e2e/handlers";
import { enforceConsoleSessionsEffect } from "@/lib/managed/live/console-sessions";
import { runHarnessOrLive } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Production idle/max session enforcement — no CLAWQL_E2E_HARNESS. */
async function liveSessionEnforce(req: Request): Promise<NextResponse> {
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  try {
    const result = await Effect.runPromise(
      enforceConsoleSessionsEffect({ session: auth.session, req }),
    );
    return NextResponse.json(result);
  } catch (cause) {
    return NextResponse.json(
      {
        error: "session enforce failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  return runHarnessOrLive(req, postSessionEnforce, liveSessionEnforce);
}
