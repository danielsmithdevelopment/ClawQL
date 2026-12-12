import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import {
  applySessionCookies,
  DEFAULT_ACCESS_MAX_AGE_SEC,
} from "@/lib/managed/auth-cookies";
import { safeNextPath } from "@/lib/managed/auth-paths";
import { signInWithPasswordEffect, SupabaseClientError } from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    email?: string;
    password?: string;
    next?: string;
  };
  const email = body.email?.trim() ?? "";
  const password = body.password ?? "";
  if (!email || !password) {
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
    return NextResponse.json({ error: result.error }, { status: 401 });
  }

  const tokens = result.tokens;
  const res = NextResponse.json({
    ok: true,
    next: safeNextPath(body.next),
    userId: tokens.userId,
    email: tokens.email,
  });
  applySessionCookies(res.cookies, tokens, {
    maxAgeSec: tokens.expiresIn ?? DEFAULT_ACCESS_MAX_AGE_SEC,
  });
  return res;
}
