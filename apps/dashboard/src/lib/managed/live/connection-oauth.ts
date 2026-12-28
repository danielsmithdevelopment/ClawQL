/**
 * Outbound OAuth (authorization code + PKCE) for console connection accounts.
 *
 * - `state` is bound to the console session (org + user + nonce)
 * - Redirect URI is built **only** from `CLAWQL_CONSOLE_ORIGIN`
 * - PKCE verifier lives in encrypted org vault until callback
 * - Tokens are stored encrypted; refresh runs on the server
 */
import {
  AuthorizationCodeFlow,
  createMemoryAuthFlowPersistence,
  GOOGLE_OAUTH_CONFIG,
  MICROSOFT_OAUTH_CONFIG,
  OAUTH_PENDING_STATE_TTL_MS,
  SLACK_CONFIG,
  type AuthFlowPersistence,
  type AuthFlowState,
  type StoredOAuthToken,
} from "clawql-auth";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

import { accessTokenAuthTimeSec, recentAuthSatisfied } from "@/lib/managed/approve-webauthn";
import { connectionLinkOrigin } from "@/lib/managed/console-origin";
import {
  CONNECTION_FRESH_SIGN_IN_SECONDS,
  ConnectionAccountsError,
  upsertOAuthConnectionAccountEffect,
} from "@/lib/managed/live/connection-accounts";
import {
  revokeOrgUpstreamOAuthTokensBestEffortEffect,
  revokeUpstreamOAuthTokenBestEffortEffect,
  type UpstreamOAuthRevocationResult,
  type UpstreamOAuthRevocationWarning,
} from "clawql-payments";
import { findConnectionCatalogEntry } from "@/lib/managed/live/connection-catalog";
import {
  GOOGLE_CONNECT_UNAVAILABLE_CODE,
  GOOGLE_CONNECT_UNAVAILABLE_MESSAGE,
  isHostedGoogleConnectBlocked,
} from "@/lib/managed/live/hosted-google-connect";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

type OAuthPendingFile = {
  readonly version: 1;
  readonly flows: Record<
    string,
    AuthFlowState & {
      readonly orgId: string;
      readonly userId: string;
      readonly sessionFingerprint: string;
      readonly ownership: "org" | "personal";
      readonly handle?: string;
      readonly accountId?: string;
    }
  >;
};

const emptyPending = (): OAuthPendingFile => ({ version: 1, flows: {} });

function consoleOrigin(env: NodeJS.ProcessEnv): string {
  try {
    return connectionLinkOrigin(env);
  } catch {
    throw new ConnectionAccountsError(
      "CLAWQL_CONSOLE_ORIGIN required to start OAuth",
      500,
      "console_origin_required"
    );
  }
}

/** Redirect URL — never derived from request Host. */
export function connectionOAuthRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  return `${consoleOrigin(env)}/api/managed/connections/oauth/callback`;
}

function sessionFingerprint(session: ManagedSession): string {
  return createHash("sha256")
    .update(`${session.orgId}:${session.userId}:${session.accessToken?.slice(0, 24) ?? ""}`)
    .digest("hex")
    .slice(0, 32);
}

