import { Effect } from "effect";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { accessTokenLifetimeFromJwt } from "@/lib/managed/access-token-lifetime";
import {
  applySessionCookies,
  ACCESS_TOKEN_COOKIE,
  cookieHeaderHasAccessToken,
  DEFAULT_ACCESS_MAX_AGE_SEC,
  readCookieValue,
  REFRESH_TOKEN_COOKIE,
} from "@/lib/managed/auth-cookies";
import { isManagedConsole } from "@/lib/console-surface";
import { assertManagedMutatingOrigin } from "@/lib/managed/auth-csrf";
import { isAuthPublicPath } from "@/lib/managed/auth-paths";
import { isHostedMultiTenant } from "@/lib/managed/hosted-mode";
import { legacyCloudHostResponse } from "@/lib/managed/legacy-cloud-host";
import { managedUiSessionGate } from "@/lib/managed/session-gate";
import {
  refreshSessionEffect,
  type SupabaseAuthTokens,
  SupabaseClientError,
} from "@/lib/managed/supabase-client";

/**
 * `/audit` document navigations rewrite to `/console/audit`.
 * `/api/**` gets Host allowlisting and credential presence checks (audit 8.01 / 8.02).
 * Managed UI pages without a session redirect to `/login` when mock auth is off.
 * Full JWT / desktop-token verification runs in route handlers (Node runtime).
 */

const AUTH_PUBLIC_HEADER = "x-clawql-auth-public";
const PATHNAME_HEADER = "x-clawql-pathname";

