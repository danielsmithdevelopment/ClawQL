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
