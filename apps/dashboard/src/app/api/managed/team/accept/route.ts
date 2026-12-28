import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedApiSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { acceptManagedTeamInviteEffect } from "@/lib/managed/live/team";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

/**
 * Accept a team invite. Caller must be signed in as the invited email.
 * Does not require existing org membership (invite is the way in).
 */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedApiSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "team-invite",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    token?: string;
    inviteId?: string;
    invite_id?: string;
  };
  const token = body.token?.trim() ?? "";
  if (!token) {
    return NextResponse.json({ error: "token_required" }, { status: 400 });
  }

  try {
    const result = await Effect.runPromise(
      acceptManagedTeamInviteEffect({
        token,
        inviteId: body.inviteId?.trim() || body.invite_id?.trim(),
        session: auth.session,
      })
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    const error = msg.includes("email_mismatch")
      ? "email_mismatch"
      : msg.includes("invite_not_found")
        ? "invite_not_found"
        : msg.includes("invite_expired")
          ? "invite_expired"
          : msg.includes("invite_revoked")
            ? "invite_revoked"
            : msg.includes("invite_already_used")
              ? "invite_already_used"
              : msg.includes("seat limit")
                ? "seat_limit"
                : "accept_failed";
    const status = error === "email_mismatch" ? 403 : 400;
    return NextResponse.json({ error, detail: msg }, { status });
  }
}
