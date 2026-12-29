/**
 * Thin Supabase Auth client for the managed console (REST, no MCP tools).
 * Mirrors apps/www signup helpers + clawql-supabase Auth REST shapes.
 */
import { Data, Effect } from "effect";

import { accessTokenLifetimeFromJwt } from "@/lib/managed/access-token-lifetime";
import { loadManagedAuthConfigEffect } from "@/lib/managed/session";

export class SupabaseClientError extends Data.TaggedError("SupabaseClientError")<{
  readonly reason: string;
  readonly status?: number;
  readonly errorCode?: string;
  readonly invalidCredentials?: boolean;
}> {}

export type SupabasePublicConfig = {
  readonly url: string;
  readonly anonKey: string;
};

export type SupabaseAuthTokens = {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresIn?: number;
  readonly userId: string;
  readonly email?: string;
};

type AuthRestBody = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  user?: { id?: string; email?: string };
  error?: string;
  error_code?: string;
  error_description?: string;
  msg?: string;
  message?: string;
};

/**
 * True ONLY when Supabase explicitly rejected the email/password pair as invalid
 * credentials — never for 5xx outages, 429s, network errors, or timeouts.
 */
export function isSupabaseInvalidCredentialsResponse(
  status: number,
  body: Pick<AuthRestBody, "error" | "error_code" | "error_description" | "msg" | "message">
): boolean {
  if (status !== 400 && status !== 401) return false;
  const code = (body.error_code ?? "").trim().toLowerCase();
  if (code === "invalid_credentials") return true;
  const err = (body.error ?? "").trim().toLowerCase();
  const msg = (body.error_description || body.msg || body.message || "").trim();
  if (err === "invalid_grant" && /invalid\s+login\s+credentials|invalid\s+email\s+or\s+password/i.test(msg)) {
    return true;
  }
  return /invalid\s+login\s+credentials|invalid\s+email\s+or\s+password/i.test(msg);
}

export function loadSupabasePublicConfig(
  env: NodeJS.ProcessEnv = process.env
): SupabasePublicConfig | null {
  const cfg = Effect.runSync(loadManagedAuthConfigEffect(env));
  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) return null;
  return { url: cfg.supabaseUrl, anonKey: cfg.supabaseAnonKey };
}

