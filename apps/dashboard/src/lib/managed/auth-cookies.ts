/**
 * Managed console session cookies (Supabase access + refresh).
 * Names match middleware / extractAccessToken / layout readers.
 */

export const ACCESS_TOKEN_COOKIE = "clawql-supabase-access-token";
/** Legacy alias also accepted by readers. */
export const ACCESS_TOKEN_COOKIE_LEGACY = "sb-access-token";
export const REFRESH_TOKEN_COOKIE = "clawql-supabase-refresh-token";
export const SSO_CODE_VERIFIER_COOKIE = "clawql-supabase-code-verifier";

export type SessionCookieTokens = {
  readonly accessToken: string;
  readonly refreshToken?: string;
};

export type CookieWriteOptions = {
  readonly maxAgeSec?: number;
  readonly secure?: boolean;
};

/** Default access-token lifetime when Supabase omits expires_in (1 hour). */
export const DEFAULT_ACCESS_MAX_AGE_SEC = 60 * 60;
export const REFRESH_MAX_AGE_SEC = 60 * 60 * 24 * 30;

export function sessionCookieSecure(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLAWQL_AUTH_COOKIE_SECURE === "0") return false;
  if (env.CLAWQL_AUTH_COOKIE_SECURE === "1") return true;
  return (env.NODE_ENV ?? process.env.NODE_ENV) === "production";
}

export function applySessionCookies(
  store: {
    set: (
      name: string,
      value: string,
      options: {
        httpOnly: boolean;
        secure: boolean;
        sameSite: "lax";
        path: string;
        maxAge: number;
      }
    ) => void;
  },
  tokens: SessionCookieTokens,
  opts: CookieWriteOptions = {}
): void {
  const secure = opts.secure ?? sessionCookieSecure();
  const accessMax = opts.maxAgeSec ?? DEFAULT_ACCESS_MAX_AGE_SEC;
  const common = {
    httpOnly: true,
    secure,
    sameSite: "lax" as const,
    path: "/",
  };
  store.set(ACCESS_TOKEN_COOKIE, tokens.accessToken, { ...common, maxAge: accessMax });
  store.set(ACCESS_TOKEN_COOKIE_LEGACY, tokens.accessToken, { ...common, maxAge: accessMax });
  if (tokens.refreshToken) {
    store.set(REFRESH_TOKEN_COOKIE, tokens.refreshToken, {
      ...common,
      maxAge: REFRESH_MAX_AGE_SEC,
    });
  }
}

export function clearSessionCookies(store: {
  set: (
    name: string,
    value: string,
    options: {
      httpOnly: boolean;
      secure: boolean;
      sameSite: "lax";
      path: string;
      maxAge: number;
    }
  ) => void;
}): void {
  const secure = sessionCookieSecure();
  const clear = {
    httpOnly: true,
    secure,
    sameSite: "lax" as const,
    path: "/",
    maxAge: 0,
  };
  store.set(ACCESS_TOKEN_COOKIE, "", clear);
  store.set(ACCESS_TOKEN_COOKIE_LEGACY, "", clear);
  store.set(REFRESH_TOKEN_COOKIE, "", clear);
  store.set(SSO_CODE_VERIFIER_COOKIE, "", clear);
}

/** True when a request Cookie header carries a managed access token. */
export function cookieHeaderHasAccessToken(cookieHeader: string | null | undefined): boolean {
  const cookie = cookieHeader ?? "";
  return /(?:^|;\s*)(?:sb-access-token|clawql-supabase-access-token)=([^;]+)/.test(cookie);
}

/** Read a single cookie value from a Cookie header. */
export function readCookieValue(
  cookieHeader: string | null | undefined,
  name: string
): string | null {
  const cookie = cookieHeader ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) {
      const raw = rest.join("=");
      try {
        return decodeURIComponent(raw || "") || null;
      } catch {
        return raw || null;
      }
    }
  }
  return null;
}

export function cookieHeaderHasRefreshToken(cookieHeader: string | null | undefined): boolean {
  return Boolean(readCookieValue(cookieHeader, REFRESH_TOKEN_COOKIE)?.trim());
}
