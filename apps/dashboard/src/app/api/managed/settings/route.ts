import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { refuseSharedMultiTenantDeployScoped } from "@/lib/managed/deploy-scoped";
import { getManagedSettingsEffect } from "@/lib/managed/live/settings";
import { saveManagedSettingsEffect } from "@/lib/managed/live/settings-save";

import { requireManagedAdminSession } from "@/lib/api-auth";
export const runtime = "nodejs";

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;
  const deployScoped = refuseSharedMultiTenantDeployScoped();
  if (deployScoped) return deployScoped;

  const result = await Effect.runPromise(
    getManagedSettingsEffect({
      orgId: auth.session.orgId,
      orgName: auth.session.orgName,
    }),
  );
  return NextResponse.json(result);
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const deployScoped = refuseSharedMultiTenantDeployScoped();
  if (deployScoped) return deployScoped;
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    timeZone?: string;
    securityContact?: string;
    idleTimeoutMinutes?: number;
    maxSessionMinutes?: number;
  };

  try {
    const result = await Effect.runPromise(
      saveManagedSettingsEffect({
        session: auth.session,
        patch: {
          name: body.name,
          timeZone: body.timeZone,
          securityContact: body.securityContact,
          idleTimeoutMinutes: body.idleTimeoutMinutes,
          maxSessionMinutes: body.maxSessionMinutes,
        },
      }),
    );
    return NextResponse.json(result);
  } catch (cause) {
    return NextResponse.json(
      {
        error: "settings_save_failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      },
      { status: 400 },
    );
  }
}
