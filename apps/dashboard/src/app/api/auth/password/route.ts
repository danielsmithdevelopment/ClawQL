import { Effect } from "effect";
import { NextResponse } from "next/server";

import { extractAccessToken, requireManagedApiSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { assertAuthPostCsrf } from "@/lib/managed/auth-csrf";
import { updatePasswordEffect, SupabaseClientError } from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

/** Set a new password after recovery (AUTH-06) using the current session. */
export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const csrf = assertAuthPostCsrf(req);
  if (csrf) return csrf;

  const auth = await requireManagedApiSession(req);
  if (!auth.ok) return auth.response;

  const accessToken = extractAccessToken(req);
  if (!accessToken) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { password?: string };
  const password = body.password ?? "";
  if (password.length < 8) {
    return NextResponse.json({ error: "Password must be at least 8 characters" }, { status: 400 });
  }

  const result = await Effect.runPromise(
    updatePasswordEffect({ accessToken, password }).pipe(
      Effect.map(() => ({ ok: true as const })),
      Effect.catchTag("SupabaseClientError", (e: SupabaseClientError) =>
        Effect.succeed({ ok: false as const, error: e.reason })
      )
    )
  );

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
}
