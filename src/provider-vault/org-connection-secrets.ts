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
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  decryptConnectionSecret,
  setConnectionSecretsEnvLookup,
  type StoredOAuthToken,
} from "clawql-auth";
import { getMcpRequestContext, resolveContainedOrgHomeEffect } from "clawql-core";
import { Effect } from "effect";
import { getClawqlHome } from "../onboarding/paths.js";
import { vaultProviderDataToEnv } from "./catalog.js";

export const CONNECTION_SECRETS_GENERATION_REL = "vault/connection-secrets.generation";

const DEFAULT_TTL_MS = 15_000;

type AccountsFile = {
  readonly version?: number;
  readonly accounts?: readonly {
    readonly id: string;
    readonly ownership?: string;
    readonly status?: string;
    readonly authMethod?: string;
    readonly vaultProperty?: string;
  }[];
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
  readonly env: Record<string, string>;
  readonly vault: Record<string, string>;
  readonly decryptFailures: readonly string[];
  readonly expiresAtMs: number;
};

const cache = new Map<string, CacheEntry>();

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

/** Bump generation so gateway caches drop credentials on rotate/remove. */
export function bumpConnectionSecretsGeneration(orgHome: string): void {
  const path = join(orgHome, CONNECTION_SECRETS_GENERATION_REL);
  const current = Number.parseInt(readGeneration(orgHome), 10);
  const next = Number.isFinite(current) ? current + 1 : 1;
  writeFileSync(path, `${next}\n`, "utf8");
}

export function invalidateOrgConnectionSecretsCache(orgId?: string): void {
  if (!orgId) {
    cache.clear();
    return;
  }
  cache.delete(orgId);
  cache.delete(`flat:${orgId}`);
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

function buildFingerprint(orgHome: string): string {
  const accountsPath = join(orgHome, "Connections", "accounts.json");
  const secretsPath = join(orgHome, "vault", "connection-secrets.json");
  return [
    fileFingerprint(accountsPath),
    fileFingerprint(secretsPath),
    readGeneration(orgHome),
  ].join("|");
}

/**
 * Decrypt org connection accounts into vault-property map + env keys.
 * Logs decrypt failures without secret material; callers may surface needs-attention.
 */
export function materializeOrgConnectionSecrets(
  orgHome: string,
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): OrgConnectionMaterializeResult {
  const accountsFile = readJsonSilent<AccountsFile>(join(orgHome, "Connections", "accounts.json"));
  const secretsFile = readJsonSilent<SecretsFile>(
    join(orgHome, "vault", "connection-secrets.json")
  );
  if (!accountsFile?.accounts?.length || !secretsFile?.secrets) {
    return { vault: {}, env: {}, decryptFailures: [] };
  }

  const vault: Record<string, string> = {};
  const decryptFailures: string[] = [];

  for (const account of accountsFile.accounts) {
    if (account.ownership && account.ownership !== "org") continue;
    if (account.status && account.status !== "connected") continue;
    const cipher = secretsFile.secrets[account.id];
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
          `[clawql-mcp] connection OAuth blob parse failed for account ${account.id} (org=${orgId})`
        );
      }
      continue;
    }
    if (account.vaultProperty) {
      vault[account.vaultProperty] = plaintext;
    }
  }

  return {
    vault,
    env: vaultProviderDataToEnv(vault),
    decryptFailures,
  };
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
  const orgHome = resolveOrgConnectionHome(effectiveOrgId, env, rootHome);
  if (!orgHome) return {};

  // Single-tenant flat layout still needs an AAD org id; use managed id or "local".
  const aadOrgId = effectiveOrgId ?? "local";
  const key = cacheKeyFor(aadOrgId, multi);
  const fingerprint = buildFingerprint(orgHome);
  const now = opts?.nowMs ?? Date.now();
  const ttl = opts?.ttlMs ?? DEFAULT_TTL_MS;
  const hit = cache.get(key);
  if (hit && hit.fingerprint === fingerprint && hit.expiresAtMs > now) {
    return hit.env;
  }

  const materialized = materializeOrgConnectionSecrets(orgHome, aadOrgId, env);
  cache.set(key, {
    fingerprint,
    env: materialized.env,
    vault: materialized.vault,
    decryptFailures: materialized.decryptFailures,
    expiresAtMs: now + ttl,
  });
  return materialized.env;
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

function lookupConnectionEnvKey(envKey: string): string | undefined {
  const ctx = getMcpRequestContext();
  // Managed API keys set ATR `tenantId` to the **org** id (`toAtrClaims` → `record.orgId`).
  // Using the member's user id here would miss `orgs/<orgId>/vault/` and every connection
  // would quietly fail (VLT-04). Prefer request context over deploy binding.
  const requestOrg = ctx?.tenantId?.trim() || null;
  const deployOrg =
    process.env.CLAWQL_MANAGED_ORG_ID?.trim() ||
    process.env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim() ||
    null;
  const orgId = requestOrg || deployOrg;
  // Shared multi-tenant gateway: require the authenticated request tenant (or
  // a single-org deploy binding). Never invent a default tenant.
  if (isMultiTenant(process.env) && !orgId) return undefined;
  const map = resolveOrgConnectionProviderEnv(orgId);
  return map[envKey];
}

/** Register the execute-path lookup (idempotent). Call once from host boot. */
export function registerOrgConnectionSecretsEnvLookup(): void {
  setConnectionSecretsEnvLookup(lookupConnectionEnvKey);
}
