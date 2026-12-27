import { recordHttpRequestMetric, recordSignInMetric } from "clawql-api";
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { accessTokenLifetimeFromJwt } from "@/lib/managed/access-token-lifetime";
import { assertAuthPostCsrf } from "@/lib/managed/auth-csrf";
import { applySessionCookies, DEFAULT_ACCESS_MAX_AGE_SEC } from "@/lib/managed/auth-cookies";
import { safeNextPath } from "@/lib/managed/auth-paths";
import {
  applyDeviceSessionCookie,
  loadOrInitConsoleSessionsEffect,
} from "@/lib/managed/live/console-sessions";
import { signInWithPasswordEffect, SupabaseClientError } from "@/lib/managed/supabase-client";
import { requireManagedOrgSession } from "@/lib/api-auth";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const startMs = performance.now();
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const csrf = assertAuthPostCsrf(req);
  if (csrf) return csrf;

  const body = (await req.json().catch(() => ({}))) as {
    email?: string;
    password?: string;
    next?: string;
  };
  const email = body.email?.trim() ?? "";
  const password = body.password ?? "";
  if (!email || !password) {
    recordSignInMetric({ method: "password", outcome: "invalid_credentials" });
    recordHttpRequestMetric({
      service: "console",
      route: "/api/auth/login",
      method: "POST",
      statusCode: 400,
      durationMs: performance.now() - startMs,
    });
    return NextResponse.json({ error: "Email and password are required" }, { status: 400 });
  }

  const result = await Effect.runPromise(
    signInWithPasswordEffect({ email, password }).pipe(
      Effect.map((tokens) => ({ ok: true as const, tokens })),
      Effect.catchTag("SupabaseClientError", (e: SupabaseClientError) =>
        Effect.succeed({ ok: false as const, error: e.reason })
      )
    )
  );

  if (!result.ok) {
    const unavailable = /unavailable|timeout|network|50\d|failed to fetch/i.test(result.error);
    recordSignInMetric({
      method: "password",
      outcome: unavailable ? "unavailable" : "invalid_credentials",
    });
    recordHttpRequestMetric({
      service: "console",
      route: "/api/auth/login",
      method: "POST",
      statusCode: unavailable ? 503 : 401,
      durationMs: performance.now() - startMs,
    });
    return NextResponse.json({ error: result.error }, { status: 401 });
  }

  recordSignInMetric({ method: "password", outcome: "ok" });
  recordHttpRequestMetric({
    service: "console",
    route: "/api/auth/login",
    method: "POST",
    statusCode: 200,
    durationMs: performance.now() - startMs,
  });

  const tokens = result.tokens;
  const lifetime = accessTokenLifetimeFromJwt(tokens.accessToken);
  const maxAgeSec = lifetime.ok
    ? lifetime.maxAgeSec
    : Math.min(tokens.expiresIn ?? DEFAULT_ACCESS_MAX_AGE_SEC, DEFAULT_ACCESS_MAX_AGE_SEC);

  const origin = new URL(req.url).origin;
  const res = NextResponse.json({
    ok: true,
    next: safeNextPath(body.next, "/agent-chat", origin),
    userId: tokens.userId,
    email: tokens.email,
  });
  applySessionCookies(res.cookies, tokens, { maxAgeSec });
  // Bind this sign-in to its own device session so Profile can end one other device.
  const sessionHeaders = new Headers(req.headers);
  sessionHeaders.set("cookie", `clawql-supabase-access-token=${tokens.accessToken}`);
  if (!sessionHeaders.get("user-agent")) sessionHeaders.set("user-agent", "Browser session");
  const sessionReq = new Request(req.url, { headers: sessionHeaders });
  const auth = await requireManagedOrgSession(sessionReq);
  if (auth.ok) {
    const loaded = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({ session: auth.session, req: sessionReq }),
    );
    applyDeviceSessionCookie(res.cookies, loaded.currentId);
  }
  return res;
}
