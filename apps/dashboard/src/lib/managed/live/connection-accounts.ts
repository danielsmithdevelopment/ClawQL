/**
 * Managed console connection accounts — add / rotate / remove.
 *
 * Metadata: `$ORG_HOME/Connections/accounts.json` (lastFour only; never plaintext).
 * Secrets: `$ORG_HOME/vault/connection-secrets.json` (AES-256-GCM; key from env).
 * Registry: `$ORG_HOME/Connections/registry.json` (enabled bundled provider ids).
 */
import {
  connectionSecretLastFour,
  decryptConnectionSecret,
  encryptConnectionSecret,
  type StoredOAuthToken,
} from "clawql-auth";
import {
  CONNECTION_SECRETS_GENERATION_STATE_REL,
  bumpConnectionSecretsGenerationEffect,
  readJsonObjectFile,
  shouldUsePostgresJsonState,
  updateJsonObject,
} from "clawql-core";
import { Effect } from "effect";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  hashicorpVaultConfigured,
  orgIdFromHome,
  readHashicorpConnectionSecretsEffect,
  updateHashicorpConnectionSecretsEffect,
} from "@/lib/managed/live/hashicorp-connection-secrets";

import { accessTokenAuthTimeSec, recentAuthSatisfied } from "@/lib/managed/approve-webauthn";
import { readManagedDataSource } from "@/lib/managed/data-source";
import {
  findConnectionCatalogEntry,
  type ConnectionCatalogAuthMethod,
} from "@/lib/managed/live/connection-catalog";
import {
  GOOGLE_CONNECT_UNAVAILABLE_CODE,
  GOOGLE_CONNECT_UNAVAILABLE_MESSAGE,
  isHostedGoogleConnectBlocked,
} from "@/lib/managed/live/hosted-google-connect";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import type { AuditActionName } from "@/lib/managed/live/audit-chain";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

/** Same 5-minute window as org export / org delete. */
export const CONNECTION_FRESH_SIGN_IN_SECONDS = 300;

/** Relative path under org home — skipped entirely by org export. */
export const CONNECTION_SECRETS_REL_PATH = "vault/connection-secrets.json";

/** Bumped on add/rotate/remove so gateway per-org caches drop credentials immediately. */
export const CONNECTION_SECRETS_GENERATION_REL_PATH = "vault/connection-secrets.generation";

export type ConnectionAccountStatus = "connected" | "needs-signin" | "needs-attention";

export type ConnectionAccountRecord = {
  readonly id: string;
  readonly connectionId: string;
  readonly providerId: string;
  readonly handle: string;
  readonly ownership: "org" | "personal";
  readonly authMethod: ConnectionCatalogAuthMethod;
  readonly lastFour: string;
  readonly vaultProperty?: string;
  readonly status: ConnectionAccountStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdByUserId: string;
  /** Written by the gateway when the provider answers 401 to this credential. */
  readonly upstreamRejectedAt?: string;
};

type AccountsFile = {
  readonly version: 1;
  readonly accounts: ConnectionAccountRecord[];
};

type SecretsFile = {
  readonly version: 1;
  readonly secrets: Record<string, string>;
};

type RegistryFile = {
  readonly version: 1;
  readonly providers: string[];
};

export class ConnectionAccountsError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ConnectionAccountsError";
    this.status = status;
    this.code = code;
  }
}

const emptyAccounts = (): AccountsFile => ({ version: 1, accounts: [] });
const emptySecrets = (): SecretsFile => ({ version: 1, secrets: {} });
const emptyRegistry = (): RegistryFile => ({ version: 1, providers: [] });

const newAccountId = (): string => `acc_${randomBytes(12).toString("hex")}`;

async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as T;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return fallback;
    throw e;
  }
}

async function readStateJsonFile<T>(
  path: string,
  fallback: T,
  env: NodeJS.ProcessEnv
): Promise<T> {
  const row = await readJsonObjectFile(path, env);
  return row ? (row as T) : fallback;
}

const resolveHomeEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, ConnectionAccountsError> =>
  resolveDashboardManagedHomeEffect({
    orgId: input.orgId,
    env: input.env,
  }).pipe(
    Effect.mapError(
      (e) =>
        new ConnectionAccountsError(
          e.detail ?? e.reason,
          400,
          e.reason === "org_required" ? "org_required" : "org_invalid"
        )
    )
  );

const freshSignInOrFail = (
  session: ManagedSession,
  env: NodeJS.ProcessEnv,
  action: AuditActionName
): Effect.Effect<void, ConnectionAccountsError> =>
  Effect.gen(function* () {
    const authTime =
      accessTokenAuthTimeSec(session.accessToken) ??
      (session.mode === "mock" ? Math.floor(Date.now() / 1000) : undefined);
    const maxAgeRaw = env.CLAWQL_ACCOUNT_DELETE_MAX_AUTH_AGE_SECONDS?.trim();
    const maxAge =
      maxAgeRaw && Number.isFinite(Number(maxAgeRaw))
        ? Math.floor(Number(maxAgeRaw))
        : CONNECTION_FRESH_SIGN_IN_SECONDS;
    if (!recentAuthSatisfied(authTime, maxAge)) {
      yield* appendManagedAuditRuntimeEffect(
        {
          orgId: session.orgId,
          actor: session.displayName || session.email,
          action,
          outcome: "Asked to sign in again before changing connections",
          tone: "warn",
        },
        env
      );
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "sign in again before adding or rotating a connection",
          401,
          "reauthentication_required"
        )
      );
    }
  });

const requireBillingAdminEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, ConnectionAccountsError> =>
  assertSessionBillingAdminEffect({
    orgId: input.session.orgId,
    session: input.session,
    env: input.env,
  }).pipe(
    Effect.mapError(
      () => new ConnectionAccountsError("Billing admin role required", 403, "not_billing_admin")
    )
  );

export const listConnectionAccountsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly ConnectionAccountRecord[], ConnectionAccountsError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") return [];
    const home = yield* resolveHomeEffect({ orgId: input.orgId, env });
    const file = yield* Effect.tryPromise({
      try: () =>
        readStateJsonFile<AccountsFile>(
          join(home, "Connections", "accounts.json"),
          emptyAccounts(),
          env
        ),
      catch: (cause) =>
        new ConnectionAccountsError(
          cause instanceof Error ? cause.message : String(cause),
          500,
          "accounts_read_failed"
        ),
    });
    const secretsFile = yield* readSecretsFileEffect(home, env).pipe(
      Effect.catch(() => Effect.succeed(emptySecrets()))
    );
    // Surface decrypt failures as needs-attention (no secret material in logs/UI).
    return file.accounts.map((account) => {
      if (account.status !== "connected") return account;
      const cipher = secretsFile.secrets[account.id];
      if (!cipher) {
        return { ...account, status: "needs-attention" as const };
      }
      try {
        decryptConnectionSecret(cipher, env, {
          orgId: input.orgId,
          accountId: account.id,
        });
        return account.upstreamRejectedAt
          ? { ...account, status: "needs-attention" as const }
          : account;
      } catch (e: unknown) {
        const reason =
          e && typeof e === "object" && "reason" in e
            ? String((e as { reason: unknown }).reason)
            : "decrypt_failed";
        console.error(
          `[clawql-console] connection secret needs attention account=${account.id} org=${input.orgId} reason=${reason}`
        );
        return { ...account, status: "needs-attention" as const };
      }
    });
  });

export const listEnabledConnectionProvidersEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly string[], ConnectionAccountsError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") return [];
    const home = yield* resolveHomeEffect({ orgId: input.orgId, env });
    const file = yield* Effect.tryPromise({
      try: () =>
        readStateJsonFile<RegistryFile>(
          join(home, "Connections", "registry.json"),
          emptyRegistry(),
          env
        ),
      catch: (cause) =>
        new ConnectionAccountsError(
          cause instanceof Error ? cause.message : String(cause),
          500,
          "registry_read_failed"
        ),
    });
    return file.providers;
  });

