/**
 * Paths that must stay reachable without a managed session (sign-in / reset / SSO).
 */

const AUTH_PUBLIC_EXACT = new Set([
  "/login",
  "/logout",
  "/auth/reset",
  "/auth/callback",
  "/auth/confirm",
]);

const AUTH_PUBLIC_PREFIXES = ["/api/auth/"] as const;

/** Document / API routes that do not require a session cookie. */
export function isAuthPublicPath(pathname: string): boolean {
  if (AUTH_PUBLIC_EXACT.has(pathname)) return true;
  for (const prefix of AUTH_PUBLIC_PREFIXES) {
    if (pathname === prefix.slice(0, -1) || pathname.startsWith(prefix)) return true;
  }
  return false;
}

/** Safe relative next path after login (block open redirects). */
export function safeNextPath(raw: string | null | undefined, fallback = "/"): string {
  const v = (raw ?? "").trim();
  if (!v.startsWith("/") || v.startsWith("//") || v.includes("://")) return fallback;
  if (isAuthPublicPath(v.split("?")[0] ?? v)) return fallback;
  return v;
}
