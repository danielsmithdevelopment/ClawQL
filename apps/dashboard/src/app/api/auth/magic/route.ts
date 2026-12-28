import { Effect } from "effect";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { assertAuthPostCsrf } from "@/lib/managed/auth-csrf";
import { safeNextPath } from "@/lib/managed/auth-paths";
import { resetLinkOrigin } from "@/lib/managed/console-origin";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";
import { requestMagicLinkEffect, SupabaseClientError } from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const csrf = assertAuthPostCsrf(req);
  if (csrf) return csrf;

  const body = (await req.json().catch(() => ({}))) as { email?: string; next?: string };
  const email = (body.email?.trim() ?? "").toLowerCase();
  if (!email) {
    return NextResponse.json({ error: "Email is required" }, { status: 400 });
  }

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "auth-magic",
    userId: `email:${email}`,
  });
  if (limited) return limited;

  const origin = resetLinkOrigin(process.env, { requestOrigin: new URL(req.url).origin });
  const next = safeNextPath(body.next, "/agent-chat", origin);
  const redirectTo = `${origin}/auth/callback?next=${encodeURIComponent(next)}`;

  const result = await Effect.runPromise(
    requestMagicLinkEffect({ email, redirectTo }).pipe(
      Effect.map(() => ({ ok: true as const })),
      Effect.catchTag("SupabaseClientError", (e: SupabaseClientError) =>
        Effect.succeed({ ok: false as const, error: e.reason })
      )
    )
  );

  if (!result.ok) {
    return NextResponse.json(
      {
        error: `Could not send sign-in email: ${result.error}`,
        code: "email_send_failed",
      },
      { status: 400 }
    );
  }

  return NextResponse.json({
    ok: true,
    message: "If that email is registered, we sent a sign-in link.",
  });
}
