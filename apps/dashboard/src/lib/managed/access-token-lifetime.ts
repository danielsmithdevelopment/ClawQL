/**
 * Derive cookie maxAge from a JWT `exp` claim (unverified decode).
 * Call only after the access token has been verified with Supabase `/auth/v1/user`.
 */

import { DEFAULT_ACCESS_MAX_AGE_SEC } from "@/lib/managed/auth-cookies";

export type AccessTokenLifetime =
  | { readonly ok: true; readonly maxAgeSec: number; readonly exp: number }
  | { readonly ok: false; readonly reason: string };

/** Decode JWT payload without verifying the signature. */
export function decodeJwtPayload(accessToken: string): Record<string, unknown> | null {
  const parts = accessToken.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(json) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Remaining lifetime for the access-token cookie.
 * Caps at DEFAULT_ACCESS_MAX_AGE_SEC; rejects missing/expired `exp`.
 */
export function accessTokenLifetimeFromJwt(
  accessToken: string,
  nowSec: number = Math.floor(Date.now() / 1000),
  maxCapSec: number = DEFAULT_ACCESS_MAX_AGE_SEC
): AccessTokenLifetime {
  const payload = decodeJwtPayload(accessToken);
  if (!payload) {
    return { ok: false, reason: "Access token is not a JWT" };
  }
  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    return { ok: false, reason: "Access token missing exp" };
  }
  const remaining = Math.floor(exp) - nowSec;
  if (remaining <= 0) {
    return { ok: false, reason: "Access token expired" };
  }
  return {
    ok: true,
    exp: Math.floor(exp),
    maxAgeSec: Math.min(remaining, maxCapSec),
  };
}
