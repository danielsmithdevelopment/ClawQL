/**
 * Per-request org-keyed connection secrets for Managed Cloud multi-tenant homes.
 *
 * Reads `$CLAWQL_HOME/orgs/<orgId>/Connections/accounts.json` +
 * `vault/connection-secrets.json`, decrypts with AES-GCM AAD `orgId|accountId`,
 * and maps vault properties → provider env keys for `execute` auth headers.
 *
 * Never injects into `process.env`. Cache is keyed by orgId + file fingerprints
 * so rotate/remove (generation bump) stops credentials immediately.
 */
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
  GOOGLE_OAUTH_CONFIG,
  isGoogleDiscoverySpecLabelEffect,
  MICROSOFT_OAUTH_CONFIG,
  setConnectionCredentialHooks,
  setConnectionSecretsEnvLookup,
  SLACK_CONFIG,
  type StoredOAuthToken,
} from "clawql-auth";
import { execFileSync } from "node:child_process";
import {
  hashicorpVaultConfigured,
  readHashicorpConnectionSecrets,
  updateHashicorpConnectionSecrets,
} from "./hashicorp-connection-secrets.js";
import {
  CONNECTION_SECRETS_GENERATION_STATE_REL,
  bumpConnectionSecretsGenerationState,
  getMcpRequestContext,
  readConnectionSecretsGeneration,
  readJsonObjectFile,
  resolveContainedOrgHomeEffect,
  shouldUsePostgresJsonState,
  updateJsonObject,
} from "clawql-core";
import { Effect } from "effect";
import { getClawqlHome } from "../onboarding/paths.js";
import { vaultProviderDataToEnv } from "./catalog.js";

export { CONNECTION_SECRETS_GENERATION_STATE_REL };
export const CONNECTION_SECRETS_GENERATION_REL = "vault/connection-secrets.generation";

const DEFAULT_TTL_MS = 15_000;

type AccountRow = {
  readonly id: string;
  readonly ownership?: string;
  readonly status?: string;
  readonly authMethod?: string;
  readonly vaultProperty?: string;
  readonly providerId?: string;
  readonly updatedAt?: string;
  /** Set when the provider last answered 401 to this credential. */
  readonly upstreamRejectedAt?: string;
};

type AccountsFile = {
  readonly version?: number;
  readonly accounts?: readonly AccountRow[];
};

type SecretsFile = {
  readonly version?: number;
  readonly secrets?: Record<string, string>;
};

type RegistryFile = {
  readonly version?: number;
  readonly providers?: readonly string[];
};

export type OrgConnectionMaterializeResult = {
  readonly vault: Record<string, string>;
  readonly env: Record<string, string>;
  /** Account ids whose ciphertext could not be decrypted (no secret values). */
  readonly decryptFailures: readonly string[];
};

type CacheEntry = {
  readonly fingerprint: string;
  readonly generation: string;
  readonly accounts?: AccountsFile | null;
  readonly env: Record<string, string>;
  readonly vault: Record<string, string>;
  readonly decryptFailures: readonly string[];
  readonly expiresAtMs: number;
};

type VaultOrgBundle = {
  readonly secrets: SecretsFile;
  readonly accounts?: AccountsFile | null;
  readonly generation: string;
};

const cache = new Map<string, CacheEntry>();
const vaultSecrets = new Map<string, VaultOrgBundle>();
const prefetchInflight = new Map<string, Promise<void>>();

function truthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isMultiTenant(env: NodeJS.ProcessEnv): boolean {
  if (truthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return true;
  return Boolean(
    env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim()
  );
}

function readJsonSilent<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function fileFingerprint(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function readGeneration(orgHome: string): string {
  const path = join(orgHome, CONNECTION_SECRETS_GENERATION_REL);
  try {
    if (!existsSync(path)) return "0";
    return readFileSync(path, "utf8").trim() || "0";
  } catch {
    return "0";
  }
}

function stateEnvForRoot(env: NodeJS.ProcessEnv, rootHome?: string): NodeJS.ProcessEnv {
  if (!rootHome || env.CLAWQL_HOME?.trim() === rootHome) return env;
  return { ...env, CLAWQL_HOME: rootHome };
}

function usesSharedPostgresGeneration(orgHome: string, env: NodeJS.ProcessEnv): boolean {
  return shouldUsePostgresJsonState(join(orgHome, CONNECTION_SECRETS_GENERATION_STATE_REL), env);
}

/**
 * Read the current connection-secrets generation counter. Uses shared Postgres
 * `Connections/secrets-generation.json` when `CLAWQL_STATE_DATABASE_URL` is set,
 * or the local generation file in file mode.
 */
export async function readConnectionSecretsGenerationAsync(
  orgHome: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  if (usesSharedPostgresGeneration(orgHome, env)) {
    const gen = await readConnectionSecretsGeneration({ orgHome, env });
    return String(gen);
  }
  return readGeneration(orgHome);
}

/** Bump generation so gateway caches drop credentials on rotate/remove (file mode). */
export function bumpConnectionSecretsGeneration(orgHome: string): void {
  const path = join(orgHome, CONNECTION_SECRETS_GENERATION_REL);
  const current = Number.parseInt(readGeneration(orgHome), 10);
  const next = Number.isFinite(current) ? current + 1 : 1;
  writeFileSync(path, `${next}\n`, "utf8");
}

/**
 * Bump generation so gateway caches across all replicas drop credentials
 * immediately on set/rotate/delete. Writes ONLY `{ version, generation, updatedAt }`
 * to Postgres `clawql_state` when `CLAWQL_STATE_DATABASE_URL` is set.
 */
export async function bumpConnectionSecretsGenerationAsync(
  orgHome: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  if (usesSharedPostgresGeneration(orgHome, env)) {
    const updated = await bumpConnectionSecretsGenerationState({ orgHome, env });
    return String(updated.generation);
  }
  bumpConnectionSecretsGeneration(orgHome);
  return readGeneration(orgHome);
}

export function invalidateOrgConnectionSecretsCache(orgId?: string): void {
  if (!orgId) {
    cache.clear();
    vaultSecrets.clear();
    return;
  }
  cache.delete(orgId);
  cache.delete(`flat:${orgId}`);
  vaultSecrets.delete(orgId);
}

export function resolveOrgConnectionHome(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  rootHome: string = getClawqlHome()
): string | null {
  if (isMultiTenant(env)) {
    const id = orgId?.trim();
    if (!id) return null;
    try {
      return Effect.runSync(resolveContainedOrgHomeEffect({ home: rootHome, orgId: id }));
    } catch {
      return null;
    }
  }
  return rootHome;
}

function buildFingerprint(
  orgHome: string,
  env: NodeJS.ProcessEnv,
  sharedGeneration?: string
): string {
  const accountsPath = join(orgHome, "Connections", "accounts.json");
  const secretsPath = join(orgHome, "vault", "connection-secrets.json");
  return [
    fileFingerprint(accountsPath),
    fileFingerprint(secretsPath),
    sharedGeneration ?? readGeneration(orgHome),
    hashicorpVaultConfigured(env) ? "vault" : "disk",
  ].join("|");
}

/**
 * Accounts from disk, for callers that cannot wait for a query. With Postgres
 * state the file is an old copy, so this answers "none loaded" and the caller
 * relies on `prefetchOrgConnectionSecrets`.
 */
function readAccountsFileSync(orgHome: string, stateEnv: NodeJS.ProcessEnv): AccountsFile | null {
  const accountsPath = join(orgHome, "Connections", "accounts.json");
  if (shouldUsePostgresJsonState(accountsPath, stateEnv)) return null;
  return readJsonSilent<AccountsFile>(accountsPath);
}

async function readAccountsFileAsync(
  orgHome: string,
  stateEnv: NodeJS.ProcessEnv
): Promise<AccountsFile | null> {
  const accountsPath = join(orgHome, "Connections", "accounts.json");
  if (shouldUsePostgresJsonState(accountsPath, stateEnv)) {
    return (await readJsonObjectFile(accountsPath, stateEnv)) as AccountsFile | null;
  }
  return readJsonSilent<AccountsFile>(accountsPath);
}

type OAuthRefreshClient = {
  readonly tokenUrl: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
};

/**
 * Token endpoint and client for one provider. A refresh token must only ever go
 * to the provider that issued it, so an unknown provider has no endpoint.
 */
function oauthRefreshClient(
  providerId: string | undefined,
  env: NodeJS.ProcessEnv
): OAuthRefreshClient | undefined {
  const byProvider: Record<string, readonly [prefix: string, defaultTokenUrl: string]> = {
    google: ["CLAWQL_OAUTH_GOOGLE", GOOGLE_OAUTH_CONFIG.tokenEndpoint],
    microsoft: ["CLAWQL_OAUTH_MICROSOFT", MICROSOFT_OAUTH_CONFIG.tokenEndpoint],
    slack: ["CLAWQL_OAUTH_SLACK", SLACK_CONFIG.oauth.tokenEndpoint],
    slack_user: ["CLAWQL_OAUTH_SLACK", SLACK_CONFIG.oauth.tokenEndpoint],
  };
  const entry = byProvider[(providerId ?? "").trim().toLowerCase()];
  if (!entry) return undefined;
  const [prefix, defaultTokenUrl] = entry;
  const configuredUrl = env[`${prefix}_TOKEN_URL`]?.trim();
  const clientId = env[`${prefix}_CLIENT_ID`]?.trim() || undefined;
  if (!configuredUrl && !clientId) {
    console.error(
      `[clawql-mcp] ${providerId} access token expired and ${prefix}_CLIENT_ID is not set on the gateway; it cannot be refreshed`
    );
    return undefined;
  }
  return {
    tokenUrl: configuredUrl || defaultTokenUrl,
    clientId,
    clientSecret: env[`${prefix}_CLIENT_SECRET`]?.trim() || undefined,
  };
}

function refreshRequestBody(refreshToken: string, client: OAuthRefreshClient): string {
  return new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    ...(client.clientId ? { client_id: client.clientId } : {}),
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
  }).toString();
}