function oauthClientConfig(
  providerId: string,
  env: NodeJS.ProcessEnv
): {
  authEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  scope: string[];
} | null {
  const id = providerId.toLowerCase();
  if (id === "google") {
    const clientId = env.CLAWQL_OAUTH_GOOGLE_CLIENT_ID?.trim();
    if (!clientId) return null;
    return {
      authEndpoint: env.CLAWQL_OAUTH_GOOGLE_AUTH_URL?.trim() || GOOGLE_OAUTH_CONFIG.authEndpoint,
      tokenEndpoint: env.CLAWQL_OAUTH_GOOGLE_TOKEN_URL?.trim() || GOOGLE_OAUTH_CONFIG.tokenEndpoint,
      clientId,
      clientSecret: env.CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET?.trim() || undefined,
      scope: GOOGLE_OAUTH_CONFIG.scopes.drive_read ?? [
        "https://www.googleapis.com/auth/drive.readonly",
      ],
    };
  }
  if (id === "microsoft") {
    const clientId = env.CLAWQL_OAUTH_MICROSOFT_CLIENT_ID?.trim();
    if (!clientId) return null;
    return {
      authEndpoint:
        env.CLAWQL_OAUTH_MICROSOFT_AUTH_URL?.trim() || MICROSOFT_OAUTH_CONFIG.authEndpoint,
      tokenEndpoint:
        env.CLAWQL_OAUTH_MICROSOFT_TOKEN_URL?.trim() || MICROSOFT_OAUTH_CONFIG.tokenEndpoint,
      clientId,
      clientSecret: env.CLAWQL_OAUTH_MICROSOFT_CLIENT_SECRET?.trim() || undefined,
      scope: MICROSOFT_OAUTH_CONFIG.scopes.mail_read ?? ["Mail.Read"],
    };
  }
  if (id === "slack" || id === "slack_user") {
    const clientId = env.CLAWQL_OAUTH_SLACK_CLIENT_ID?.trim();
    if (!clientId) return null;
    return {
      authEndpoint: env.CLAWQL_OAUTH_SLACK_AUTH_URL?.trim() || SLACK_CONFIG.oauth.authEndpoint,
      tokenEndpoint: env.CLAWQL_OAUTH_SLACK_TOKEN_URL?.trim() || SLACK_CONFIG.oauth.tokenEndpoint,
      clientId,
      clientSecret: env.CLAWQL_OAUTH_SLACK_CLIENT_SECRET?.trim() || undefined,
      scope: SLACK_CONFIG.oauth.scopes.read_messages ?? ["channels:history"],
    };
  }
  return null;
}

function parsePending(parsed: Record<string, unknown> | null): OAuthPendingFile {
  if (!parsed) return emptyPending();
  const raw = parsed as Partial<OAuthPendingFile>;
  const flows =
    raw.flows && typeof raw.flows === "object" && !Array.isArray(raw.flows)
      ? { ...(raw.flows as OAuthPendingFile["flows"]) }
      : {};
  return { version: 1, flows };
}