const updateAccountsEffect = <T>(
  home: string,
  env: NodeJS.ProcessEnv,
  mutate: (accounts: readonly ConnectionAccountRecord[]) => {
    readonly accounts: ConnectionAccountRecord[];
    readonly result: T;
  }
): Effect.Effect<T, ConnectionAccountsError> =>
  Effect.tryPromise({
    try: async () => {
      let result!: T;
      await updateJsonObject(
        join(home, "Connections", "accounts.json"),
        (current) => {
          const existing = Array.isArray(current?.accounts)
            ? (current.accounts as ConnectionAccountRecord[])
            : [];
          const next = mutate(existing);
          result = next.result;
          return { version: 1, accounts: next.accounts };
        },
        env
      );
      return result;
    },
    catch: (cause) =>
      cause instanceof ConnectionAccountsError
        ? cause
        : new ConnectionAccountsError(
            cause instanceof Error ? cause.message : String(cause),
            500,
            "accounts_write_failed"
          ),
  });

const updateSecretsEffect = (
  home: string,
  change: (current: Record<string, string>) => Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<SecretsFile, ConnectionAccountsError> =>
  Effect.gen(function* () {
    if (hashicorpVaultConfigured(env)) {
      const updated = yield* updateHashicorpConnectionSecretsEffect(
        orgIdFromHome(home),
        change,
        env
      ).pipe(
        Effect.mapError(
          (cause) => new ConnectionAccountsError(cause.message, 503, "vault_write_failed")
        )
      );
      yield* Effect.tryPromise({
        try: async () => {
          try {
            await unlink(join(home, CONNECTION_SECRETS_REL_PATH));
          } catch (e: unknown) {
            if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
          }
        },
        catch: (cause) =>
          new ConnectionAccountsError(
            cause instanceof Error ? cause.message : String(cause),
            500,
            "secrets_write_failed"
          ),
      });
      return updated.file;
    }
    return yield* Effect.tryPromise({
      try: async () => {
        const updated = await updateJsonObject(
          join(home, CONNECTION_SECRETS_REL_PATH),
          (current) => {
            const rawSecrets =
              current?.secrets && typeof current.secrets === "object" && !Array.isArray(current.secrets)
                ? (current.secrets as Record<string, string>)
                : {};
            return { version: 1, secrets: change({ ...rawSecrets }) };
          },
          env
        );
        return {
          version: 1 as const,
          secrets:
            updated.secrets && typeof updated.secrets === "object" && !Array.isArray(updated.secrets)
              ? (updated.secrets as Record<string, string>)
              : {},
        };
      },
      catch: (cause) =>
        new ConnectionAccountsError(
          cause instanceof Error ? cause.message : String(cause),
          500,
          "secrets_write_failed"
        ),
    });
  });

const readSecretsFileEffect = (
  home: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<SecretsFile, ConnectionAccountsError> =>
  Effect.gen(function* () {
    if (hashicorpVaultConfigured(env)) {
      const fromVault = yield* readHashicorpConnectionSecretsEffect(orgIdFromHome(home), env).pipe(
        Effect.mapError(
          (cause) => new ConnectionAccountsError(cause.message, 503, "vault_read_failed")
        )
      );
      if (Object.keys(fromVault.secrets).length > 0) return fromVault;
      const disk = yield* Effect.tryPromise({
        try: () =>
          readJsonFile<SecretsFile>(join(home, CONNECTION_SECRETS_REL_PATH), emptySecrets()),
        catch: () => emptySecrets(),
      }).pipe(Effect.catch(() => Effect.succeed(emptySecrets())));
      if (Object.keys(disk.secrets).length > 0) {
        return yield* updateSecretsEffect(
          home,
          (current) => ({ ...disk.secrets, ...current }),
          env
        );
      }
      return fromVault;
    }
    return yield* Effect.tryPromise({
      try: () => readJsonFile<SecretsFile>(join(home, CONNECTION_SECRETS_REL_PATH), emptySecrets()),
      catch: (cause) =>
        new ConnectionAccountsError(
          cause instanceof Error ? cause.message : String(cause),
          500,
          "secrets_read_failed"
        ),
    });
  });

const bumpSecretsGenerationEffect = (
  home: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, ConnectionAccountsError> => {
  const sharedPath = join(home, CONNECTION_SECRETS_GENERATION_STATE_REL);
  if (shouldUsePostgresJsonState(sharedPath, env)) {
    return bumpConnectionSecretsGenerationEffect({ orgHome: home, env }).pipe(
      Effect.asVoid,
      Effect.mapError(
        (cause) =>
          new ConnectionAccountsError(
            cause instanceof Error ? cause.message : String(cause),
            500,
            "secrets_generation_failed"
          )
      )
    );
  }
  return Effect.tryPromise({
    try: async () => {
      const path = join(home, CONNECTION_SECRETS_GENERATION_REL_PATH);
      await mkdir(dirname(path), { recursive: true });
      let current = 0;
      try {
        const raw = (await readFile(path, "utf8")).trim();
        const n = Number.parseInt(raw, 10);
        if (Number.isFinite(n)) current = n;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
      }
      await writeFile(path, `${current + 1}\n`, "utf8");
    },
    catch: (cause) =>
      new ConnectionAccountsError(
        cause instanceof Error ? cause.message : String(cause),
        500,
        "secrets_generation_failed"
      ),
  });
};

const ensureProviderRegisteredEffect = (
  home: string,
  providerId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, ConnectionAccountsError> =>
  Effect.tryPromise({
    try: async () => {
      await updateJsonObject(
        join(home, "Connections", "registry.json"),
        (current) => {
          const existing = Array.isArray(current?.providers)
            ? (current.providers as string[])
            : [];
          if (existing.includes(providerId)) {
            return { version: 1, providers: existing };
          }
          return { version: 1, providers: [...existing, providerId] };
        },
        env
      );
    },
    catch: (cause) =>
      new ConnectionAccountsError(
        cause instanceof Error ? cause.message : String(cause),
        500,
        "registry_write_failed"
      ),
  });

export type AddConnectionAccountInput = {
  readonly session: ManagedSession;
  readonly providerId: string;
  readonly secret: string;
  readonly handle?: string;
  readonly ownership?: "org" | "personal";
  readonly authMethod?: ConnectionCatalogAuthMethod;
  /** When set, rotate this account instead of creating a new one. */
  readonly accountId?: string;
  readonly env?: NodeJS.ProcessEnv;
};

export type AddConnectionAccountResult = {
  readonly account: ConnectionAccountRecord;
  /** Public UI fields only — never includes the secret. */
  readonly lastFour: string;
};

/**
 * Add or rotate an API-key / token account. Returns metadata with lastFour only.
 */
export const addOrRotateConnectionAccountEffect = (
  input: AddConnectionAccountInput
): Effect.Effect<AddConnectionAccountResult, ConnectionAccountsError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "Connection changes disabled while CLAWQL_MANAGED_DATA_SOURCE=fixture",
          400,
          "fixture_mode"
        )
      );
    }
    yield* requireBillingAdminEffect({ session: input.session, env });
    const action = input.accountId ? "connection.rotate" : "connection.add_account";
    yield* freshSignInOrFail(input.session, env, action);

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
    if (!catalog) {
      return yield* Effect.fail(
        new ConnectionAccountsError(`Unknown provider: ${providerId}`, 400, "unknown_provider")
      );
    }
    const authMethod = input.authMethod ?? catalog.defaultAuthMethod;
    if (authMethod !== "api_key" && authMethod !== "oauth_client_credentials") {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "Use the OAuth start flow for this provider",
          400,
          "oauth_required"
        )
      );
    }
    if (!catalog.authMethods.includes(authMethod)) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          `Auth method ${authMethod} is not supported for ${providerId}`,
          400,
          "unsupported_auth"
        )
      );
    }
    const secret = input.secret.trim();
    if (!secret || secret.length < 8) {
      return yield* Effect.fail(
        new ConnectionAccountsError("API key or token is required", 400, "secret_required")
      );
    }

    const home = yield* resolveHomeEffect({ orgId: input.session.orgId, env });
    const now = new Date().toISOString();
    const lastFour = connectionSecretLastFour(secret);
    const targetAccountId = input.accountId ?? newAccountId();

    if (input.accountId) {
      const accountsFile = yield* Effect.tryPromise({
        try: () =>
          readStateJsonFile<AccountsFile>(
            join(home, "Connections", "accounts.json"),
            emptyAccounts(),
            env
          ),
        catch: (cause) =>
          new ConnectionAccountsError(
            cause instanceof Error ? cause.message : String(cause),
            500,
            "accounts_read_failed"
          ),
      });
      const existing = accountsFile.accounts.find((a) => a.id === input.accountId);
      if (!existing) {
        return yield* Effect.fail(
          new ConnectionAccountsError("Unknown account", 404, "account_not_found")
        );
      }
      if (existing.providerId !== providerId) {
        return yield* Effect.fail(
          new ConnectionAccountsError("Provider mismatch for rotate", 400, "provider_mismatch")
        );
      }
    }

    let ciphertext: string;
    try {
      ciphertext = encryptConnectionSecret(secret, env, {
        orgId: input.session.orgId,
        accountId: targetAccountId,
      });
    } catch (e: unknown) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          e instanceof Error ? e.message : "Could not encrypt secret",
          500,
          "encrypt_failed"
        )
      );
    }

    yield* updateSecretsEffect(
      home,
      (current) => ({ ...current, [targetAccountId]: ciphertext }),
      env
    );
    const account = yield* updateAccountsEffect(home, env, (accounts) => {
      if (input.accountId) {
        const existing = accounts.find((a) => a.id === input.accountId);
        if (!existing) {
          throw new ConnectionAccountsError("Unknown account", 404, "account_not_found");
        }
        if (existing.providerId !== providerId) {
          throw new ConnectionAccountsError("Provider mismatch for rotate", 400, "provider_mismatch");
        }
        const rotated: ConnectionAccountRecord = {
          ...existing,
          lastFour,
          handle: input.handle?.trim() || existing.handle,
          ownership: input.ownership ?? existing.ownership,
          status: "connected",
          updatedAt: now,
          upstreamRejectedAt: undefined,
        };
        return {
          accounts: accounts.map((a) => (a.id === rotated.id ? rotated : a)),
          result: rotated,
        };
      }
      const created: ConnectionAccountRecord = {
        id: targetAccountId,
        connectionId: providerId,
        providerId,
        handle: input.handle?.trim() || `${catalog.name} account`,
        ownership: input.ownership ?? "org",
        authMethod,
        lastFour,
        vaultProperty: catalog.vaultProperty,
        status: "connected",
        createdAt: now,
        updatedAt: now,
        createdByUserId: input.session.userId,
      };
      return { accounts: [...accounts, created], result: created };
    });
    yield* bumpSecretsGenerationEffect(home, env);
    yield* ensureProviderRegisteredEffect(home, providerId, env);

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action,
        outcome: input.accountId
          ? `Rotated ${catalog.name} account (…${lastFour})`
          : `Added ${catalog.name} account (…${lastFour})`,
        tone: "ok",
      },
      env
    );

    return { account, lastFour };
  });