type RefreshedToken = {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
};

function parseRefreshResponse(raw: unknown): RefreshedToken | null {
  const parsed = raw as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!parsed.access_token) return null;
  const expiresIn = typeof parsed.expires_in === "number" ? parsed.expires_in : 3600;
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token,
    expiresAtMs: Date.now() + expiresIn * 1000,
  };
}

function refreshOAuthAccessToken(
  refreshToken: string,
  client: OAuthRefreshClient
): RefreshedToken | null {
  try {
    const out = execFileSync(
      "curl",
      [
        "-sS",
        "-X",
        "POST",
        "-H",
        "content-type: application/x-www-form-urlencoded",
        // Read the body from stdin so the tokens never appear in the process list.
        "--data-binary",
        "@-",
        client.tokenUrl,
      ],
      { encoding: "utf8", timeout: 8000, input: refreshRequestBody(refreshToken, client) }
    );
    return parseRefreshResponse(JSON.parse(out));
  } catch {
    return null;
  }
}

async function refreshOAuthAccessTokenAsync(
  refreshToken: string,
  client: OAuthRefreshClient
): Promise<RefreshedToken | null> {
  try {
    const res = await fetch(client.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: refreshRequestBody(refreshToken, client),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error(`[clawql-mcp] OAuth refresh refused by the provider HTTP ${res.status}`);
      return null;
    }
    return parseRefreshResponse(await res.json());
  } catch (cause) {
    console.error(
      `[clawql-mcp] OAuth refresh failed: ${cause instanceof Error ? cause.message : String(cause)}`
    );
    return null;
  }
}

/**
 * Decrypt org connection accounts into vault-property map + env keys.
 * Logs decrypt failures without secret material; callers may surface needs-attention.
 */
