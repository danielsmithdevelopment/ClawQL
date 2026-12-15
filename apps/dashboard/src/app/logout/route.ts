import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { assertAuthPostCsrf } from "@/lib/managed/auth-csrf";
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_COOKIE_LEGACY,
  clearSessionCookies,
  readCookieValue,
  REFRESH_TOKEN_COOKIE,
} from "@/lib/managed/auth-cookies";
import { clearDeviceSessionCookie } from "@/lib/managed/live/console-sessions";
import { signOutSessionEffect } from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

/**
 * GET must not clear cookies — a cross-site `<img src="/logout">` must not CSRF-logout.
 * Send users to the sign-in page; use POST (or Profile's `/api/auth/logout`) to sign out.
 */
export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.redirect(new URL("/", req.url));
  }
  return NextResponse.redirect(new URL("/login", req.url));
}

/** Browser sign-out — revoke at Supabase, clear session cookies, land on /login. */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.redirect(new URL("/", req.url));
  }

  const csrf = assertAuthPostCsrf(req);
  if (csrf) return csrf;

  const cookie = req.headers.get("cookie");
  const accessToken =
    readCookieValue(cookie, ACCESS_TOKEN_COOKIE) ??
    readCookieValue(cookie, ACCESS_TOKEN_COOKIE_LEGACY);
  const refreshToken = readCookieValue(cookie, REFRESH_TOKEN_COOKIE);

  if (accessToken || refreshToken) {
    await Effect.runPromise(
      signOutSessionEffect({
        accessToken: accessToken ?? undefined,
        refreshToken: refreshToken ?? undefined,
      }).pipe(Effect.catchTag("SupabaseClientError", () => Effect.void))
    );
  }

  const res = NextResponse.redirect(new URL("/login", req.url));
  clearSessionCookies(res.cookies);
  clearDeviceSessionCookie(res.cookies);
  return res;
}
