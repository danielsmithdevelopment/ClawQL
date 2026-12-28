import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import {
  clearManagedPushDevicesEffect,
  listManagedPushDevicesEffect,
  registerManagedPushDeviceEffect,
  toPublicPushDevice,
} from "@/lib/managed/live/devices-push";
import { requireManagedOrgSession, sessionIsAdmin } from "@/lib/api-auth";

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
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const result = await Effect.runPromise(
    listManagedPushDevicesEffect({ orgId: auth.session.orgId }),
  );
  const visible = sessionIsAdmin(auth.session)
    ? result.devices
    : result.devices.filter((d) => d.userId === auth.session.userId);
  return NextResponse.json({
    source: result.source,
    devices: visible.map(toPublicPushDevice),
  });
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => ({}))) as {
    token?: string;
    platform?: "ios" | "android" | "web";
    label?: string;
    userId?: string;
    fixture?: boolean;
  };
  const session = auth.session;
  const requestedUserId = body.userId?.trim();
  // Admins included: a device registered for a colleague would receive their approval alerts.
  if (requestedUserId && requestedUserId !== session.userId) {
    return NextResponse.json(
      { error: "Forbidden — you may only register push devices for your own account" },
      { status: 403 },
    );
  }
  const platform = body.platform ?? "ios";
  if (!["ios", "android", "web"].includes(platform)) {
    return NextResponse.json({ error: "platform must be ios|android|web" }, { status: 400 });
  }

  try {
    const result = await Effect.runPromise(
      registerManagedPushDeviceEffect({
        token: body.token ?? "",
        platform,
        label: body.label,
        userId: session.userId,
        fixture: body.fixture,
        orgId: session.orgId,
      }),
    );
    return NextResponse.json({
      source: result.source,
      device: toPublicPushDevice(result.device),
    });
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

export async function DELETE(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const requestedUserId = url.searchParams.get("userId")?.trim();
  const isAdmin = sessionIsAdmin(auth.session);
  if (requestedUserId && requestedUserId !== auth.session.userId && !isAdmin) {
    return NextResponse.json(
      { error: "Forbidden — you may only clear push devices for your own account" },
      { status: 403 },
    );
  }
  const targetUserId = isAdmin ? requestedUserId : auth.session.userId;
  try {
    const result = await Effect.runPromise(
      clearManagedPushDevicesEffect({ userId: targetUserId, orgId: auth.session.orgId }),
    );
    return NextResponse.json(result);
  } catch (cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