async function readPending(
  home: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OAuthPendingFile> {
  const parsed = await readJsonObjectFile(join(home, "Connections", "oauth-pending.json"), env);
  return parsePending(parsed);
}

function createFileAuthFlowPersistence(
  home: string,
  env: NodeJS.ProcessEnv = process.env
): AuthFlowPersistence {
  const path = join(home, "Connections", "oauth-pending.json");
  return {
    storeFlowState: (state, data) =>
      Effect.tryPromise({
        try: async () => {
          await updateJsonObject(
            path,
            (parsed) => {
              const file = parsePending(parsed);
              // AuthFlowState only — session binding fields are written by startEffect wrapper.
              const next: OAuthPendingFile = {
                version: 1,
                flows: {
                  ...file.flows,
                  [state]: {
                    ...data,
                    orgId: (data as { orgId?: string }).orgId ?? "",
                    userId: (data as { userId?: string }).userId ?? "",
                    sessionFingerprint:
                      (data as { sessionFingerprint?: string }).sessionFingerprint ?? "",
                    ownership: (data as { ownership?: "org" | "personal" }).ownership ?? "org",
                    handle: (data as { handle?: string }).handle,
                    accountId: (data as { accountId?: string }).accountId,
                  },
                },
              };
              return next as unknown as Record<string, unknown>;
            },
            env
          );
        },
        catch: (cause) => cause,
      }),
    getFlowState: (state) =>
      Effect.tryPromise({
        try: async () => {
          const file = await readPending(home, env);
          return file.flows[state] ?? null;
        },
        catch: (cause) => cause,
      }),
    deleteFlowState: (state) =>
      Effect.tryPromise({
        try: async () => {
          await updateJsonObject(
            path,
            (parsed) => {
              const file = parsePending(parsed);
              const flows = { ...file.flows };
              delete flows[state];
              return { version: 1, flows };
            },
            env
          );
        },
        catch: (cause) => cause,
      }),
    setOAuthToken: () => Effect.void,
  };
}

export const startConnectionOAuthEffect = (input: {
  readonly session: ManagedSession;
  readonly providerId: string;
  readonly ownership?: "org" | "personal";
  readonly handle?: string;
  readonly accountId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly authorizationUrl: string; readonly state: string },
  ConnectionAccountsError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    yield* assertSessionBillingAdminEffect({
      orgId: input.session.orgId,
      session: input.session,
      env,
    }).pipe(
      Effect.mapError(
        () => new ConnectionAccountsError("Billing admin role required", 403, "not_billing_admin")
      )
    );

    const authTime =
      accessTokenAuthTimeSec(input.session.accessToken) ??
      (input.session.mode === "mock" ? Math.floor(Date.now() / 1000) : undefined);
    const maxAgeRaw = env.CLAWQL_ACCOUNT_DELETE_MAX_AUTH_AGE_SECONDS?.trim();
    const maxAge =
      maxAgeRaw && Number.isFinite(Number(maxAgeRaw))
        ? Math.floor(Number(maxAgeRaw))
        : CONNECTION_FRESH_SIGN_IN_SECONDS;
    if (!recentAuthSatisfied(authTime, maxAge)) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "sign in again before starting OAuth",
          401,
          "reauthentication_required"
        )
      );
    }

    const providerId = input.providerId.trim().toLowerCase();
    if (isHostedGoogleConnectBlocked(providerId, env)) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          GOOGLE_CONNECT_UNAVAILABLE_MESSAGE,
          403,
          GOOGLE_CONNECT_UNAVAILABLE_CODE,
        ),
      );
    }
    const catalog = findConnectionCatalogEntry(providerId);
    if (!catalog || !catalog.authMethods.includes("oauth_code")) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          `OAuth is not available for ${providerId}`,
          400,
          "oauth_unsupported"
        )
      );
    }
    const oauthCfg = oauthClientConfig(providerId, env);
    if (!oauthCfg) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          `OAuth client is not configured for ${providerId}`,
          503,
          "oauth_not_configured"
        )
      );
    }

    const home = yield* resolveDashboardManagedHomeEffect({
      orgId: input.session.orgId,
      env,
    }).pipe(
      Effect.mapError((e) => new ConnectionAccountsError(e.detail ?? e.reason, 400, "org_invalid"))
    );

    const redirectUri = connectionOAuthRedirectUri(env);
    const fingerprint = sessionFingerprint(input.session);
    const persistence = createFileAuthFlowPersistence(home, env);

    // Wrap storeFlowState to inject session binding.
    const boundPersistence: AuthFlowPersistence = {
      ...persistence,
      storeFlowState: (state, data) =>
        persistence.storeFlowState(state, {
          ...data,
          orgId: input.session.orgId,
          userId: input.session.userId,
          sessionFingerprint: fingerprint,
          ownership: input.ownership ?? "org",
          handle: input.handle,
          accountId: input.accountId,
        } as AuthFlowState),
    };

    const flow = new AuthorizationCodeFlow({ persistence: boundPersistence });
    const started = yield* flow
      .startFlow({
        providerId,
        authEndpoint: oauthCfg.authEndpoint,
        tokenEndpoint: oauthCfg.tokenEndpoint,
        clientId: oauthCfg.clientId,
        clientSecret: oauthCfg.clientSecret,
        redirectUri,
        scope: oauthCfg.scope,
      })
      .pipe(
        Effect.mapError(
          (e) =>
            new ConnectionAccountsError(
              e instanceof Error ? e.message : "OAuth start failed",
              500,
              "oauth_start_failed"
            )
        )
      );

    return started;
  });

