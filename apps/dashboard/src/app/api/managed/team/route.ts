import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  assertSessionBillingAdminEffect,
  inviteManagedTeamPersonEffect,
  listManagedTeamEffect,
  revokeManagedTeamInviteEffect,
} from "@/lib/managed/live/team";
import { enforceManagedRateLimit } from "@/lib/managed/rate-limit";

import { requireManagedAdminSession } from "@/lib/api-auth";
export const runtime = "nodejs";

function guard() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

export async function GET(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const result = await Effect.runPromise(listManagedTeamEffect({ orgId: auth.session.orgId }));
  return NextResponse.json(result);
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const limited = enforceManagedRateLimit({
    req,
    route: "team-invite",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    inviteId?: string;
    email?: string;
    name?: string;
    role?: string;
    acceptCanApprove?: boolean;
    acceptSecurityKeys?: boolean;
    acceptAuditRecorded?: boolean;
    sendEmail?: boolean;
  };

  if (body.action === "revoke") {
    const inviteId = body.inviteId?.trim();
    if (!inviteId) {
      return NextResponse.json({ error: "invite_id_required" }, { status: 400 });
    }
    try {
      await Effect.runPromise(
        assertSessionBillingAdminEffect({
          orgId: auth.session.orgId,
          session: auth.session,
        })
      );
      const revoked = await Effect.runPromise(
        revokeManagedTeamInviteEffect({
          orgId: auth.session.orgId,
          inviteId,
          session: auth.session,
        })
      );
      return NextResponse.json({ ok: true, ...revoked });
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const status = msg.includes("not_billing_admin") ? 403 : 400;
      return NextResponse.json(
        {
          error: msg.includes("not_billing_admin") ? "not_billing_admin" : "revoke_failed",
          detail: msg,
        },
        { status }
      );
    }
  }

  try {
    await Effect.runPromise(
      assertSessionBillingAdminEffect({
        orgId: auth.session.orgId,
        session: auth.session,
      })
    );
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    return NextResponse.json({ error: "not_billing_admin", detail: msg }, { status: 403 });
  }

  // Accept links come from CLAWQL_CONSOLE_ORIGIN only outside development.
  // Never trust request Host / URL origin in production (phishing).
  const acceptBaseUrl = process.env.NODE_ENV !== "production" ? new URL(req.url).origin : undefined;

  try {
    const result = await Effect.runPromise(
      inviteManagedTeamPersonEffect({
        email: body.email ?? "",
        name: body.name,
        role: body.role,
        acceptCanApprove: body.acceptCanApprove,
        acceptSecurityKeys: body.acceptSecurityKeys,
        acceptAuditRecorded: body.acceptAuditRecorded,
        sendEmail: body.sendEmail,
        orgId: auth.session.orgId,
        session: auth.session,
        acceptBaseUrl,
      })
    );
    return NextResponse.json(result);
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    const reason = msg.includes("already_invited")
      ? "already_invited"
      : msg.includes("already_member")
        ? "already_member"
        : msg.includes("seat limit")
          ? "seat_limit"
          : msg.includes("not_billing_admin")
            ? "not_billing_admin"
            : msg.includes("higher than inviter")
              ? "role_ceiling"
              : msg.includes("orgId required")
                ? "org_required"
                : msg.includes("required")
                  ? "acceptance_required"
                  : "invite_failed";
    if (reason === "invite_failed") {
      captureManagedServerError(cause, {
        route: "/api/managed/team",
        method: "POST",
        orgId: auth.session.orgId,
      });
    }
    const status = reason === "not_billing_admin" ? 403 : 400;
    return NextResponse.json({ error: reason, detail: msg }, { status });
  }
}
