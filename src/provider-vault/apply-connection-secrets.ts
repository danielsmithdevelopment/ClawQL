/**
 * Apply encrypted console connection secrets into process.env for gateway execute.
 *
 * Reads `$CLAWQL_HOME/Connections/accounts.json` + `vault/connection-secrets.json`,
 * decrypts with `CLAWQL_CONNECTION_SECRETS_KEY`, and maps org-owned accounts onto
 * the same vault property → env keys as local `providers.json`.
 *
 * Also merges `Connections/registry.json` provider ids into `CLAWQL_BUNDLED_PROVIDERS`
 * when that env var is unset (so a new org that added GitHub in the console can execute).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  decryptConnectionSecret,
  type StoredOAuthToken,
} from "clawql-auth";
import { getClawqlHome } from "../onboarding/paths.js";
import { vaultProviderDataToEnv } from "./catalog.js";
import { applyLocalProvidersVaultToEnv } from "./local-store.js";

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

function readJsonSilent<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function materializeConnectionVaultData(
  orgHome: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const accountsFile = readJsonSilent<AccountsFile>(
    join(orgHome, "Connections", "accounts.json"),
  );
  const secretsFile = readJsonSilent<SecretsFile>(
    join(orgHome, "vault", "connection-secrets.json"),
  );
  if (!accountsFile?.accounts?.length || !secretsFile?.secrets) return {};

  const vault: Record<string, string> = {};
  for (const account of accountsFile.accounts) {
    if (account.ownership && account.ownership !== "org") continue;
    if (account.status && account.status !== "connected") continue;
    const cipher = secretsFile.secrets[account.id];
    if (!cipher) continue;
    let plaintext: string;
    try {
      plaintext = decryptConnectionSecret(cipher, env);
    } catch {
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
        /* skip */
      }
      continue;
    }
    if (account.vaultProperty) {
      vault[account.vaultProperty] = plaintext;
    }
  }
  return vault;
}

export function applyConnectionSecretsToEnv(
  orgHome = getClawqlHome(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const vault = materializeConnectionVaultData(orgHome, env);
  if (Object.keys(vault).length === 0) return [];
  // Temporarily swap process.env target when env !== process.env (tests).
  if (env === process.env) {
    return applyLocalProvidersVaultToEnv(vault);
  }
  // Test / inject path: write into provided env bag via vault→env mapping locally.
  const applied: string[] = [];
  for (const [envKey, value] of Object.entries(vaultProviderDataToEnv(vault))) {
    if (!env[envKey]?.trim()) {
      env[envKey] = value;
      applied.push(envKey);
    }
  }
  return applied;
}

/** Merge registry providers into CLAWQL_BUNDLED_PROVIDERS when unset. */
export function applyConnectionRegistryToBundledProviders(
  orgHome = getClawqlHome(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.CLAWQL_BUNDLED_PROVIDERS?.trim() || env.CLAWQL_PROVIDER?.trim()) return;
  const registry = readJsonSilent<RegistryFile>(
    join(orgHome, "Connections", "registry.json"),
  );
  const providers = registry?.providers?.filter((p) => p.trim()) ?? [];
  if (providers.length === 0) return;
  env.CLAWQL_BUNDLED_PROVIDERS = providers.join(",");
}