const authRest = (input: {
  readonly cfg: SupabasePublicConfig;
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly method?: string;
}): Effect.Effect<AuthRestBody, SupabaseClientError> =>
  Effect.tryPromise({
    try: async () => {
      const res = await fetch(`${input.cfg.url}/auth/v1${input.path}`, {
        method: input.method ?? "POST",
        headers: {
          apikey: input.cfg.anonKey,
          Authorization: `Bearer ${input.cfg.anonKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input.body),
      });
      const json = (await res.json().catch(() => ({}))) as AuthRestBody;
      if (!res.ok) {
        const reason =
          json.error_description ||
          json.msg ||
          json.message ||
          json.error ||
          `Supabase Auth failed (${res.status})`;
        throw new SupabaseClientError({
          reason,
          status: res.status,
          errorCode: json.error_code ?? json.error,
          invalidCredentials: isSupabaseInvalidCredentialsResponse(res.status, json),
        });
      }
      return json;
    },
    catch: (cause) =>
      cause instanceof SupabaseClientError
        ? cause
        : new SupabaseClientError({
            reason: cause instanceof Error ? cause.message : "Supabase Auth request failed",
            invalidCredentials: false,
          }),
  });

function tokensFromBody(
  body: AuthRestBody,
  fallbackEmail?: string
): Effect.Effect<SupabaseAuthTokens, SupabaseClientError> {
  return Effect.gen(function* () {
    const accessToken = body.access_token?.trim();
    const userId = body.user?.id?.trim();
    if (!accessToken || !userId) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth response missing access_token or user id",
        })
      );
    }
    return {
      accessToken,
      refreshToken: body.refresh_token,
      expiresIn: typeof body.expires_in === "number" ? body.expires_in : undefined,
      userId,
      email: (body.user?.email ?? fallbackEmail)?.trim().toLowerCase(),
    };
  });
}

export const signInWithPasswordEffect = (input: {
  readonly email: string;
  readonly password: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SupabaseAuthTokens, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const email = input.email.trim().toLowerCase();
    const body = yield* authRest({
      cfg,
      path: "/token?grant_type=password",
      body: { email, password: input.password },
    });
    return yield* tokensFromBody(body, email);
  });

/**
 * Supabase Auth reads the return address from the query string only. In the JSON body it
 * is ignored, and the emailed link then opens the project's default site.
 */
const emailLinkPath = (path: "/otp" | "/recover", redirectTo: string): string =>
  `${path}?${new URLSearchParams({ redirect_to: redirectTo })}`;

export const requestMagicLinkEffect = (input: {
  readonly email: string;
  readonly redirectTo: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const email = input.email.trim().toLowerCase();
    yield* authRest({
      cfg,
      path: emailLinkPath("/otp", input.redirectTo),
      body: {
        email,
        create_user: false,
        options: { email_redirect_to: input.redirectTo },
      },
    });
  });

export const updatePasswordEffect = (input: {
  readonly accessToken: string;
  readonly password: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const token = input.accessToken.trim();
    const password = input.password;
    if (!token) {
      return yield* Effect.fail(new SupabaseClientError({ reason: "accessToken is required" }));
    }
    if (!password || password.length < 8) {
      return yield* Effect.fail(
        new SupabaseClientError({ reason: "Password must be at least 8 characters" })
      );
    }
    yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(`${cfg.url}/auth/v1/user`, {
          method: "PUT",
          headers: {
            apikey: cfg.anonKey,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ password }),
        });
        const json = (await res.json().catch(() => ({}))) as AuthRestBody;
        if (!res.ok) {
          throw new Error(
            json.error_description ||
              json.msg ||
              json.message ||
              json.error ||
              `Supabase password update failed (${res.status})`
          );
        }
      },
      catch: (cause) =>
        new SupabaseClientError({
          reason: cause instanceof Error ? cause.message : "Supabase password update failed",
        }),
    });
  });

export const requestPasswordResetEffect = (input: {
  readonly email: string;
  readonly redirectTo: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const email = input.email.trim().toLowerCase();
    yield* authRest({
      cfg,
      path: emailLinkPath("/recover", input.redirectTo),
      body: { email, redirect_to: input.redirectTo },
    });
  });

export const exchangeAuthCodeEffect = (input: {
  readonly code: string;
  readonly codeVerifier: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SupabaseAuthTokens, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const body = yield* authRest({
      cfg,
      path: "/token?grant_type=pkce",
      body: { auth_code: input.code, code_verifier: input.codeVerifier },
    });
    return yield* tokensFromBody(body);
  });

export const verifyRecoveryTokenEffect = (input: {
  readonly tokenHash: string;
  readonly type: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SupabaseAuthTokens, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const body = yield* authRest({
      cfg,
      path: "/verify",
      body: { token_hash: input.tokenHash, type: input.type },
    });
    return yield* tokensFromBody(body);
  });

/**
 * Verify an access token with Supabase before setting session cookies.
 * Uses GET /auth/v1/user (must succeed before any cookie write).
 */
export const verifyAccessTokenEffect = (input: {
  readonly accessToken: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly userId: string; readonly email?: string }, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const token = input.accessToken.trim();
    if (!token) {
      return yield* Effect.fail(new SupabaseClientError({ reason: "accessToken is required" }));
    }
    const body = yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(`${cfg.url}/auth/v1/user`, {
          headers: {
            apikey: cfg.anonKey,
            Authorization: `Bearer ${token}`,
          },
        });
        const json = (await res.json().catch(() => ({}))) as AuthRestBody & {
          id?: string;
          email?: string;
        };
        if (!res.ok) {
          throw new Error(
            json.error_description ||
              json.msg ||
              json.message ||
              json.error ||
              `Supabase user lookup failed (${res.status})`
          );
        }
        return json;
      },
      catch: (cause) =>
        new SupabaseClientError({
          reason: cause instanceof Error ? cause.message : "Supabase token verification failed",
        }),
    });
    const userId = (body.user?.id ?? body.id)?.trim();
    if (!userId) {
      return yield* Effect.fail(
        new SupabaseClientError({ reason: "Supabase user response missing id" })
      );
    }
    const rawEmail = body.user?.email ?? body.email;
    return { userId, email: rawEmail?.trim().toLowerCase() };
  });

/** Exchange a refresh token for a new access session. */
export const refreshSessionEffect = (input: {
  readonly refreshToken: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SupabaseAuthTokens, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const refreshToken = input.refreshToken.trim();
    if (!refreshToken) {
      return yield* Effect.fail(new SupabaseClientError({ reason: "refreshToken is required" }));
    }
    const body = yield* authRest({
      cfg,
      path: "/token?grant_type=refresh_token",
      body: { refresh_token: refreshToken },
    });
    return yield* tokensFromBody(body);
  });

/** GoTrue logout scopes — see Supabase Auth sign-out docs. */
export type SupabaseLogoutScope = "global" | "local" | "others";

/**
 * Revoke server-side session(s) for the bearer access token (best-effort).
 * - `global` — every session for the user (default; full sign-out)
 * - `local` — only this access token's session
 * - `others` — every session except this one (Profile “sign out everywhere else”)
 */
export const signOutAccessTokenEffect = (input: {
  readonly accessToken: string;
  readonly scope?: SupabaseLogoutScope;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, SupabaseClientError> =>
  Effect.gen(function* () {
    const cfg = loadSupabasePublicConfig(input.env);
    if (!cfg) {
      return yield* Effect.fail(
        new SupabaseClientError({
          reason: "Supabase Auth is not configured (NEXT_PUBLIC_SUPABASE_URL / ANON_KEY)",
        })
      );
    }
    const token = input.accessToken.trim();
    if (!token) return;
    const scope = input.scope ?? "global";
    yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(`${cfg.url}/auth/v1/logout?scope=${scope}`, {
          method: "POST",
          headers: {
            apikey: cfg.anonKey,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        if (!res.ok && res.status !== 401 && res.status !== 403) {
          const json = (await res.json().catch(() => ({}))) as AuthRestBody;
          throw new Error(
            json.error_description ||
              json.msg ||
              json.message ||
              json.error ||
              `Supabase logout failed (${res.status})`
          );
        }
      },
      catch: (cause) =>
        new SupabaseClientError({
          reason: cause instanceof Error ? cause.message : "Supabase logout failed",
        }),
    });
  });

function accessTokenNeedsRefresh(accessToken: string): boolean {
  if (!accessToken) return true;
  const life = accessTokenLifetimeFromJwt(accessToken);
  // Only treat confirmed JWT expiry as needing refresh. Opaque / non-exp tokens
  // still go straight to logout; missing access alone triggers refresh when present.
  return !life.ok && life.reason === "Access token expired";
}

/**
 * Sign out with refresh-then-revoke when the access JWT is expired (or missing).
 * Supabase rejects `/logout` with an expired access token, which would leave the
 * refresh token alive; mint a fresh access token first, then revoke.
 */
export const signOutSessionEffect = (input: {
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly scope?: SupabaseLogoutScope;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, SupabaseClientError> =>
  Effect.gen(function* () {
    let accessToken = input.accessToken?.trim() ?? "";
    const refreshToken = input.refreshToken?.trim() ?? "";

    if (accessTokenNeedsRefresh(accessToken) && refreshToken) {
      const tokens = yield* refreshSessionEffect({
        refreshToken,
        env: input.env,
      });
      accessToken = tokens.accessToken;
    }

    if (!accessToken) return;

    yield* signOutAccessTokenEffect({
      accessToken,
      scope: input.scope ?? "global",
      env: input.env,
    });
  });

/**
 * Revoke every Supabase session except the caller's (Profile end-others / end-one).
 * Best-effort when Auth is unconfigured or the access token is missing — local
 * console session store still marks devices ended.
 */
export const revokeOtherSupabaseSessionsEffect = (input: {
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, never> =>
  signOutSessionEffect({
    accessToken: input.accessToken,
    refreshToken: input.refreshToken,
    scope: "others",
    env: input.env,
  }).pipe(Effect.catchTag("SupabaseClientError", () => Effect.void));

/** Build Supabase OAuth authorize URL for SSO (Okta / Azure / Google / …). */
export function buildSsoAuthorizeUrl(input: {
  readonly provider: string;
  readonly redirectTo: string;
  readonly codeChallenge?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const cfg = loadSupabasePublicConfig(input.env);
  if (!cfg) {
    throw new Error("Supabase Auth is not configured");
  }
  const u = new URL(`${cfg.url}/auth/v1/authorize`);
  u.searchParams.set("provider", input.provider.trim().toLowerCase());
  u.searchParams.set("redirect_to", input.redirectTo);
  if (input.codeChallenge) {
    u.searchParams.set("code_challenge", input.codeChallenge);
    u.searchParams.set("code_challenge_method", "S256");
  }
  return u.toString();
}

/** Comma-separated NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS (default: azure). */
export function listSsoProviders(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw =
    env.NEXT_PUBLIC_CLAWQL_SSO_PROVIDERS?.trim() ||
    env.CLAWQL_SUPABASE_SSO_PROVIDERS?.trim() ||
    "azure";
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function ssoProviderLabel(provider: string): string {
  switch (provider) {
    case "azure":
      return "Microsoft / Entra";
    case "google":
      return "Google";
    case "okta":
      return "Okta";
    case "github":
      return "GitHub";
    default:
      return provider.charAt(0).toUpperCase() + provider.slice(1);
  }
}

/** Host façades for route handlers. */
export async function signInWithPassword(input: {
  email: string;
  password: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SupabaseAuthTokens> {
  return Effect.runPromise(signInWithPasswordEffect(input));
}

export async function requestMagicLink(input: {
  email: string;
  redirectTo: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  return Effect.runPromise(requestMagicLinkEffect(input));
}

export async function requestPasswordReset(input: {
  email: string;
  redirectTo: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  return Effect.runPromise(requestPasswordResetEffect(input));
}

export async function exchangeAuthCode(input: {
  code: string;
  codeVerifier: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SupabaseAuthTokens> {
  return Effect.runPromise(exchangeAuthCodeEffect(input));
}

export async function verifyRecoveryToken(input: {
  tokenHash: string;
  type: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SupabaseAuthTokens> {
  return Effect.runPromise(verifyRecoveryTokenEffect(input));
}

export async function verifyAccessToken(input: {
  accessToken: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ userId: string; email?: string }> {
  return Effect.runPromise(verifyAccessTokenEffect(input));
}

export async function refreshSession(input: {
  refreshToken: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SupabaseAuthTokens> {
  return Effect.runPromise(refreshSessionEffect(input));
}

export async function signOutAccessToken(input: {
  accessToken: string;
  scope?: SupabaseLogoutScope;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  return Effect.runPromise(signOutAccessTokenEffect(input));
}

export async function signOutSession(input: {
  accessToken?: string;
  refreshToken?: string;
  scope?: SupabaseLogoutScope;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  return Effect.runPromise(signOutSessionEffect(input));
}
