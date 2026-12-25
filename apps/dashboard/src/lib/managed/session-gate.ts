/**
 * UI session gate for managed cloud.ontologiql.com.
 * When mock auth is disallowed, document navigations without a session cookie
 * redirect to /login. API credential checks stay in middleware separately.
 */
import { Effect } from "effect";

import { isAuthPublicPath } from "@/lib/managed/auth-paths";
import { cookieHeaderHasAccessToken } from "@/lib/managed/auth-cookies";
import { isManagedConsole } from "@/lib/console-surface";
import { loadManagedAuthConfigEffect } from "@/lib/managed/session";

export type SessionGateDecision =
  | { readonly action: "next" }
  | { readonly action: "redirect"; readonly loginPath: string };

export function managedUiSessionGate(input: {
  readonly pathname: string;
  readonly method: string;
  readonly cookieHeader: string | null;
  readonly search?: string;
  readonly env?: NodeJS.ProcessEnv;
}): SessionGateDecision {
  const env = input.env ?? process.env;
  if (!isManagedConsole(env)) return { action: "next" };

  // Static / Next internals are not matched; keep GET/HEAD documents + RSC.
  const method = input.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return { action: "next" };

  if (input.pathname.startsWith("/api/")) return { action: "next" };
  if (isAuthPublicPath(input.pathname)) return { action: "next" };

  const cfg = Effect.runSync(loadManagedAuthConfigEffect(env));
  // Local / E2E mock sessions do not set Supabase cookies — do not trap the UI.
  if (cfg.allowMock) return { action: "next" };

  if (cookieHeaderHasAccessToken(input.cookieHeader)) return { action: "next" };

  const next = `${input.pathname}${input.search ?? ""}`;
  const q = new URLSearchParams();
  if (next && next !== "/") q.set("next", next);
  const loginPath = q.size > 0 ? `/login?${q.toString()}` : "/login";
  return { action: "redirect", loginPath };
}
