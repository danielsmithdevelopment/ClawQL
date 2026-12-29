import { Effect } from "effect";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { extractAccessToken } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { accessTokenLifetimeFromJwt } from "@/lib/managed/access-token-lifetime";
import {
  applySessionCookies,
  DEFAULT_ACCESS_MAX_AGE_SEC,
  SSO_CODE_VERIFIER_COOKIE,
} from "@/lib/managed/auth-cookies";
import { safeNextPath } from "@/lib/managed/auth-paths";
import { wouldReplaceAnotherPersonEffect } from "@/lib/managed/sign-in-as-someone-else";
import { ALREADY_SIGNED_IN_AS_SOMEONE_ELSE } from "@/lib/managed/sign-in-link-error";
import {
  exchangeAuthCodeEffect,
  SupabaseClientError,
  verifyAccessTokenEffect,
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
  const rawNext = url.searchParams.get("next")?.trim() ?? "";
  const type = (url.searchParams.get("type")?.trim() ?? "").toLowerCase();
  const next =
    rawNext === "/auth/reset" && (!type || type === "recovery")
      ? "/auth/reset"
      : safeNextPath(rawNext, "/agent-chat", url.origin);
  const oauthError =
    url.searchParams.get("error_description")?.trim() ||
    url.searchParams.get("error")?.trim() ||
    "";
  if (oauthError) {
    const fail = new URL("/login", url.origin);
    fail.searchParams.set("error", oauthError);
    fail.searchParams.set("next", next);
    return NextResponse.redirect(fail);
  }

  const code = url.searchParams.get("code")?.trim() ?? "";
  const tokenHash = url.searchParams.get("token_hash")?.trim() ?? "";
  const ALLOWED_VERIFY_TYPES = new Set([
    "recovery",
    "magiclink",
    "signup",
    "invite",
    "email",
    "email_change",
  ]);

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
    const verifyType = type || "recovery";
    if (!ALLOWED_VERIFY_TYPES.has(verifyType)) {
      result = { ok: false, error: `Unsupported verification link type "${verifyType}"` };
    } else {
      result = await Effect.runPromise(
        verifyRecoveryTokenEffect({ tokenHash, type: verifyType }).pipe(
          Effect.map((tokens) => ({ ok: true as const, tokens })),
          Effect.catchTag("SupabaseClientError", (e: SupabaseClientError) =>
            Effect.succeed({ ok: false as const, error: e.reason })
          )
        )
      );
    }
  }

  // A `code` works only with the cookie from this browser's own sign-in. A `token_hash` does not.
  if (result.ok && !code && extractAccessToken(req)) {
    const { accessToken } = result.tokens;
    const refused = await Effect.runPromise(
      verifyAccessTokenEffect({ accessToken }).pipe(
        Effect.flatMap((user) => wouldReplaceAnotherPersonEffect(req, user.userId)),
        Effect.catchTag("SupabaseClientError", () => Effect.succeed(true))
      )
    );
    if (refused) result = { ok: false, error: ALREADY_SIGNED_IN_AS_SOMEONE_ELSE };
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
