import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { clearSessionCookies } from "@/lib/managed/auth-cookies";

export const runtime = "nodejs";

export async function POST() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  const res = NextResponse.json({ ok: true });
  clearSessionCookies(res.cookies);
  return res;
}
