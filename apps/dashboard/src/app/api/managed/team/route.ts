import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import {
  allowManagedTeamInvite,
  inviteManagedTeamPersonEffect,
  listManagedTeamEffect,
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

  const result = await Effect.runPromise(
    listManagedTeamEffect({ orgId: auth.session.orgId }),
  );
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

  // Fail closed for live/production managed: no roster-add without email accept.
  // Fixture + CLAWQL_E2E_HARNESS remain available for demos and Playwright.
  if (!allowManagedTeamInvite()) {
    return NextResponse.json(
      {
        error: "coming_soon",
        detail: "Console team invites are coming soon",
      },
      { status: 501 },
    );
  }

  const body = (await req.json().catch(() => ({}))) as {
    email?: string;
    name?: string;
    role?: string;
    acceptCanApprove?: boolean;
    acceptSecurityKeys?: boolean;
    acceptAuditRecorded?: boolean;
  };

  try {
    const result = await Effect.runPromise(
      inviteManagedTeamPersonEffect({
        email: body.email ?? "",
        name: body.name,
        role: body.role,
        acceptCanApprove: body.acceptCanApprove,
        acceptSecurityKeys: body.acceptSecurityKeys,
        acceptAuditRecorded: body.acceptAuditRecorded,
        orgId: auth.session.orgId,
      }),
    );
    return NextResponse.json(result);
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    if (msg.includes("coming_soon")) {
      return NextResponse.json(
        { error: "coming_soon", detail: "Console team invites are coming soon" },
        { status: 501 },
      );
    }
    const reason = msg.includes("already_invited")
      ? "already_invited"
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
    return NextResponse.json({ error: reason, detail: msg }, { status: 400 });
  }
}