export function materializeOrgConnectionSecrets(
  orgHome: string,
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
  accountsOverride?: AccountsFile | null
): OrgConnectionMaterializeResult {
  const accountsFile =
    accountsOverride !== undefined
      ? accountsOverride
      : (vaultSecrets.get(orgId)?.accounts ?? readAccountsFileSync(orgHome, env));
  let secretsFile: SecretsFile | null;
  if (hashicorpVaultConfigured(env)) {
    secretsFile = vaultSecrets.get(orgId)?.secrets ?? null;
    if (!secretsFile) {
      console.error(
        `[clawql-mcp] Vault connection secrets are not cached yet (org=${orgId}); lookup reads cache only`
      );
      return { vault: {}, env: {}, decryptFailures: ["vault"] };
    }
  } else {
    secretsFile = readJsonSilent<SecretsFile>(join(orgHome, "vault", "connection-secrets.json"));
  }
  if (!accountsFile?.accounts?.length || !secretsFile?.secrets) {
    return { vault: {}, env: {}, decryptFailures: [] };
  }
  let secretMap: Record<string, string> = secretsFile.secrets;

  const vault: Record<string, string> = {};
  const decryptFailures: string[] = [];

  for (const account of accountsFile.accounts) {
    if (account.ownership && account.ownership !== "org") continue;
    if (account.status && account.status !== "connected") continue;
    const cipher = secretMap[account.id];
    if (!cipher) continue;
    let plaintext: string;
    try {
      plaintext = decryptConnectionSecret(cipher, env, {
        orgId,
        accountId: account.id,
      });
    } catch (e: unknown) {
      decryptFailures.push(account.id);
      const reason =
        e && typeof e === "object" && "reason" in e
          ? String((e as { reason: unknown }).reason)
          : e instanceof Error
            ? e.message
            : "decrypt_failed";
      console.error(
        `[clawql-mcp] connection secret decrypt failed for account ${account.id} (org=${orgId}): ${reason}`
      );
      continue;
    }
    const vaultProperty =
      account.vaultProperty || (account.providerId === "google" ? "googleAccessToken" : undefined);
    if (account.authMethod === "oauth_code") {
      try {
        const parsed = JSON.parse(plaintext) as {
          kind?: string;
          token?: StoredOAuthToken;
        };
        let access = parsed.token?.accessToken?.trim();
        const expiresAt = parsed.token?.expiresAtMs ?? 0;
        const refresh = parsed.token?.refreshToken?.trim();
        if (
          !hashicorpVaultConfigured(env) &&
          refresh &&
          expiresAt > 0 &&
          expiresAt <= Date.now() + 5_000
        ) {
          const client = oauthRefreshClient(account.providerId, env);
          const refreshed = client ? refreshOAuthAccessToken(refresh, client) : null;
          if (refreshed) {
            access = refreshed.accessToken;
            const nextToken = {
              ...parsed.token,
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken || refresh,
              expiresAtMs: refreshed.expiresAtMs,
            };
            const nextCipher = encryptConnectionSecret(
              JSON.stringify({ ...parsed, token: nextToken }),
              env,
              { orgId, accountId: account.id }
            );
            const nextSecrets: SecretsFile = {
              version: 1,
              secrets: { ...secretMap, [account.id]: nextCipher },
            };
            bumpConnectionSecretsGeneration(orgHome);
            secretMap = nextSecrets.secrets ?? secretMap;
          }
        }
        if (access && vaultProperty) {
          vault[vaultProperty] = access;
        }
      } catch {
        decryptFailures.push(account.id);
        console.error(
          `[clawql-mcp] connection OAuth blob parse failed for account ${account.id} (org=${orgId})`
        );
      }
      continue;
    }
    if (vaultProperty) {
      vault[vaultProperty] = plaintext;
    }
  }

  return {
    vault,
    env: vaultProviderDataToEnv(vault),
    decryptFailures,
  };
}