/**
 * Persist an OAuth token blob for an account (create or rotate).
 * Plaintext token JSON is encrypted at rest; only lastFour of the access token is stored in metadata.
 */
export const upsertOAuthConnectionAccountEffect = (input: {
  readonly session: ManagedSession;
  readonly providerId: string;
  readonly token: StoredOAuthToken;
  readonly handle?: string;
  readonly ownership?: "org" | "personal";
  readonly accountId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AddConnectionAccountResult, ConnectionAccountsError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    yield* requireBillingAdminEffect({ session: input.session, env });
    // Fresh sign-in already checked at oauth_start; still require billing admin here.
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
    if (!catalog) {
      return yield* Effect.fail(
        new ConnectionAccountsError(`Unknown provider: ${providerId}`, 400, "unknown_provider")
      );
    }
    const access = input.token.accessToken?.trim() ?? "";
    if (!access) {
      return yield* Effect.fail(
        new ConnectionAccountsError("OAuth token missing access token", 400, "token_invalid")
      );
    }
    const home = yield* resolveHomeEffect({ orgId: input.session.orgId, env });
    const now = new Date().toISOString();
    const lastFour = connectionSecretLastFour(access);
    const targetAccountId = input.accountId ?? newAccountId();

    if (input.accountId) {
      const accountsFile = yield* Effect.tryPromise({
        try: () =>
          readStateJsonFile<AccountsFile>(
            join(home, "Connections", "accounts.json"),
            emptyAccounts(),
            env
          ),
        catch: (cause) =>
          new ConnectionAccountsError(
            cause instanceof Error ? cause.message : String(cause),
            500,
            "accounts_read_failed"
          ),
      });
      const existing = accountsFile.accounts.find((a) => a.id === input.accountId);
      if (!existing) {
        return yield* Effect.fail(
          new ConnectionAccountsError("Unknown account", 404, "account_not_found")
        );
      }
    }

    const payload = JSON.stringify({
      kind: "oauth_token",
      token: input.token,
    });
    let ciphertext: string;
    try {
      ciphertext = encryptConnectionSecret(payload, env, {
        orgId: input.session.orgId,
        accountId: targetAccountId,
      });
    } catch (e: unknown) {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          e instanceof Error ? e.message : "Could not encrypt OAuth token",
          500,
          "encrypt_failed"
        )
      );
    }

    yield* updateSecretsEffect(
      home,
      (current) => ({ ...current, [targetAccountId]: ciphertext }),
      env
    );
    const account = yield* updateAccountsEffect(home, env, (accounts) => {
      if (input.accountId) {
        const existing = accounts.find((a) => a.id === input.accountId);
        if (!existing) {
          throw new ConnectionAccountsError("Unknown account", 404, "account_not_found");
        }
        const rotated: ConnectionAccountRecord = {
          ...existing,
          lastFour,
          handle: input.handle?.trim() || existing.handle,
          ownership: input.ownership ?? existing.ownership,
          authMethod: "oauth_code",
          status: "connected",
          updatedAt: now,
          upstreamRejectedAt: undefined,
        };
        return {
          accounts: accounts.map((a) => (a.id === rotated.id ? rotated : a)),
          result: rotated,
        };
      }
      const created: ConnectionAccountRecord = {
        id: targetAccountId,
        connectionId: providerId,
        providerId,
        handle: input.handle?.trim() || `${catalog.name} (OAuth)`,
        ownership: input.ownership ?? "org",
        authMethod: "oauth_code",
        lastFour,
        vaultProperty: catalog.vaultProperty,
        status: "connected",
        createdAt: now,
        updatedAt: now,
        createdByUserId: input.session.userId,
      };
      return { accounts: [...accounts, created], result: created };
    });
    yield* bumpSecretsGenerationEffect(home, env);
    yield* ensureProviderRegisteredEffect(home, providerId, env);

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: input.accountId ? "connection.rotate" : "connection.add_account",
        outcome: `Connected ${catalog.name} via OAuth (…${lastFour})`,
        tone: "ok",
      },
      env
    );

    return { account, lastFour };
  });

