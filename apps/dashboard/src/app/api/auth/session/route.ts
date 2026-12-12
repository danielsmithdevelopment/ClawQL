import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import {
  applySessionCookies,
  DEFAULT_ACCESS_MAX_AGE_SEC,
} from "@/lib/managed/auth-cookies";
import { safeNextPath } from "@/lib/managed/auth-paths";

export const runtime = "nodejs";

/**
 * Accept tokens from the SSO / magic-link callback (hash fragment is client-only)
 * and set httpOnly session cookies.
 */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    accessToken?: string;
    refreshToken?: string;
    expiresIn?: number;
    next?: string;
  };
  const accessToken = body.accessToken?.trim() ?? "";
  if (!accessToken) {
    return NextResponse.json({ error: "accessToken is required" }, { status: 400 });
  }

  const res = NextResponse.json({ ok: true, next: safeNextPath(body.next) });
  applySessionCookies(
    res.cookies,
    { accessToken, refreshToken: body.refreshToken },
    { maxAgeSec: body.expiresIn ?? DEFAULT_ACCESS_MAX_AGE_SEC }
  );
  return res;
}