async function refreshVaultOAuthSecrets(
  orgHome: string,
  orgId: string,
  secretsFile: SecretsFile,
  env: NodeJS.ProcessEnv,
  accountsOverride?: AccountsFile | null
): Promise<{ readonly secrets: SecretsFile; readonly bumpedGeneration?: string }> {
  const accountsFile =
    accountsOverride !== undefined ? accountsOverride : readAccountsFileSync(orgHome, env);
  if (!accountsFile?.accounts?.length || !secretsFile.secrets) return { secrets: secretsFile };
  const secretMap = { ...secretsFile.secrets };
  const refreshedEntries: Record<string, string> = {};
  let changed = false;
  for (const account of accountsFile.accounts) {
    if (account.authMethod !== "oauth_code") continue;
    const cipher = secretMap[account.id];
    if (!cipher) continue;
    try {
      const plaintext = decryptConnectionSecret(cipher, env, { orgId, accountId: account.id });
      const parsed = JSON.parse(plaintext) as { token?: StoredOAuthToken };
      const expiresAt = parsed.token?.expiresAtMs ?? 0;
      const refresh = parsed.token?.refreshToken?.trim();
      if (!refresh || expiresAt <= 0 || expiresAt > Date.now() + 5_000) continue;
      const client = oauthRefreshClient(account.providerId, env);
      const refreshed = client ? await refreshOAuthAccessTokenAsync(refresh, client) : null;
      if (!refreshed) continue;
      const nextToken = {
        ...parsed.token,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || refresh,
        expiresAtMs: refreshed.expiresAtMs,
      };
      const nextCipher = encryptConnectionSecret(
        JSON.stringify({ ...parsed, token: nextToken }),
        env,
        { orgId, accountId: account.id }
      );
      secretMap[account.id] = nextCipher;
      refreshedEntries[account.id] = nextCipher;
      changed = true;
    } catch {
      /* leave the stored blob; materialize records decrypt failure */
    }
  }
  if (!changed) return { secrets: { version: 1, secrets: secretMap } };
  const updated = await updateHashicorpConnectionSecrets(
    orgId,
    (current) => {
      let applied = 0;
      const next = { ...current };
      for (const [accountId, nextCipher] of Object.entries(refreshedEntries)) {
        if (!Object.prototype.hasOwnProperty.call(current, accountId)) continue;
        next[accountId] = nextCipher;
        applied += 1;
      }
      return applied > 0 ? next : null;
    },
    env
  );
  if (!updated.written) {
    return { secrets: updated.file };
  }
  const bumpedGeneration = await bumpConnectionSecretsGenerationAsync(orgHome, env);
  return { secrets: updated.file, bumpedGeneration };
}

function generationNum(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "0", 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Resolve this org's connection secrets (and check the shared Postgres
 * generation counter when `CLAWQL_STATE_DATABASE_URL` is set) before a tool
 * runs. The sync execute-path lookup then reads the cache and does not call
 * Vault or Postgres.
 */
