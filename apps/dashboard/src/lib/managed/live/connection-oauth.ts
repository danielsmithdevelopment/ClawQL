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
import { writeJsonObjectFileAtomic } from "clawql-core";
import { Effect } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { accessTokenAuthTimeSec, recentAuthSatisfied } from "@/lib/managed/approve-webauthn";
import { connectionLinkOrigin } from "@/lib/managed/console-origin";
import {
  CONNECTION_FRESH_SIGN_IN_SECONDS,
  ConnectionAccountsError,
  readOrgConnectionSecretsForRevocationEffect,
  upsertOAuthConnectionAccountEffect,
} from "@/lib/managed/live/connection-accounts";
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

async function readPending(home: string): Promise<OAuthPendingFile> {
  try {
    const raw = await readFile(join(home, "Connections", "oauth-pending.json"), "utf8");
    return JSON.parse(raw) as OAuthPendingFile;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return emptyPending();
    throw e;
  }
}

function createFileAuthFlowPersistence(home: string): AuthFlowPersistence {
  return {
    storeFlowState: (state, data) =>
      Effect.tryPromise({
        try: async () => {
          const file = await readPending(home);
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
          await writeJsonObjectFileAtomic(join(home, "Connections", "oauth-pending.json"), next);
        },
        catch: (cause) => cause,
      }),
    getFlowState: (state) =>
      Effect.tryPromise({
        try: async () => {
          const file = await readPending(home);
          return file.flows[state] ?? null;
        },
        catch: (cause) => cause,
      }),
    deleteFlowState: (state) =>
      Effect.tryPromise({
        try: async () => {
          const file = await readPending(home);
          const flows = { ...file.flows };
          delete flows[state];
          await writeJsonObjectFileAtomic(join(home, "Connections", "oauth-pending.json"), {
            version: 1,
            flows,
          });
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
    const persistence = createFileAuthFlowPersistence(home);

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
      try: () => readPending(home),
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
      const persistenceEarly = createFileAuthFlowPersistence(home);
      yield* persistenceEarly.deleteFlowState(input.state).pipe(Effect.catch(() => Effect.void));
      return yield* Effect.fail(
        new ConnectionAccountsError("Invalid or expired OAuth state", 400, "invalid_state")
      );
    }

    const persistence = createFileAuthFlowPersistence(home);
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

export type UpstreamOAuthRevocationWarning = {
  readonly accountId: string;
  readonly providerId: string;
  readonly reason: string;
  readonly actionRequired: string;
};

export type UpstreamOAuthRevocationResult = {
  readonly attempted: boolean;
  readonly revoked: boolean;
  readonly warnings: readonly UpstreamOAuthRevocationWarning[];
};

const REVOCATION_TIMEOUT_MS = 10_000;

function extractTokensFromStoredSecret(plaintextSecret: string): {
  readonly accessToken: string | null;
  readonly refreshToken: string | null;
} {
  const trimmed = plaintextSecret.trim();
  if (!trimmed) return { accessToken: null, refreshToken: null };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        kind?: string;
        token?: { accessToken?: unknown; refreshToken?: unknown };
        accessToken?: unknown;
        refreshToken?: unknown;
      };
      const tok = parsed.token ?? parsed;
      const accessToken =
        typeof tok.accessToken === "string" && tok.accessToken.trim()
          ? tok.accessToken.trim()
          : null;
      const refreshToken =
        typeof tok.refreshToken === "string" && tok.refreshToken.trim()
          ? tok.refreshToken.trim()
          : null;
      if (accessToken || refreshToken) {
        return { accessToken, refreshToken };
      }
    } catch {
      // Fall through to raw token string.
    }
  }
  return { accessToken: trimmed, refreshToken: null };
}

function manualRevocationGuidance(providerId: string): string {
  const id = providerId.toLowerCase();
  if (id === "google") {
    return "Revoke the app grant manually in your Google Account third-party access settings.";
  }
  if (id === "github") {
    return "Revoke the OAuth grant or token manually in your GitHub Settings -> Applications / Developer settings.";
  }
  if (id === "slack" || id === "slack_user") {
    return "Revoke the app token manually in your Slack workspace app management settings.";
  }
  return `Revoke any upstream grant manually in your ${providerId} account settings.`;
}

/**
 * Best-effort upstream OAuth token revocation for Google, GitHub, and Slack
 * (T35 Decision 11). Never throws — callers MUST still delete local and Vault
 * secrets cleanly and surface any `warnings` to the user/admin.
 */
export const revokeUpstreamOAuthTokensBestEffortEffect = (input: {
  readonly providerId: string;
  readonly accountId: string;
  readonly authMethod?: string;
  readonly plaintextSecret: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<UpstreamOAuthRevocationResult, never> =>
  Effect.promise(async (): Promise<UpstreamOAuthRevocationResult> => {
    const env = input.env ?? process.env;
    const fetchImpl = input.fetchImpl ?? fetch;
    const providerId = input.providerId.trim().toLowerCase();
    const isSupported =
      providerId === "google" ||
      providerId === "github" ||
      providerId === "slack" ||
      providerId === "slack_user";

    if (!isSupported) {
      return { attempted: false, revoked: false, warnings: [] };
    }

    const warn = (reason: string): UpstreamOAuthRevocationResult => {
      const warning: UpstreamOAuthRevocationWarning = {
        accountId: input.accountId,
        providerId,
        reason,
        actionRequired: manualRevocationGuidance(providerId),
      };
      console.warn(
        `[clawql-oauth-revoke] provider=${providerId} account=${input.accountId} warning=${reason}`
      );
      return { attempted: true, revoked: false, warnings: [warning] };
    };

    if (!input.plaintextSecret?.trim()) {
      // Only warn if it was an OAuth account or supported provider whose token couldn't be read.
      if (input.authMethod === "oauth_code") {
        return warn("stored OAuth token could not be decrypted for upstream revocation");
      }
      return { attempted: false, revoked: false, warnings: [] };
    }

    const { accessToken, refreshToken } = extractTokensFromStoredSecret(input.plaintextSecret);
    const preferredToken = refreshToken || accessToken;
    if (!preferredToken) {
      return warn("stored credential contained no revocable OAuth token");
    }

    try {
      const signal = AbortSignal.timeout(REVOCATION_TIMEOUT_MS);

      if (providerId === "google") {
        const revokeUrl =
          env.CLAWQL_OAUTH_GOOGLE_REVOKE_URL?.trim() || "https://oauth2.googleapis.com/revoke";
        const res = await fetchImpl(revokeUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: preferredToken }).toString(),
          signal,
        });
        if (res.ok) {
          return { attempted: true, revoked: true, warnings: [] };
        }
        return warn(`Google OAuth revoke returned HTTP ${res.status}`);
      }

      if (providerId === "github") {
        const clientId =
          env.CLAWQL_OAUTH_GITHUB_CLIENT_ID?.trim() || env.GITHUB_OAUTH_CLIENT_ID?.trim() || "";
        const clientSecret =
          env.CLAWQL_OAUTH_GITHUB_CLIENT_SECRET?.trim() ||
          env.GITHUB_OAUTH_CLIENT_SECRET?.trim() ||
          "";
        if (!clientId || !clientSecret) {
          return warn(
            "GitHub OAuth app credentials are not configured; skipped upstream grant revocation"
          );
        }
        const apiBase = (
          env.CLAWQL_OAUTH_GITHUB_API_URL?.trim() || "https://api.github.com"
        ).replace(/\/+$/, "");
        const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
        const res = await fetchImpl(
          `${apiBase}/applications/${encodeURIComponent(clientId)}/grant`,
          {
            method: "DELETE",
            headers: {
              authorization: `Basic ${basic}`,
              accept: "application/vnd.github+json",
              "content-type": "application/json",
            },
            body: JSON.stringify({ access_token: accessToken ?? preferredToken }),
            signal,
          }
        );
        if (res.status === 200 || res.status === 204 || res.status === 404) {
          return { attempted: true, revoked: true, warnings: [] };
        }
        return warn(`GitHub OAuth grant revoke returned HTTP ${res.status}`);
      }

      // Slack / slack_user
      const revokeUrl =
        env.CLAWQL_OAUTH_SLACK_REVOKE_URL?.trim() || "https://slack.com/api/auth.revoke";
      const res = await fetchImpl(revokeUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken ?? preferredToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
      });
      if (!res.ok) {
        return warn(`Slack OAuth revoke returned HTTP ${res.status}`);
      }
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (body.ok === true || body.error === "token_revoked") {
        return { attempted: true, revoked: true, warnings: [] };
      }
      return warn(`Slack auth.revoke failed (${body.error ?? "unknown_error"})`);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      return warn(`upstream revocation request failed: ${detail.slice(0, 160)}`);
    }
  });

/**
 * Best-effort upstream OAuth revocation for every connected account in an org,
 * executed BEFORE org deletion wipes Vault and local connection secrets.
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
> =>
  Effect.gen(function* () {
    const entries = yield* readOrgConnectionSecretsForRevocationEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.catch(() => Effect.succeed([])));

    let revokedCount = 0;
    const warnings: UpstreamOAuthRevocationWarning[] = [];
    for (const entry of entries) {
      const res = yield* revokeUpstreamOAuthTokensBestEffortEffect({
        providerId: entry.providerId,
        accountId: entry.accountId,
        authMethod: entry.authMethod,
        plaintextSecret: entry.plaintextSecret,
        env: input.env,
        fetchImpl: input.fetchImpl,
      });
      if (res.revoked) revokedCount += 1;
      warnings.push(...res.warnings);
    }
    return { revokedCount, warnings };
  });
