import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { ConnectionAccountsError } from "@/lib/managed/live/connection-accounts";
import {
  completeConnectionOAuthEffect,
  connectionOAuthRedirectUri,
} from "@/lib/managed/live/connection-oauth";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

/**
 * OAuth redirect target. Origin is fixed by CLAWQL_CONSOLE_ORIGIN at authorize time;
 * this handler only completes the code exchange for the signed-in billing admin.
 */
export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }

  const auth = await requireManagedAdminSession(req);
  if (!auth.ok) return auth.response;

  const limited = await enforceManagedRateLimitAsync({
    req,
    route: "connections",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  const url = new URL(req.url);
  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  const oauthError = url.searchParams.get("error")?.trim();

  const consoleBase = (() => {
    try {
      return connectionOAuthRedirectUri().replace(/\/api\/managed\/connections\/oauth\/callback$/, "");
    } catch {
      return "";
    }
  })();
  const redirectOk = `${consoleBase}/connections?oauth=connected`;
  const redirectFail = `${consoleBase}/connections?oauth=error`;

  if (oauthError || !code || !state) {
    return NextResponse.redirect(`${redirectFail}&reason=${encodeURIComponent(oauthError || "missing_code")}`);
  }

  try {
    await Effect.runPromise(
      completeConnectionOAuthEffect({
        session: auth.session,
        code,
        state,
      }),
    );
    return NextResponse.redirect(redirectOk);
  } catch (err) {
    const codeName =
      err instanceof ConnectionAccountsError ? err.code : "oauth_failed";
    return NextResponse.redirect(
      `${redirectFail}&reason=${encodeURIComponent(codeName)}`,
    );
  }
}