export async function prefetchOrgConnectionSecrets(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly rootHome?: string; readonly nowMs?: number; readonly ttlMs?: number }
): Promise<void> {
  const multi = isMultiTenant(env);
  const effectiveOrgId =
    orgId?.trim() ||
    env.CLAWQL_MANAGED_ORG_ID?.trim() ||
    env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim() ||
    null;
  if (multi && !effectiveOrgId) return;
  const rootHome = opts?.rootHome ?? getClawqlHome();
  const stateEnv = stateEnvForRoot(env, opts?.rootHome);
  const orgHome = resolveOrgConnectionHome(effectiveOrgId, stateEnv, rootHome);
  if (!orgHome) return;
  const aadOrgId = effectiveOrgId ?? "local";
  const key = cacheKeyFor(aadOrgId, multi);
  const now = opts?.nowMs ?? Date.now();
  const ttl = opts?.ttlMs ?? DEFAULT_TTL_MS;
  const useSharedGen = usesSharedPostgresGeneration(orgHome, stateEnv);
  const useVault = hashicorpVaultConfigured(stateEnv);

  if (useSharedGen) {
    let sharedGen: string;
    try {
      sharedGen = await readConnectionSecretsGenerationAsync(orgHome, stateEnv);
    } catch (cause) {
      // Fail closed: drop any cached secrets if we cannot verify generation.
      cache.delete(key);
      vaultSecrets.delete(aadOrgId);
      throw cause;
    }

    const hit = cache.get(key);
    if (hit && hit.generation !== sharedGen) {
      cache.delete(key);
      vaultSecrets.delete(aadOrgId);
    }
    const bundle = vaultSecrets.get(aadOrgId);
    if (bundle && bundle.generation !== sharedGen) {
      vaultSecrets.delete(aadOrgId);
    }

    const freshHit = cache.get(key);
    const expectedFp = buildFingerprint(orgHome, stateEnv, sharedGen);
    if (
      freshHit &&
      freshHit.generation === sharedGen &&
      freshHit.fingerprint === expectedFp &&
      freshHit.expiresAtMs > now &&
      (!useVault || (vaultSecrets.has(aadOrgId) && !freshHit.decryptFailures.includes("vault")))
    ) {
      return;
    }

    const inflightKey = `${aadOrgId}:${sharedGen}`;
    const existing = prefetchInflight.get(inflightKey);
    if (existing) {
      await existing;
      return;
    }

    const task = (async () => {
      const accounts = await readAccountsFileAsync(orgHome, stateEnv);
      let currentGen = sharedGen;
      if (useVault) {
        try {
          let secrets = await readHashicorpConnectionSecrets(aadOrgId, stateEnv);
          if (!secrets.secrets || Object.keys(secrets.secrets).length === 0) {
            const disk = readJsonSilent<SecretsFile>(
              join(orgHome, "vault", "connection-secrets.json")
            );
            if (disk?.secrets && Object.keys(disk.secrets).length > 0) {
              const migrated = await updateHashicorpConnectionSecrets(
                aadOrgId,
                (current) => ({ ...disk.secrets, ...current }),
                stateEnv
              );
              try {
                unlinkSync(join(orgHome, "vault", "connection-secrets.json"));
              } catch {
                /* disk copy may already be gone */
              }
              secrets = migrated.file;
            }
          }
          const refreshed = await refreshVaultOAuthSecrets(
            orgHome,
            aadOrgId,
            secrets,
            stateEnv,
            accounts
          );
          secrets = refreshed.secrets;
          if (refreshed.bumpedGeneration) {
            currentGen = refreshed.bumpedGeneration;
          }
          if (generationNum(currentGen) < generationNum(cache.get(key)?.generation)) {
            return;
          }
          vaultSecrets.set(aadOrgId, { secrets, accounts, generation: currentGen });
        } catch (e: unknown) {
          const reason = e instanceof Error ? e.message : "vault_unavailable";
          console.error(`[clawql-mcp] Vault prefetch failed (org=${aadOrgId}): ${reason}`);
          // No bundle: materialize reports the org's credentials as unreadable
          // instead of absent, so calls are refused rather than sent without one.
          vaultSecrets.delete(aadOrgId);
        }
      }

      if (generationNum(currentGen) < generationNum(cache.get(key)?.generation)) {
        return;
      }
      const materialized = materializeOrgConnectionSecrets(orgHome, aadOrgId, stateEnv, accounts);
      cache.set(key, {
        fingerprint: buildFingerprint(orgHome, stateEnv, currentGen),
        generation: currentGen,
        accounts,
        env: materialized.env,
        vault: materialized.vault,
        decryptFailures: materialized.decryptFailures,
        expiresAtMs: now + ttl,
      });
    })();

    prefetchInflight.set(inflightKey, task);
    try {
      await task;
    } finally {
      prefetchInflight.delete(inflightKey);
    }
    return;
  }

  if (!useVault) {
    resolveOrgConnectionProviderEnv(effectiveOrgId, stateEnv, opts);
    return;
  }
  const existing = prefetchInflight.get(aadOrgId);
  if (existing) {
    await existing;
    return;
  }
  const task = (async () => {
    try {
      let secrets = await readHashicorpConnectionSecrets(aadOrgId, stateEnv);
      if (!secrets.secrets || Object.keys(secrets.secrets).length === 0) {
        const disk = readJsonSilent<SecretsFile>(join(orgHome, "vault", "connection-secrets.json"));
        if (disk?.secrets && Object.keys(disk.secrets).length > 0) {
          const migrated = await updateHashicorpConnectionSecrets(
            aadOrgId,
            (current) => ({ ...disk.secrets, ...current }),
            stateEnv
          );
          try {
            unlinkSync(join(orgHome, "vault", "connection-secrets.json"));
          } catch {
            /* disk copy may already be gone */
          }
          secrets = migrated.file;
        }
      }
      const refreshed = await refreshVaultOAuthSecrets(orgHome, aadOrgId, secrets, stateEnv);
      secrets = refreshed.secrets;
      vaultSecrets.set(aadOrgId, {
        secrets,
        generation: refreshed.bumpedGeneration ?? readGeneration(orgHome),
      });
      cache.delete(key);
      resolveOrgConnectionProviderEnv(effectiveOrgId, stateEnv, opts);
    } catch (e: unknown) {
      const reason = e instanceof Error ? e.message : "vault_unavailable";
      console.error(`[clawql-mcp] Vault prefetch failed (org=${aadOrgId}): ${reason}`);
      vaultSecrets.delete(aadOrgId);
      cache.delete(key);
      resolveOrgConnectionProviderEnv(effectiveOrgId, stateEnv, opts);
    }
  })();
  prefetchInflight.set(aadOrgId, task);
  try {
    await task;
  } finally {
    prefetchInflight.delete(aadOrgId);
  }
}

