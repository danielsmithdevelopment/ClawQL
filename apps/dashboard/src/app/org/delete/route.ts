import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedAdminSession, sessionIsAdmin } from "@/lib/api-auth";
import { postOrgDelete } from "@/lib/managed/e2e/handlers";
import { deleteManagedOrgEffect } from "@/lib/managed/live/org-delete";
import { runHarnessOrLive } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Production-shaped org delete (fresh sign-in gate + key step-up).
 * Harness: e2e world. Production: deletion *request* marker + managed audit
 * (no CLAWQL_E2E_HARNESS). Does not claim erasure complete or issue a certificate.
 *
 * Client `pinVerified` is never trusted. Until a real WebAuthn assertion path
 * exists for org delete, production refuses (fail closed).
 */
async function liveOrgDelete(req: Request): Promise<NextResponse> {
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) {
    // Keep Settings UI usable under mock when admin helper refuses (non-prod).
    if (auth.response.status === 401 || auth.response.status === 403) {
      return NextResponse.json(
        { error: "Authentication required to delete the organization" },
        { status: auth.response.status }
      );
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!sessionIsAdmin(auth.session)) {
    return NextResponse.json({ error: "Org admin role required" }, { status: 403 });
  }

  // Discard body.pinVerified — client booleans are not WebAuthn proof.
  await req.json().catch(() => ({}));

  const result = await Effect.runPromise(
    deleteManagedOrgEffect({
      session: auth.session,
      // WebAuthn assertion verification for org delete is not wired yet.
      // Refuse until a server-verified assertion sets this true.
      webauthnAssertionVerified: false,
    })
  );

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json({
    ok: true,
    status: result.status,
    message: result.message,
    source: result.source,
  });
}

export async function POST(req: Request) {
  return runHarnessOrLive(req, postOrgDelete, liveOrgDelete);
}