export const removeConnectionAccountEffect = (input: {
  readonly session: ManagedSession;
  readonly accountId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly accountId: string;
    readonly upstreamRevocationWarnings?: readonly {
      readonly accountId: string;
      readonly providerId: string;
      readonly reason: string;
      readonly actionRequired: string;
    }[];
  },
  ConnectionAccountsError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "Connection changes disabled while CLAWQL_MANAGED_DATA_SOURCE=fixture",
          400,
          "fixture_mode"
        )
      );
    }
    yield* requireBillingAdminEffect({ session: input.session, env });
    // Remove does not require fresh sign-in (credential gone); still billing admin + audit.

    const home = yield* resolveHomeEffect({ orgId: input.session.orgId, env });
    const accountsFile = yield* Effect.tryPromise({
      try: () =>
        readStateJsonFile<AccountsFile>(
          join(home, "Connections", "accounts.json"),
          emptyAccounts(),
          env
        ),
      catch: (cause) =>
        new ConnectionAccountsError(
          cause instanceof Error ? cause.message : String(cause),
          500,
          "accounts_read_failed"
        ),
    });
    const existing = accountsFile.accounts.find((a) => a.id === input.accountId);
    if (!existing) {
      return yield* Effect.fail(
        new ConnectionAccountsError("Unknown account", 404, "account_not_found")
      );
    }

    // T35 Decision 11: best-effort upstream OAuth revocation BEFORE deleting local/Vault copies.
    // Failure to revoke upstream NEVER blocks deleting our local and Vault secrets.
    let plaintextSecret: string | null = null;
    const secretsSnapshot = yield* readSecretsFileEffect(home, env).pipe(
      Effect.catch(() => Effect.succeed(emptySecrets()))
    );
    const cipher = secretsSnapshot.secrets[input.accountId];
    if (cipher) {
      try {
        plaintextSecret = decryptConnectionSecret(cipher, env, {
          orgId: input.session.orgId,
          accountId: input.accountId,
        });
      } catch {
        plaintextSecret = null;
      }
    }
    const { revokeUpstreamOAuthTokensBestEffortEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/connection-oauth")
    );
    const revocation = yield* revokeUpstreamOAuthTokensBestEffortEffect({
      orgId: input.session.orgId,
      providerId: existing.providerId,
      accountId: existing.id,
      authMethod: existing.authMethod,
      handle: existing.handle,
      plaintextSecret,
      env,
      fetchImpl: input.fetchImpl,
    });

    yield* updateSecretsEffect(
      home,
      (current) => {
        const next = { ...current };
        delete next[input.accountId];
        return next;
      },
      env
    );
    const removed = yield* updateAccountsEffect(home, env, (accounts) => {
      const target = accounts.find((a) => a.id === input.accountId);
      if (!target) {
        throw new ConnectionAccountsError("Unknown account", 404, "account_not_found");
      }
      return {
        accounts: accounts.filter((a) => a.id !== input.accountId),
        result: target,
      };
    });
    // Generation bump ensures gateway in-memory cache drops this secret immediately (VLT-11).
    yield* bumpSecretsGenerationEffect(home, env);

    const revokeSuffix =
      revocation.warnings.length > 0
        ? ` (upstream revoke warning: ${revocation.warnings.map((w) => w.reason).join("; ")})`
        : revocation.revoked
          ? " (revoked upstream)"
          : "";

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "connection.remove_account",
        outcome: `Removed ${removed.providerId} account (…${removed.lastFour})${revokeSuffix}`,
        tone: "warn",
      },
      env
    );

    return {
      ok: true as const,
      accountId: input.accountId,
      ...(revocation.warnings.length > 0
        ? { upstreamRevocationWarnings: revocation.warnings }
        : {}),
    };
  });