function cacheKeyFor(orgId: string | null, multi: boolean): string {
  if (multi && orgId) return orgId;
  return `flat:${orgId ?? "default"}`;
}

export function resolveOrgConnectionProviderEnv(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly nowMs?: number; readonly ttlMs?: number; readonly rootHome?: string }
): Record<string, string> {
  const multi = isMultiTenant(env);
  const effectiveOrgId =
    orgId?.trim() ||
    env.CLAWQL_MANAGED_ORG_ID?.trim() ||
    env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim() ||
    null;

  if (multi && !effectiveOrgId) return {};

  const rootHome = opts?.rootHome ?? getClawqlHome();
  const stateEnv = stateEnvForRoot(env, opts?.rootHome);
  const orgHome = resolveOrgConnectionHome(effectiveOrgId, stateEnv, rootHome);
  if (!orgHome) return {};

  // Single-tenant flat layout still needs an AAD org id; use managed id or "local".
  const aadOrgId = effectiveOrgId ?? "local";
  const key = cacheKeyFor(aadOrgId, multi);
  const useSharedGen = usesSharedPostgresGeneration(orgHome, stateEnv);
  const hit = cache.get(key);
  const generation = useSharedGen
    ? (hit?.generation ?? vaultSecrets.get(aadOrgId)?.generation ?? "0")
    : readGeneration(orgHome);
  const fingerprint = buildFingerprint(orgHome, stateEnv, generation);
  const now = opts?.nowMs ?? Date.now();
  const ttl = opts?.ttlMs ?? DEFAULT_TTL_MS;
  if (hit && hit.fingerprint === fingerprint && hit.expiresAtMs > now) {
    return hit.env;
  }

  const accounts = hit?.accounts ?? vaultSecrets.get(aadOrgId)?.accounts;
  const materialized = materializeOrgConnectionSecrets(orgHome, aadOrgId, stateEnv, accounts);
  cache.set(key, {
    fingerprint,
    generation,
    accounts,
    env: materialized.env,
    vault: materialized.vault,
    decryptFailures: materialized.decryptFailures,
    expiresAtMs: now + ttl,
  });
  return materialized.env;
}

/**
 * Async variant that checks the shared Postgres generation counter before
 * serving from cache, immediately invalidating stale credentials when another
 * replica sets, rotates, or deletes a connection secret.
 */
export async function resolveOrgConnectionProviderEnvAsync(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly nowMs?: number; readonly ttlMs?: number; readonly rootHome?: string }
): Promise<Record<string, string>> {
  await prefetchOrgConnectionSecrets(orgId, env, opts);
  return resolveOrgConnectionProviderEnv(orgId, env, opts);
}

/** Registry providers for the caller's org (does not touch process.env). */
export function resolveOrgConnectionBundledProviders(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  rootHome: string = getClawqlHome()
): readonly string[] {
  const orgHome = resolveOrgConnectionHome(
    orgId?.trim() ||
      env.CLAWQL_MANAGED_ORG_ID?.trim() ||
      env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim() ||
      null,
    env,
    rootHome
  );
  if (!orgHome) return [];
  const registry = readJsonSilent<RegistryFile>(join(orgHome, "Connections", "registry.json"));
  return registry?.providers?.filter((p) => p.trim()) ?? [];
}

/** Org whose saved connections apply to the current call, or null outside one. */
function currentConnectionOrgId(): string | null {
  // Managed API keys set ATR `tenantId` to the **org** id (`toAtrClaims` → `record.orgId`).
  // Using the member's user id here would miss `orgs/<orgId>/vault/` and every connection
  // would quietly fail (VLT-04). Prefer request context over deploy binding.
  return (
    getMcpRequestContext()?.tenantId?.trim() ||
    process.env.CLAWQL_MANAGED_ORG_ID?.trim() ||
    process.env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim() ||
    null
  );
}

function lookupConnectionEnvKey(envKey: string): string | undefined {
  const orgId = currentConnectionOrgId();
  // Shared multi-tenant gateway: require the authenticated request tenant (or
  // a single-org deploy binding). Never invent a default tenant.
  if (isMultiTenant(process.env) && !orgId) return undefined;
  const map = resolveOrgConnectionProviderEnv(orgId);
  return map[envKey];
}