export const completeConnectionOAuthEffect = (input: {
  readonly session: ManagedSession;
  readonly code: string;
  readonly state: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly accountId: string; readonly lastFour: string },
  ConnectionAccountsError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const home = yield* resolveDashboardManagedHomeEffect({
      orgId: input.session.orgId,
      env,
    }).pipe(
      Effect.mapError((e) => new ConnectionAccountsError(e.detail ?? e.reason, 400, "org_invalid"))
    );

    const pending = yield* Effect.tryPromise({
      try: () => readPending(home, env),
      catch: (cause) =>
        new ConnectionAccountsError(
          cause instanceof Error ? cause.message : String(cause),
          500,
          "oauth_pending_read_failed"
        ),
    });
    const flowState = pending.flows[input.state];
    if (!flowState) {
      return yield* Effect.fail(
        new ConnectionAccountsError("Invalid or expired OAuth state", 400, "invalid_state")
      );
    }
    if (flowState.orgId !== input.session.orgId || flowState.userId !== input.session.userId) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "OAuth state does not match this session",
          403,
          "state_session_mismatch"
        )
      );
    }
    if (flowState.sessionFingerprint !== sessionFingerprint(input.session)) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "OAuth state does not match this session",
          403,
          "state_session_mismatch"
        )
      );
    }
    if (isHostedGoogleConnectBlocked(flowState.providerId, env)) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          GOOGLE_CONNECT_UNAVAILABLE_MESSAGE,
          403,
          GOOGLE_CONNECT_UNAVAILABLE_CODE,
        ),
      );
    }

    const ageMs = Date.now() - flowState.createdAtMs;
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > OAUTH_PENDING_STATE_TTL_MS) {
      const persistenceEarly = createFileAuthFlowPersistence(home, env);
      yield* persistenceEarly.deleteFlowState(input.state).pipe(Effect.catch(() => Effect.void));
      return yield* Effect.fail(
        new ConnectionAccountsError("Invalid or expired OAuth state", 400, "invalid_state")
      );
    }

    const persistence = createFileAuthFlowPersistence(home, env);
    // Memory setOAuthToken no-op — we persist via upsertOAuthConnectionAccountEffect.
    const mem = createMemoryAuthFlowPersistence();
    const hybrid: AuthFlowPersistence = {
      storeFlowState: persistence.storeFlowState,
      getFlowState: persistence.getFlowState,
      deleteFlowState: persistence.deleteFlowState,
      setOAuthToken: mem.setOAuthToken,
    };

    const flow = new AuthorizationCodeFlow({ persistence: hybrid });
    // handleCallback deletes state before code exchange (one-time).
    const token = yield* flow
      .handleCallback(input.code, input.state, {
        providerId: flowState.providerId,
        tokenEndpoint: flowState.tokenEndpoint,
        clientId: flowState.clientId,
        clientSecret: flowState.clientSecret,
        redirectUri: flowState.redirectUri,
      })
      .pipe(
        Effect.mapError(
          (e) =>
            new ConnectionAccountsError(
              e instanceof Error ? e.message : "OAuth callback failed",
              400,
              "oauth_exchange_failed"
            )
        )
      );

    const result = yield* upsertOAuthConnectionAccountEffect({
      session: input.session,
      providerId: flowState.providerId,
      token: token as StoredOAuthToken,
      handle: flowState.handle,
      ownership: flowState.ownership,
      accountId: flowState.accountId,
      env,
    });

    return { accountId: result.account.id, lastFour: result.lastFour };
  });

/** Build a server-side refresh for a stored OAuth account (used by gateway materialization). */
export function opaqueOAuthStateNonce(): string {
  return randomBytes(16).toString("hex");
}

export type { UpstreamOAuthRevocationResult, UpstreamOAuthRevocationWarning };

/**
 * Best-effort upstream OAuth token revocation for Google, GitHub, and Slack
 * (delegates to the canonical safe implementation in `clawql-payments`:
 * `authMethod === "oauth_code"` only, GitHub `/token` never `/grant`, Google
 * multi-org account check).
 */
export const revokeUpstreamOAuthTokensBestEffortEffect = (input: {
  readonly orgId?: string;
  readonly providerId: string;
  readonly accountId: string;
  readonly authMethod?: string;
  readonly handle?: string | null;
  readonly providerAccountId?: string | null;
  readonly email?: string | null;
  readonly plaintextSecret: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<UpstreamOAuthRevocationResult, never> =>
  revokeUpstreamOAuthTokenBestEffortEffect(input);

/**
 * Best-effort upstream OAuth revocation for every `oauth_code` connection in an org.
 */
export const revokeAllOrgUpstreamOAuthTokensBestEffortEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<
  {
    readonly revokedCount: number;
    readonly warnings: readonly UpstreamOAuthRevocationWarning[];
  },
  never
> => revokeOrgUpstreamOAuthTokensBestEffortEffect(input);
