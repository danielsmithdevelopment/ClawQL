/**
 * Managed cloud.ontologiql.com console session.
 * Prefers Supabase Auth; falls back to Acme fixture when mock is allowed.
 * Production managed never honors harness / mock flags (V1 / audit 8.01).
 *
 * Anti-demo / empty-org Playwright drives identity via fake Supabase
 * `/auth/v1/user` + access-token cookie only — no product env bypass.
 */
import { Context, Data, Effect, Layer } from "effect";

import { isProdManagedConsole } from "@/lib/managed/prod-harness-refuse";
import {
  claimsFromSupabaseUserBody,
  type SupabaseUserClaims,
} from "@/lib/managed/supabase-user-claims";

export type ManagedAuthMode = "supabase" | "mock";

export type ManagedSession = {
  readonly mode: ManagedAuthMode;
  readonly userId: string;
  readonly email: string;
  /** True when the identity provider confirmed the session email. */
  readonly emailVerified?: boolean;
  readonly displayName: string;
  readonly role: string;
  readonly initials: string;
  readonly orgId: string;
  readonly orgName: string;
  readonly planLabel: string;
  readonly accessToken?: string;
};

export class ManagedSessionError extends Data.TaggedError("ManagedSessionError")<{
  readonly reason: string;
  /** The identity service answered and refused this token. Unset when it could not answer. */
  readonly tokenRefused?: boolean;
}> {}

export const MOCK_MANAGED_SESSION: ManagedSession = {
  mode: "mock",
  userId: "mock-dana-reyes",
  email: "dana@acme.example",
  displayName: "Dana Reyes",
  role: "Org admin",
  initials: "DR",
  orgId: "org_acme_robotics",
  orgName: "Acme Robotics",
  planLabel: "Team plan",
};

function envTruthy(v: string | undefined): boolean {
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t === "1" || t === "true" || t === "yes" || t === "on";
}

export type ManagedAuthConfig = {
  readonly supabaseUrl: string | undefined;
  readonly supabaseAnonKey: string | undefined;
  readonly allowMock: boolean;
};

/** Resolve public Supabase + mock flags for the managed console. */
export const loadManagedAuthConfigEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ManagedAuthConfig> =>
  Effect.sync(() => {
    const supabaseUrl =
      env.NEXT_PUBLIC_SUPABASE_URL?.trim() || env.CLAWQL_SUPABASE_URL?.trim() || undefined;
    const supabaseAnonKey =
      env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
      env.CLAWQL_SUPABASE_ANON_KEY?.trim() ||
      undefined;
    const forceMock = envTruthy(env.CLAWQL_MANAGED_AUTH_MOCK);
    const configured = Boolean(supabaseUrl && supabaseAnonKey);
    const isProd = (env.NODE_ENV ?? process.env.NODE_ENV) === "production";
    const prodManaged = isProdManagedConsole(env);
    const e2e = env.CLAWQL_E2E_HARNESS === "1";
    const desktopFixture =
      envTruthy(env.CLAWQL_DESKTOP_MODE) && envTruthy(env.CLAWQL_DESKTOP_MANAGED_FIXTURE);
    // Cloud production never allows mock (V1 / audit 8.01). Harness / desktop
    // fixture stay non-production only — boot also refuses those flags via
    // instrumentation when the surface is managed.
    const allowMock = prodManaged
      ? false
      : e2e || desktopFixture || (!isProd && (forceMock || !configured));
    return {
      supabaseUrl: supabaseUrl?.replace(/\/$/, ""),
      supabaseAnonKey,
      allowMock,
    };
  });

export const resolveManagedSessionEffect = (input: {
  readonly accessToken?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ManagedSession, ManagedSessionError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const cfg = yield* loadManagedAuthConfigEffect(env);
    const token = input.accessToken?.trim();

    if (token && cfg.supabaseUrl && cfg.supabaseAnonKey) {
      const claims = yield* fetchSupabaseUserEffect({
        url: cfg.supabaseUrl,
        anonKey: cfg.supabaseAnonKey,
        accessToken: token,
      });
      // BB1: never invent an org. Missing app_metadata.org_id means no membership —
      // managed routes must 403 (do not fall back to CLAWQL_MANAGED_ORG_ID / org_pending).
      return {
        mode: "supabase" as const,
        userId: claims.userId,
        email: claims.email,
        emailVerified: claims.emailVerified,
        displayName: claims.displayName,
        role: claims.role,
        initials: initialsFromName(claims.displayName),
        orgId: claims.orgId?.trim() || "",
        orgName: claims.orgId ? claims.orgName : "",
        planLabel: claims.planLabel,
        accessToken: token,
      };
    }

    if (cfg.allowMock) {
      return MOCK_MANAGED_SESSION;
    }

    // No credential: unauthenticated (layout / 404s must not treat this as misconfig).
    if (!token) {
      return yield* Effect.fail(
        new ManagedSessionError({
          reason: "Authentication required",
        })
      );
    }

    // Token / auth action present but Supabase public config missing.
    return yield* Effect.fail(
      new ManagedSessionError({
        reason:
          "Supabase Auth is required for the managed console. Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY, or CLAWQL_MANAGED_AUTH_MOCK=1 for local UI work.",
      })
    );
  });