const ATLASSIAN_PROVIDERS = ["atlassian", "jira", "bitbucket"];

function connectionProvidersForLabel(label: string): readonly string[] {
  if (Effect.runSync(isGoogleDiscoverySpecLabelEffect(label))) return ["google"];
  if (ATLASSIAN_PROVIDERS.includes(label)) return ATLASSIAN_PROVIDERS;
  if (label === "slack") return ["slack", "slack_user"];
  return [label];
}

type SavedConnection = {
  readonly orgHome: string;
  readonly cacheKey: string;
  /** The account whose credential is sent for this provider (the last one wins). */
  readonly account: AccountRow;
  readonly usable: boolean;
};

function savedConnectionForLabel(label: string): SavedConnection | null {
  const env = process.env;
  const orgId = currentConnectionOrgId();
  if (!isMultiTenant(env) || !orgId) return null;
  const orgHome = resolveOrgConnectionHome(orgId, env);
  if (!orgHome) return null;
  resolveOrgConnectionProviderEnv(orgId, env);
  const cacheKey = cacheKeyFor(orgId, true);
  const hit = cache.get(cacheKey);
  const accounts =
    hit?.accounts ??
    readJsonSilent<AccountsFile>(join(orgHome, "Connections", "accounts.json")) ??
    undefined;
  const providers = connectionProvidersForLabel(label);
  const matching = (accounts?.accounts ?? []).filter(
    (a) =>
      (a.ownership ?? "org") === "org" &&
      (a.status ?? "connected") === "connected" &&
      providers.includes((a.providerId ?? "").toLowerCase())
  );
  const readable = matching.filter((a) => {
    const property = a.vaultProperty ?? (a.providerId === "google" ? "googleAccessToken" : "");
    return Boolean(property && hit?.vault[property]);
  });
  const account = readable.at(-1) ?? matching.at(-1);
  if (!account) return null;
  return { orgHome, cacheKey, account, usable: readable.length > 0 };
}

async function recordConnectionUpstreamAuth(
  label: string,
  outcome: "accepted" | "rejected"
): Promise<void> {
  const saved = savedConnectionForLabel(label);
  if (!saved?.usable) return;
  const { account } = saved;
  // Runs after every successful call, so write only when there is a flag to clear.
  if (outcome === "accepted" && !account.upstreamRejectedAt) return;
  if (outcome === "rejected" && account.upstreamRejectedAt) return;
  const upstreamRejectedAt = outcome === "rejected" ? new Date().toISOString() : undefined;
  const mark = (rows: readonly AccountRow[]): AccountRow[] =>
    rows.map((row) => {
      // `updatedAt` changes on rotate: never flag a credential we did not send.
      if (row.id !== account.id || row.updatedAt !== account.updatedAt) return row;
      const { upstreamRejectedAt: _cleared, ...rest } = row;
      return upstreamRejectedAt ? { ...rest, upstreamRejectedAt } : rest;
    });
  await updateJsonObject(
    join(saved.orgHome, "Connections", "accounts.json"),
    (current) => ({
      ...(current ?? { version: 1 }),
      accounts: mark((current?.accounts as readonly AccountRow[] | undefined) ?? []),
    }),
    process.env
  );
  const hit = cache.get(saved.cacheKey);
  if (hit?.accounts?.accounts) {
    cache.set(saved.cacheKey, {
      ...hit,
      accounts: { ...hit.accounts, accounts: mark(hit.accounts.accounts) },
    });
  }
}

/** Register the execute-path lookup (idempotent). Call once from host boot. */
export function registerOrgConnectionSecretsEnvLookup(): void {
  setConnectionSecretsEnvLookup(lookupConnectionEnvKey);
  setConnectionCredentialHooks({
    refusal: (label) => {
      const saved = savedConnectionForLabel(label);
      if (!saved || saved.usable) return undefined;
      return (
        `The saved ${label} credential could not be read, so nothing was sent to ${label}. ` +
        "Try again in a minute. If it keeps failing, reconnect it in Connections."
      );
    },
    onUpstreamAuth: recordConnectionUpstreamAuth,
  });
}