/**
 * Read decrypted connection secrets for an org solely so org deletion can
 * perform best-effort upstream OAuth revocation before wiping local/Vault stores.
 */
export const readOrgConnectionSecretsForRevocationEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  readonly {
    readonly accountId: string;
    readonly providerId: string;
    readonly authMethod: ConnectionCatalogAuthMethod;
    readonly plaintextSecret: string | null;
  }[],
  never
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") return [];
    const home = yield* resolveHomeEffect({ orgId: input.orgId, env }).pipe(
      Effect.catch(() => Effect.succeed(""))
    );
    if (!home) return [];
    const accountsFile = yield* Effect.tryPromise({
      try: () =>
        readStateJsonFile<AccountsFile>(
          join(home, "Connections", "accounts.json"),
          emptyAccounts(),
          env
        ),
      catch: () => emptyAccounts(),
    }).pipe(Effect.catch(() => Effect.succeed(emptyAccounts())));
    if (accountsFile.accounts.length === 0) return [];
    const secretsFile = yield* readSecretsFileEffect(home, env).pipe(
      Effect.catch(() => Effect.succeed(emptySecrets()))
    );
    return accountsFile.accounts.map((account) => {
      const cipher = secretsFile.secrets[account.id];
      let plaintextSecret: string | null = null;
      if (cipher) {
        try {
          plaintextSecret = decryptConnectionSecret(cipher, env, {
            orgId: input.orgId,
            accountId: account.id,
          });
        } catch {
          plaintextSecret = null;
        }
      }
      return {
        accountId: account.id,
        providerId: account.providerId,
        authMethod: account.authMethod,
        plaintextSecret,
      };
    });
  });

