import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { accessTokenLifetimeFromJwt } from "@/lib/managed/access-token-lifetime";
import { assertAuthPostCsrf } from "@/lib/managed/auth-csrf";
import { applySessionCookies } from "@/lib/managed/auth-cookies";
import { safeNextPath } from "@/lib/managed/auth-paths";
import { wouldReplaceAnotherPersonEffect } from "@/lib/managed/sign-in-as-someone-else";
import { ALREADY_SIGNED_IN_AS_SOMEONE_ELSE } from "@/lib/managed/sign-in-link-error";
import { SupabaseClientError, verifyAccessTokenEffect } from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

/**
 * Accept tokens from the SSO / magic-link callback (hash fragment is client-only)
 * and set httpOnly session cookies — only after Supabase verifies the access token.
 */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const csrf = assertAuthPostCsrf(req);
  if (csrf) return csrf;

  const body = (await req.json().catch(() => ({}))) as {
    accessToken?: string;
    refreshToken?: string;
    next?: string;
  };
  const accessToken = body.accessToken?.trim() ?? "";
  if (!accessToken) {
    return NextResponse.json({ error: "accessToken is required" }, { status: 400 });
  }

  const verified = await Effect.runPromise(
    verifyAccessTokenEffect({ accessToken }).pipe(
      Effect.map((user) => ({ ok: true as const, user })),
      Effect.catchTag("SupabaseClientError", (e: SupabaseClientError) =>
        Effect.succeed({ ok: false as const, error: e.reason })
      )
    )
  );
  if (!verified.ok) {
    return NextResponse.json({ error: verified.error }, { status: 401 });
  }

  if (await Effect.runPromise(wouldReplaceAnotherPersonEffect(req, verified.user.userId))) {
    return NextResponse.json({ error: ALREADY_SIGNED_IN_AS_SOMEONE_ELSE }, { status: 409 });
  }

  const lifetime = accessTokenLifetimeFromJwt(accessToken);
  if (!lifetime.ok) {
    return NextResponse.json({ error: lifetime.reason }, { status: 401 });
  }

  const origin = new URL(req.url).origin;
  const rawNext = body.next?.trim() ?? "";
  const resolvedNext =
    rawNext === "/auth/reset" ? "/auth/reset" : safeNextPath(rawNext, "/agent-chat", origin);
  const res = NextResponse.json({
    ok: true,
    next: resolvedNext,
    userId: verified.user.userId,
  });
  applySessionCookies(
    res.cookies,
    { accessToken, refreshToken: body.refreshToken },
    { maxAgeSec: lifetime.maxAgeSec }
  );
  return res;
}
