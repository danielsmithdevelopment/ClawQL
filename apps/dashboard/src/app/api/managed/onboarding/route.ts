import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import {
  loadManagedOnboardingChecklistEffect,
  setManagedOnboardingDismissedEffect,
} from "@/lib/managed/live/onboarding-checklist";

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

  const checklist = await Effect.runPromise(
    loadManagedOnboardingChecklistEffect({ session: auth.session })
  );
  return NextResponse.json({ checklist });
}

export async function POST(req: Request) {
  const denied = guard();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => ({}))) as { action?: string };
  if (body.action !== "dismiss" && body.action !== "reopen") {
    return NextResponse.json({ error: "action must be dismiss or reopen" }, { status: 400 });
  }

  try {
    const updated = await Effect.runPromise(
      setManagedOnboardingDismissedEffect({
        session: auth.session,
        dismissed: body.action === "dismiss",
      })
    );
    return NextResponse.json({ ok: true, ...updated });
  } catch (cause) {
    return NextResponse.json(
      { error: cause instanceof Error ? cause.message : "Could not update checklist state" },
      { status: 400 }
    );
  }
}
