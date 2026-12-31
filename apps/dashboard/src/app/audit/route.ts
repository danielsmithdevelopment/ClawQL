import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { getAudit } from "@/lib/managed/e2e/handlers";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import { runHarnessOrLive } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Production-shaped audit export (supports ?format=ocsf on harness).
 * Browser document navigations to `/audit` are rewritten to the console UI
 * via `src/middleware.ts`. Live path uses the managed audit feed.
 */
async function liveAuditGet(req: Request): Promise<NextResponse> {
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const result = await Effect.runPromise(
    // The requester decides which private documents and threads are left out.
    listManagedAuditEffect({
      orgId: auth.session.orgId,
      requesterUserId: auth.session.userId,
    })
  );
  return NextResponse.json({
    entries: result.entries,
    incident: result.incident,
    source: result.source,
  });
}

export async function GET(req: Request) {
  return runHarnessOrLive(req, getAudit, liveAuditGet);
}
