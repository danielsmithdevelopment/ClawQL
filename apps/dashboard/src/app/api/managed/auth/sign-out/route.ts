import { NextResponse } from "next/server";

import { requireManagedApiSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CLEAR_COOKIES = [
  "sb-access-token",
  "sb-refresh-token",
  "clawql-supabase-access-token",
  "clawql-supabase-refresh-token",
  "clawql-console-device-session",
  "clawql-desktop-api-token",
] as const;

/** Clear managed console auth cookies and return to the console root. */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  // Prefer clearing even if auth resolution fails (stale cookies).
  const auth = await requireManagedApiSession(req);
  const orgId = auth.ok ? auth.session.orgId : null;

  const res = NextResponse.json({ ok: true, redirectTo: "/", orgId });
  for (const name of CLEAR_COOKIES) {
    res.cookies.set(name, "", {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
  }
  return res;
}