/**
 * Enable a provider in the org registry without an account yet (Add connection).
 * Account credentials are added separately via Add account / OAuth.
 */
export const enableConnectionProviderEffect = (input: {
  readonly session: ManagedSession;
  readonly providerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly providerId: string }, ConnectionAccountsError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (readManagedDataSource(env) === "fixture") {
      return yield* Effect.fail(
        new ConnectionAccountsError(
          "Connection changes disabled while CLAWQL_MANAGED_DATA_SOURCE=fixture",
          400,
          "fixture_mode"
        )
      );
    }
    yield* requireBillingAdminEffect({ session: input.session, env });
    yield* freshSignInOrFail(input.session, env, "connection.add");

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
    if (!catalog) {
      return yield* Effect.fail(
        new ConnectionAccountsError(`Unknown provider: ${providerId}`, 400, "unknown_provider")
      );
    }
    const home = yield* resolveHomeEffect({ orgId: input.session.orgId, env });
    yield* ensureProviderRegisteredEffect(home, providerId, env);

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "connection.add",
        outcome: `Enabled ${catalog.name} connection`,
        tone: "ok",
      },
      env
    );

    return { providerId };
  });

/**
 * Decrypt org-owned API-key accounts into a vault-property map (for gateway tests /
 * diagnostics). Prefer the gateway per-request resolver — do not inject into process.env.
 */
