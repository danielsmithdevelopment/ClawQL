import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { refuseSharedMultiTenantDeployScoped } from "@/lib/managed/deploy-scoped";
import { getManagedSettingsEffect } from "@/lib/managed/live/settings";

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
