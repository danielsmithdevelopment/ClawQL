import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { assertAuthPostCsrf } from "@/lib/managed/auth-csrf";
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_COOKIE_LEGACY,
  clearSessionCookies,
  readCookieValue,
} from "@/lib/managed/auth-cookies";
import { signOutAccessTokenEffect } from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

/**
 * GET must not clear cookies — only POST revokes + clears.
 * A cross-site `<img src="/api/auth/logout">` must not CSRF-logout.
 */
export async function GET() {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return NextResponse.json({ error: "Method Not Allowed" }, { status: 405 });
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const csrf = assertAuthPostCsrf(req);
  if (csrf) return csrf;

  const cookie = req.headers.get("cookie");
  const accessToken =
    readCookieValue(cookie, ACCESS_TOKEN_COOKIE) ??
    readCookieValue(cookie, ACCESS_TOKEN_COOKIE_LEGACY);

  // Revoke at Supabase before/while clearing local cookies so refresh tokens die.
  if (accessToken) {
    await Effect.runPromise(
      signOutAccessTokenEffect({ accessToken }).pipe(
        Effect.catchTag("SupabaseClientError", () => Effect.void)
      )
    );
  }

  const res = NextResponse.json({ ok: true });
  clearSessionCookies(res.cookies);
  return res;
}
