import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { loadManagedUsageEffect } from "@/lib/managed/live/usage";
import { saveManagedUsageLimitsEffect } from "@/lib/managed/live/usage-limits";

import { requireManagedAdminSession, requireManagedOrgSession } from "@/lib/api-auth";
export const runtime = "nodejs";

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const result = await Effect.runPromise(
    loadManagedUsageEffect({ orgId: auth.session.orgId }),
  );
  return NextResponse.json(result);
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    monthBudget?: number;
    hardStop?: boolean;
    teamBudgets?: { team: string; amount: number }[];
  };

  if (body.action !== "save_limits") {
    return NextResponse.json({ error: "unsupported_action" }, { status: 400 });
  }

  try {
    const result = await Effect.runPromise(
      saveManagedUsageLimitsEffect({
        session: auth.session,
        patch: {
          monthBudget: body.monthBudget,
          hardStop: body.hardStop,
          teamBudgets: body.teamBudgets,
        },
      }),
    );
    return NextResponse.json(result);
  } catch (cause) {
    return NextResponse.json(
      {
        error: "limits_save_failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      },
      { status: 400 },
    );
  }
}