const recoverManagedSessionError = (
  env: NodeJS.ProcessEnv,
  e: ManagedSessionError
): Effect.Effect<ManagedSession, never> => {
  const prodManaged = isProdManagedConsole(env);
  const isProd = (env.NODE_ENV ?? process.env.NODE_ENV) === "production";
  const e2e = env.CLAWQL_E2E_HARNESS === "1";
  const desktopFixture =
    envTruthy(env.CLAWQL_DESKTOP_MODE) && envTruthy(env.CLAWQL_DESKTOP_MANAGED_FIXTURE);
  // Never silently fixture an unauthenticated cloud prod session (V1).
  // Non-production (or non-managed) may still use E2E / desktop fixture.
  if (!prodManaged && (!isProd || e2e || desktopFixture)) {
    return Effect.succeed(MOCK_MANAGED_SESSION);
  }
  return Effect.die(new Error(e.reason));
};

const fetchSupabaseUserEffect = (input: {
  readonly url: string;
  readonly anonKey: string;
  readonly accessToken: string;
}): Effect.Effect<SupabaseUserClaims, ManagedSessionError> =>
  Effect.tryPromise({
    try: async () => {
      const res = await fetch(`${input.url}/auth/v1/user`, {
        headers: {
          apikey: input.anonKey,
          Authorization: `Bearer ${input.accessToken}`,
        },
      });
      const body = (await res.json().catch(() => ({}))) as Parameters<
        typeof claimsFromSupabaseUserBody
      >[0] & {
        msg?: string;
        message?: string;
        error_description?: string;
      };
      if (!res.ok) {
        throw new ManagedSessionError({
          reason:
            body.error_description ||
            body.msg ||
            body.message ||
            `Supabase user lookup failed (${res.status})`,
          tokenRefused: res.status === 401 || res.status === 403,
        });
      }
      const claims = claimsFromSupabaseUserBody(body);
      if (!claims) throw new Error("Supabase user response missing id");
      return claims;
    },
    catch: (cause) =>
      cause instanceof ManagedSessionError
        ? cause
        : new ManagedSessionError({
            reason: cause instanceof Error ? cause.message : "Supabase session verification failed",
          }),
  });

export function initialsFromName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

export class ManagedSessionService extends Context.Service<
  ManagedSessionService,
  {
    readonly loadConfig: (env?: NodeJS.ProcessEnv) => Effect.Effect<ManagedAuthConfig>;
    readonly resolve: (input: {
      readonly accessToken?: string | null;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<ManagedSession, ManagedSessionError>;
  }
>()("clawql/ManagedSessionService") {}

export const ManagedSessionServiceLive = Layer.succeed(
  ManagedSessionService,
  ManagedSessionService.of({
    loadConfig: (env) => loadManagedAuthConfigEffect(env),
    resolve: (input) => resolveManagedSessionEffect(input),
  })
);

/**
 * Async host boundary for Next.js layouts / server components.
 * Required when resolving via Supabase (anti-demo stub + cookie, real auth).
 */
export async function resolveManagedSession(input: {
  readonly accessToken?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<ManagedSession> {
  const env = input.env ?? process.env;
  return Effect.runPromise(
    resolveManagedSessionEffect(input).pipe(
      Effect.catchTag("ManagedSessionError", (e) => recoverManagedSessionError(env, e))
    )
  );
}

/**
 * Sync host boundary for mock-only / non-Promise paths.
 * Do not call with a live Supabase token — use {@link resolveManagedSession}.
 */
export function resolveManagedSessionSync(input: {
  readonly accessToken?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): ManagedSession {
  const env = input.env ?? process.env;
  return Effect.runSync(
    resolveManagedSessionEffect(input).pipe(
      Effect.catchTag("ManagedSessionError", (e) => recoverManagedSessionError(env, e))
    )
  );
}

/**
 * Root layout session for managed console.
 * Unauthenticated (no token, mock disallowed) must not throw — deleted routes and
 * other 404s still run root layout, and Docker smoke expects HTTP 404 not 500.
 *
 * Always async: a live access token verifies via Supabase (`fetch`), including the
 * anti-demo stub. Sync `resolveManagedSessionSync` is mock-only.
 */
export type ManagedLayoutSessionResult =
  | { readonly kind: "session"; readonly session: ManagedSession }
  | { readonly kind: "unauthenticated" }
  /** The browser still has a token, but the session was ended or the token expired. */
  | { readonly kind: "signed-out" };

export async function resolveManagedLayoutSession(input: {
  readonly accessToken?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<ManagedLayoutSessionResult> {
  const env = input.env ?? process.env;
  const cfg = Effect.runSync(loadManagedAuthConfigEffect(env));
  const token = input.accessToken?.trim();
  if (!token && !cfg.allowMock) {
    return { kind: "unauthenticated" };
  }
  return Effect.runPromise(
    resolveManagedSessionEffect({ accessToken: token ?? null, env }).pipe(
      Effect.catchTag("ManagedSessionError", (e): Effect.Effect<ManagedSession | null> =>
        e.tokenRefused && !cfg.allowMock ? Effect.succeed(null) : recoverManagedSessionError(env, e)
      ),
      Effect.map((session): ManagedLayoutSessionResult =>
        session ? { kind: "session", session } : { kind: "signed-out" }
      )
    )
  );
}
