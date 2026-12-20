/**
 * Paths that must stay reachable without a managed session (sign-in / reset / SSO).
 */

const AUTH_PUBLIC_EXACT = new Set([
  "/login",
  "/logout",
  "/auth/reset",
  "/auth/callback",
  "/auth/confirm",
  // PWA install assets must stay reachable without a session cookie.
  "/sw.js",
  "/manifest.webmanifest",
  "/agent-chat/guest",
  "/api/managed/agent-chat/guest",
]);

const AUTH_PUBLIC_PREFIXES = [
  "/api/auth/",
  "/v1/",
  "/events/",
  "/mcp/",
  "/agent-chat/guest/",
] as const;

/** Sentinel origin when callers omit one (same-origin check still rejects absolute foreign URLs). */
export const SAFE_NEXT_DEFAULT_ORIGIN = "https://console.invalid";

/** Document / API routes that do not require a session cookie. */
export function isAuthPublicPath(pathname: string): boolean {
  if (AUTH_PUBLIC_EXACT.has(pathname)) return true;
  for (const prefix of AUTH_PUBLIC_PREFIXES) {
    if (pathname === prefix.slice(0, -1) || pathname.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Safe relative next path after login (block open redirects).
 * Resolves with the URL parser (catches `\`, tab, protocol-relative) and requires
 * the result to stay on the console origin; returns only pathname + search.
 */
export function safeNextPath(
  raw: string | null | undefined,
  fallback = "/",
  origin: string = SAFE_NEXT_DEFAULT_ORIGIN
): string {
  const input = (raw ?? "").trim();
  if (!input) return fallback;

  // Reject C0 controls / backslash before and after percent-decoding (%5C, %09, …).
  if (/[\\\u0000-\u001f]/.test(input) || /%(?:0[0-9a-f]|5c)/i.test(input)) {
    return fallback;
  }

  let base: URL;
  let resolved: URL;
  try {
    base = new URL(origin);
    resolved = new URL(input, base);
  } catch {
    return fallback;
  }

  if (resolved.origin !== base.origin) return fallback;

  let decodedPath = resolved.pathname;
  try {
    decodedPath = decodeURIComponent(resolved.pathname);
  } catch {
    return fallback;
  }
  if (
    decodedPath.includes("\\") ||
    /[\u0000-\u001f]/.test(decodedPath) ||
    decodedPath.startsWith("//")
  ) {
    return fallback;
  }

  // Re-resolve after decode — catches host reinterpretation quirks.
  try {
    const again = new URL(`${decodedPath}${resolved.search}`, base);
    if (again.origin !== base.origin) return fallback;
  } catch {
    return fallback;
  }

  if (isAuthPublicPath(resolved.pathname)) return fallback;

  const pathAndSearch = `${resolved.pathname}${resolved.search}`;
  return pathAndSearch || fallback;
}