export const materializeOrgConnectionVaultDataEffect = (input: {
  readonly orgHome: string;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly vault: Record<string, string>; readonly decryptFailures: readonly string[] },
  never
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const accountsFile = yield* Effect.tryPromise({
      try: () =>
        readStateJsonFile<AccountsFile>(
          join(input.orgHome, "Connections", "accounts.json"),
          emptyAccounts(),
          env
        ),
      catch: () => emptyAccounts(),
    }).pipe(Effect.catch(() => Effect.succeed(emptyAccounts())));

    const secretsFile = yield* readSecretsFileEffect(input.orgHome, env).pipe(
      Effect.catch(() => Effect.succeed(emptySecrets()))
    );

    const vault: Record<string, string> = {};
    const decryptFailures: string[] = [];
    for (const account of accountsFile.accounts) {
      if (account.ownership !== "org") continue;
      if (account.status !== "connected") continue;
      const cipher = secretsFile.secrets[account.id];
      if (!cipher) continue;
      let plaintext: string;
      try {
        plaintext = decryptConnectionSecret(cipher, env, {
          orgId: input.orgId,
          accountId: account.id,
        });
      } catch (e: unknown) {
        decryptFailures.push(account.id);
        const reason =
          e && typeof e === "object" && "reason" in e
            ? String((e as { reason: unknown }).reason)
            : "decrypt_failed";
        console.error(
          `[clawql-console] connection secret decrypt failed account=${account.id} org=${input.orgId} reason=${reason}`
        );
        continue;
      }
      if (account.authMethod === "oauth_code") {
        try {
          const parsed = JSON.parse(plaintext) as {
            kind?: string;
            token?: StoredOAuthToken;
          };
          const access = parsed.token?.accessToken?.trim();
          if (access && account.vaultProperty) {
            vault[account.vaultProperty] = access;
          }
        } catch {
          decryptFailures.push(account.id);
          console.error(
            `[clawql-console] connection OAuth blob parse failed account=${account.id} org=${input.orgId}`
          );
        }
        continue;
      }
      if (account.vaultProperty) {
        vault[account.vaultProperty] = plaintext;
      }
    }
    return { vault, decryptFailures };
  });

/** Enabled provider ids for merging into CLAWQL_BUNDLED_PROVIDERS at gateway load. */
export const readEnabledProvidersForHomeEffect = (
  orgHome: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<readonly string[], never> =>
  Effect.tryPromise({
    try: () =>
      readStateJsonFile<RegistryFile>(
        join(orgHome, "Connections", "registry.json"),
        emptyRegistry(),
        env
      ),
    catch: () => emptyRegistry(),
  }).pipe(
    Effect.map((f) => f.providers),
    Effect.catch(() => Effect.succeed([] as string[]))
  );
