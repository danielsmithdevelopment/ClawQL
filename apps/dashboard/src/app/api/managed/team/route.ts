import { getOrg, resolveOrgSeatLimit } from "clawql-payments";
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  assertSessionBillingAdminEffect,
  changeManagedTeamMemberRoleEffect,
  inviteManagedTeamPersonEffect,
  listManagedTeamEffect,
  removeManagedTeamMemberEffect,
  revokeManagedTeamInviteEffect,
} from "@/lib/managed/live/team";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

import { requireManagedAdminSession } from "@/lib/api-auth";
export const runtime = "nodejs";

function guard() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

function mapTeamMutationError(msg: string): { error: string; status: number } {
  if (msg.includes("identity_store_unavailable")) {
    return { error: "identity_store_unavailable", status: 503 };
  }
  if (msg.includes("not_billing_admin")) return { error: "not_billing_admin", status: 403 };
  if (msg.includes("last billing admin") || msg.includes("Cannot demote the last")) {
    return { error: "last_billing_admin", status: 400 };
  }
  if (msg.includes("cannot be higher") || msg.includes("higher role")) {
    return { error: "role_ceiling", status: 400 };
  }
  if (msg.includes("Unknown member") || msg.includes("member_required")) {
    return { error: "member_not_found", status: 400 };
  }
  if (msg.includes("private_items_choice_required")) {
    return { error: "private_items_choice_required", status: 409 };
  }
  if (msg.includes("transfer_target")) return { error: "transfer_target_invalid", status: 400 };
  return { error: "team_mutation_failed", status: 400 };
}

async function seatLimitMessage(orgId: string): Promise<string> {
  const org = await getOrg(orgId).catch(() => undefined);
  const seats = org ? `All ${resolveOrgSeatLimit(org)} seats` : "All seats";
  return `${seats} on your plan are taken, counting invites that are still open. Upgrade your plan to invite more people.`;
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

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "team-invite",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    inviteId?: string;
    memberTenantId?: string;
    personId?: string;
    email?: string;
    name?: string;
    role?: string;
    acceptCanApprove?: boolean;
    acceptSecurityKeys?: boolean;
    acceptAuditRecorded?: boolean;
    sendEmail?: boolean;
    privateItems?: string;
    transferToUserId?: string;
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
      const mapped = mapTeamMutationError(msg);
      return NextResponse.json(
        {
          error: mapped.error === "team_mutation_failed" ? "revoke_failed" : mapped.error,
          detail: msg,
        },
        { status: mapped.status }
      );
    }
  }

  if (body.action === "change_role") {
    const memberTenantId = (body.memberTenantId ?? body.personId ?? "").trim();
    const role = (body.role ?? "").trim();
    if (!memberTenantId || !role) {
      return NextResponse.json({ error: "member_and_role_required" }, { status: 400 });
    }
    try {
      const result = await Effect.runPromise(
        changeManagedTeamMemberRoleEffect({
          orgId: auth.session.orgId,
          memberTenantId,
          role,
          session: auth.session,
        })
      );
      return NextResponse.json({ ok: true, ...result });
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const mapped = mapTeamMutationError(msg);
      return NextResponse.json({ error: mapped.error, detail: msg }, { status: mapped.status });
    }
  }

  if (body.action === "remove") {
    const memberTenantId = (body.memberTenantId ?? body.personId ?? "").trim();
    if (!memberTenantId) {
      return NextResponse.json({ error: "member_required" }, { status: 400 });
    }
    try {
      const result = await Effect.runPromise(
        removeManagedTeamMemberEffect({
          orgId: auth.session.orgId,
          memberTenantId,
          session: auth.session,
          privateItems:
            body.privateItems === "transfer" || body.privateItems === "delete"
              ? body.privateItems
              : undefined,
          transferToUserId:
            typeof body.transferToUserId === "string" ? body.transferToUserId : undefined,
        })
      );
      return NextResponse.json({ ok: true, ...result });
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const mapped = mapTeamMutationError(msg);
      return NextResponse.json({ error: mapped.error, detail: msg }, { status: mapped.status });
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
    if (msg.includes("identity_store_unavailable")) {
      return NextResponse.json(
        { error: "identity_store_unavailable", detail: msg },
        { status: 503 }
      );
    }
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
    const reason = msg.includes("email_send_failed")
      ? "email_send_failed"
      : msg.includes("disposable_email_blocked")
        ? "disposable_email_blocked"
        : msg.includes("invite_spam_limit")
          ? "invite_spam_limit"
          : msg.includes("already_invited")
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
    if (reason === "invite_failed" || reason === "email_send_failed") {
      captureManagedServerError(cause, {
        route: "/api/managed/team",
        method: "POST",
        orgId: auth.session.orgId,
      });
    }
    const status =
      reason === "not_billing_admin"
        ? 403
        : reason === "invite_spam_limit"
          ? 429
          : reason === "email_send_failed"
            ? 502
            : 400;
    const detail = reason === "seat_limit" ? await seatLimitMessage(auth.session.orgId) : msg;
    return NextResponse.json({ error: reason, detail }, { status });
  }
}