function hostnameFromHost(hostHeader: string | null): string {
  const host = (hostHeader ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  return host.replace(/:\d+$/, "");
}

function apiHostAllowed(request: NextRequest): boolean {
  const hostname = hostnameFromHost(request.headers.get("host"));
  const allowed = new Set(
    (process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS ?? "127.0.0.1,localhost")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const extra = process.env.CLAWQL_DASHBOARD_PUBLIC_HOST?.trim().toLowerCase();
  if (extra) allowed.add(extra.replace(/:\d+$/, ""));
  return Boolean(hostname && allowed.has(hostname));
}

function hasApiCredential(request: NextRequest): boolean {
  const auth = request.headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ") && auth.length > 8) return true;
  if (request.headers.get("x-clawql-desktop-token")?.trim()) return true;
  const cookie = request.headers.get("cookie") ?? "";
  return /(?:^|;\s*)(?:sb-access-token|clawql-supabase-access-token|clawql-desktop-api-token)=/.test(
    cookie
  );
}

/**
 * Strip client-forgeable auth markers, then set pathname (+ public marker only when earned).
 */
function sanitizedRequestHeaders(
  request: NextRequest,
  renewed: SupabaseAuthTokens | null = null
): Headers {
  const headers = new Headers(request.headers);
  if (renewed) {
    const access = `${ACCESS_TOKEN_COOKIE}=${encodeURIComponent(renewed.accessToken)}`;
    headers.set("cookie", `${access}; ${headers.get("cookie") ?? ""}`);
  }
  headers.delete(AUTH_PUBLIC_HEADER);
  headers.delete(PATHNAME_HEADER);
  headers.set(PATHNAME_HEADER, request.nextUrl.pathname);
  if (isAuthPublicPath(request.nextUrl.pathname)) {
    headers.set(AUTH_PUBLIC_HEADER, "1");
  }
  return headers;
}

function withAuthPublicHeader(request: NextRequest, response: NextResponse): NextResponse {
  // Never leave a client-supplied value on the response; set only for public paths.
  response.headers.delete(AUTH_PUBLIC_HEADER);
  if (isAuthPublicPath(request.nextUrl.pathname)) {
    response.headers.set(AUTH_PUBLIC_HEADER, "1");
  }
  return response;
}

function withInviteReferrerPolicy(pathname: string, response: NextResponse): NextResponse {
  // Invite accept URLs carry a single-use token in the query — never leak via Referer.
  if (
    pathname === "/invite" ||
    pathname.startsWith("/invite/") ||
    pathname === "/agent-chat/guest" ||
    pathname.startsWith("/agent-chat/guest/")
  ) {
    response.headers.set("Referrer-Policy", "no-referrer");
  }
  return response;
}

function nextWithAuthHeader(
  request: NextRequest,
  renewed: SupabaseAuthTokens | null = null
): NextResponse {
  const res = NextResponse.next({
    request: { headers: sanitizedRequestHeaders(request, renewed) },
  });
  return keepRenewedSession(
    withInviteReferrerPolicy(request.nextUrl.pathname, withAuthPublicHeader(request, res)),
    renewed
  );
}

/**
 * A browser drops the access cookie when the token expires and keeps the refresh cookie.
 * Exchange it here, once, so the page or API call that noticed simply works.
 */
async function renewSession(request: NextRequest): Promise<SupabaseAuthTokens | null> {
  const cookies = request.headers.get("cookie");
  if (request.headers.get("authorization") || cookieHeaderHasAccessToken(cookies)) return null;
  const refreshToken = readCookieValue(cookies, REFRESH_TOKEN_COOKIE);
  if (!refreshToken) return null;
  return Effect.runPromise(
    refreshSessionEffect({ refreshToken }).pipe(
      Effect.catchTag("SupabaseClientError", (_e: SupabaseClientError) => Effect.succeed(null))
    )
  );
}

function keepRenewedSession<T extends NextResponse>(
  response: T,
  tokens: SupabaseAuthTokens | null
): T {
  if (!tokens) return response;
  const lifetime = accessTokenLifetimeFromJwt(tokens.accessToken);
  const maxAgeSec = lifetime.ok
    ? lifetime.maxAgeSec
    : Math.min(tokens.expiresIn ?? DEFAULT_ACCESS_MAX_AGE_SEC, DEFAULT_ACCESS_MAX_AGE_SEC);
  applySessionCookies(response.cookies, tokens, { maxAgeSec });
  return response;
}

const HSTS_VALUE = "max-age=63072000; includeSubDomains; preload";

/**
 * HSTS is decided here, at request time: `headers()` in the Next config is fixed when
 * the image is built, before the deployment's settings are known. `CLAWQL_HSTS`
 * decides when set. Unset, it is on for hosted mode, which is HTTPS only.
 */
function hstsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env.CLAWQL_HSTS?.trim();
  return explicit ? explicit === "1" : isHostedMultiTenant(env);
}

export async function middleware(request: NextRequest): Promise<Response> {
  const response = await routeRequest(request);
  if (hstsEnabled()) response.headers.set("Strict-Transport-Security", HSTS_VALUE);
  return response;
}

async function routeRequest(request: NextRequest): Promise<Response> {
  const { pathname, searchParams, search } = request.nextUrl;
  const legacy = legacyCloudHostResponse({
    host: request.headers.get("host") ?? "",
    pathname,
    search,
  });
  if (legacy) return legacy;

  // Cookie CSRF: SameSite=Lax does not stop sibling subdomains (e.g. docs). Every
  // request that changes something and carries our session cookie needs an allowlisted
  // Origin, on pages such as /account/delete as well as under /api. The refresh cookie
  // counts too: a later step can exchange it for a session, and that exchange must not
  // run for a foreign Origin. Auth routes run a stricter check of their own.
  const cookieHeader = request.headers.get("cookie");
  if (
    !pathname.startsWith("/api/auth/") &&
    (cookieHeaderHasAccessToken(cookieHeader) ||
      Boolean(readCookieValue(cookieHeader, REFRESH_TOKEN_COOKIE)))
  ) {
    const csrf = assertManagedMutatingOrigin(request);
    if (csrf) return csrf;
  }

  // Gateway-shaped console routes authenticate in the handler (API key / Stripe
  // signature). They are not document navigations and must not 404 as pages.
  if (
    pathname.startsWith("/v1/") ||
    pathname.startsWith("/events/") ||
    pathname.startsWith("/mcp/")
  ) {
    return NextResponse.next({ request: { headers: sanitizedRequestHeaders(request) } });
  }

  if (pathname.startsWith("/api/")) {
    // E2E harness routes gate themselves with CLAWQL_E2E_HARNESS=1.
    if (pathname.startsWith("/api/e2e/")) {
      // Production builds do not honor the harness. Answer the same for every method.
      if (process.env.NODE_ENV === "production") {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
      return NextResponse.next({ request: { headers: sanitizedRequestHeaders(request) } });
    }
    // Liveness & Prometheus scrape for probes / desktop waitForHttp — no secrets.
    if (
      pathname === "/api/healthz" ||
      pathname === "/api/k8s/health" ||
      pathname === "/api/runtime/dashboard" ||
      pathname === "/api/metrics" ||
      pathname === "/api/status"
    ) {
      return NextResponse.next({ request: { headers: sanitizedRequestHeaders(request) } });
    }

    if (!apiHostAllowed(request)) {
      return NextResponse.json({ error: "Forbidden host" }, { status: 403 });
    }

    // Auth session routes set cookies; allow without prior credential.
    if (pathname.startsWith("/api/auth/")) {
      return nextWithAuthHeader(request);
    }

    // Guest thread views authenticate with an unguessable token, not a console session.
    if (pathname === "/api/managed/agent-chat/guest") {
      return nextWithAuthHeader(request);
    }

    // Runner protocol authenticates with a pairing code or runner token in the handler.
    if (pathname.startsWith("/api/runner/v1/")) {
      return nextWithAuthHeader(request);
    }

    // The console API needs an allowlisted Origin even without a cookie, unless the
    // caller sends a Bearer or desktop token.
    if (pathname.startsWith("/api/managed/")) {
      const csrf = assertManagedMutatingOrigin(request);
      if (csrf) return csrf;
    }

    const needsCred =
      pathname.startsWith("/api/managed/") ||
      pathname.startsWith("/api/agent/") ||
      pathname.startsWith("/api/local/");

    const renewed = needsCred ? await renewSession(request) : null;

    // k8s secret routes use CLAWQL_DASHBOARD_SYNC_TOKEN (checked in handler).
    if (needsCred && !renewed && !hasApiCredential(request)) {
      // Desktop / local: require the per-launch token. Managed: require cookie or Bearer.
      // Outside production, managed mock may still run — handlers decide.
      const isProd = process.env.NODE_ENV === "production";
      const desktop = process.env.CLAWQL_DESKTOP_MODE === "1";
      // V1: CLAWQL_E2E_HARNESS must not skip auth in production (managed or otherwise).
      const e2e = !isProd && process.env.CLAWQL_E2E_HARNESS === "1";
      if (desktop || (isProd && !e2e) || pathname.startsWith("/api/local/")) {
        return NextResponse.json({ error: "Authentication required" }, { status: 401 });
      }
    }

    return keepRenewedSession(
      NextResponse.next({ request: { headers: sanitizedRequestHeaders(request, renewed) } }),
      renewed
    );
  }

  // Pages, and the console's own routes outside /api such as /session and /org/export.
  const renewed =
    isManagedConsole() && !isAuthPublicPath(pathname) ? await renewSession(request) : null;

  // Managed UI session gate (document navigations).
  const gate = managedUiSessionGate({
    pathname,
    method: request.method,
    cookieHeader: request.headers.get("cookie"),
    search,
  });
  if (gate.action === "redirect" && !renewed) {
    return NextResponse.redirect(new URL(gate.loginPath, request.nextUrl.origin));
  }

  if (pathname === "/audit" && request.method === "GET") {
    if (searchParams.has("format")) {
      return nextWithAuthHeader(request, renewed);
    }

    const accept = request.headers.get("accept") ?? "";
    if (accept.includes("application/json")) {
      return nextWithAuthHeader(request, renewed);
    }

    const dest = request.headers.get("sec-fetch-dest") ?? "";
    const wantsDocument = dest === "document" || accept.includes("text/html");
    if (!wantsDocument) {
      return nextWithAuthHeader(request, renewed);
    }

    const url = request.nextUrl.clone();
    url.pathname = "/console/audit";
    const rewritten = NextResponse.rewrite(url, {
      request: { headers: sanitizedRequestHeaders(request, renewed) },
    });
    return keepRenewedSession(withAuthPublicHeader(request, rewritten), renewed);
  }

  return nextWithAuthHeader(request, renewed);
}

export const config = {
  matcher: [
    "/audit",
    "/api/:path*",
    /*
     * Managed UI pages — exclude Next internals and static assets.
     */
    "/((?!_next/static|_next/image|favicon.ico|sw\\.js|manifest\\.webmanifest|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
