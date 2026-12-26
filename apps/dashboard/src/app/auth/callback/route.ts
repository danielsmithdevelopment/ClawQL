import { Effect } from "effect";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { accessTokenLifetimeFromJwt } from "@/lib/managed/access-token-lifetime";
import {
  applySessionCookies,
  DEFAULT_ACCESS_MAX_AGE_SEC,
  SSO_CODE_VERIFIER_COOKIE,
} from "@/lib/managed/auth-cookies";
import { safeNextPath } from "@/lib/managed/auth-paths";
import {
  exchangeAuthCodeEffect,
  SupabaseClientError,
  verifyRecoveryTokenEffect,
} from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

/**
 * Server callback for SSO PKCE (`?code=`) and email verify (`?token_hash=&type=`).
 * Hash-fragment sessions are handled by the client page at the same path.
 */
export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.redirect(new URL("/", req.url));
  }

  const url = new URL(req.url);
  const next = safeNextPath(url.searchParams.get("next"), "/agent-chat", url.origin);
  const code = url.searchParams.get("code")?.trim() ?? "";
  const tokenHash = url.searchParams.get("token_hash")?.trim() ?? "";
  const type = url.searchParams.get("type")?.trim() ?? "";

  if (!code && !tokenHash) {
    // Implicit / hash redirect — client page reads the fragment.
    const client = new URL("/auth/confirm", url.origin);
    client.searchParams.set("next", next);
    return NextResponse.redirect(client);
  }

  const cookieStore = await cookies();
  let result:
    | { ok: true; tokens: { accessToken: string; refreshToken?: string; expiresIn?: number } }
    | { ok: false; error: string };

  if (code) {
    const verifier = cookieStore.get(SSO_CODE_VERIFIER_COOKIE)?.value ?? "";
    if (!verifier) {
      result = { ok: false, error: "Missing PKCE verifier — restart SSO from sign-in" };
    } else {
      result = await Effect.runPromise(
        exchangeAuthCodeEffect({ code, codeVerifier: verifier }).pipe(
          Effect.map((tokens) => ({ ok: true as const, tokens })),
          Effect.catchTag("SupabaseClientError", (e: SupabaseClientError) =>
            Effect.succeed({ ok: false as const, error: e.reason })
          )
        )
      );
    }
  } else {
    result = await Effect.runPromise(
      verifyRecoveryTokenEffect({ tokenHash, type: type || "recovery" }).pipe(
        Effect.map((tokens) => ({ ok: true as const, tokens })),
        Effect.catchTag("SupabaseClientError", (e: SupabaseClientError) =>
          Effect.succeed({ ok: false as const, error: e.reason })
        )
      )
    );
  }

  if (!result.ok) {
    const fail = new URL("/login", url.origin);
    fail.searchParams.set("error", result.error);
    fail.searchParams.set("next", next);
    return NextResponse.redirect(fail);
  }

  // `next` is already sanitized to pathname+search on this origin.
  const dest = new URL(next, url.origin);
  const res = NextResponse.redirect(dest);
  const lifetime = accessTokenLifetimeFromJwt(result.tokens.accessToken);
  const maxAgeSec = lifetime.ok
    ? lifetime.maxAgeSec
    : Math.min(result.tokens.expiresIn ?? DEFAULT_ACCESS_MAX_AGE_SEC, DEFAULT_ACCESS_MAX_AGE_SEC);
  applySessionCookies(res.cookies, result.tokens, { maxAgeSec });
  res.cookies.set(SSO_CODE_VERIFIER_COOKIE, "", {
    httpOnly: true,
    path: "/",
    maxAge: 0,
  });
  return res;
}
