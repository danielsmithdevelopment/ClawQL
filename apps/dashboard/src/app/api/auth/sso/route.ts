import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { SSO_CODE_VERIFIER_COOKIE, sessionCookieSecure } from "@/lib/managed/auth-cookies";
import { safeNextPath } from "@/lib/managed/auth-paths";
import { resetLinkOrigin } from "@/lib/managed/console-origin";
import { codeChallengeS256, generateCodeVerifier } from "@/lib/managed/pkce";
import {
  buildSsoAuthorizeUrl,
  listSsoProviders,
  loadSupabasePublicConfig,
} from "@/lib/managed/supabase-client";

export const runtime = "nodejs";

/** Start SSO — redirects the browser to Supabase Auth authorize. */
export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  if (!loadSupabasePublicConfig()) {
    return NextResponse.json({ error: "Supabase Auth is not configured" }, { status: 503 });
  }

  const url = new URL(req.url);
  const provider = (url.searchParams.get("provider") ?? listSsoProviders()[0] ?? "azure")
    .trim()
    .toLowerCase();
  const allowed = new Set(listSsoProviders());
  if (!allowed.has(provider)) {
    return NextResponse.json(
      { error: `SSO provider "${provider}" is not enabled` },
      { status: 400 }
    );
  }

  const origin = resetLinkOrigin(process.env, { requestOrigin: url.origin });
  const next = safeNextPath(url.searchParams.get("next"), "/agent-chat", origin);
  const callback = new URL("/auth/callback", origin);
  callback.searchParams.set("next", next);

  const verifier = generateCodeVerifier();
  const challenge = codeChallengeS256(verifier);
  const authorize = buildSsoAuthorizeUrl({
    provider,
    redirectTo: callback.toString(),
    codeChallenge: challenge,
  });

  const res = NextResponse.redirect(authorize);
  res.cookies.set(SSO_CODE_VERIFIER_COOKIE, verifier, {
    httpOnly: true,
    secure: sessionCookieSecure(),
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 10,
  });
  return res;
}
