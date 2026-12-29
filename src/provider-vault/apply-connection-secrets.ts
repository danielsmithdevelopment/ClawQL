/**
 * Console connection secrets helpers.
 *
 * Managed Cloud is multi-tenant: secrets are resolved **per request by orgId**
 * (see `org-connection-secrets.ts`). Boot-time injection into `process.env` is
 * intentionally a no-op so one org's credentials never leak into another.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getClawqlHome } from "../onboarding/paths.js";
import {
  materializeOrgConnectionSecrets,
  resolveOrgConnectionHome,
} from "./org-connection-secrets.js";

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

/**
 * @deprecated Prefer `materializeOrgConnectionSecrets` / per-request resolver.
 * Kept for tests that pass an explicit org home + orgId via the new helpers.
 */
export function materializeConnectionVaultData(
  orgHome: string,
  env: NodeJS.ProcessEnv = process.env,
  orgId = "local",
  accounts?: Parameters<typeof materializeOrgConnectionSecrets>[3]
): Record<string, string> {
  return materializeOrgConnectionSecrets(orgHome, orgId, env, accounts).vault;
}

/**
 * Boot-time injection removed (VLT-11 / multi-tenant). Always returns [].
 * Credentials are resolved per request via `registerOrgConnectionSecretsEnvLookup`.
 */
export function applyConnectionSecretsToEnv(
  _orgHome = getClawqlHome(),
  _env: NodeJS.ProcessEnv = process.env
): string[] {
  return [];
}

/**
 * Seed `CLAWQL_BUNDLED_PROVIDERS` from the local/single-tenant registry when unset.
 * Multi-tenant Managed Cloud should resolve providers per org at request time instead.
 */
export function applyConnectionRegistryToBundledProviders(
  orgHome = getClawqlHome(),
  env: NodeJS.ProcessEnv = process.env
): void {
  if (env.CLAWQL_BUNDLED_PROVIDERS?.trim() || env.CLAWQL_PROVIDER?.trim()) return;
  if (
    (env.CLAWQL_MANAGED_MULTI_TENANT ?? "").trim() === "1" ||
    (env.CLAWQL_MANAGED_MULTI_TENANT ?? "").trim().toLowerCase() === "true"
  ) {
    return;
  }
  const home =
    resolveOrgConnectionHome(env.CLAWQL_MANAGED_ORG_ID?.trim() || null, env, orgHome) ?? orgHome;
  const registry = readJsonSilent<RegistryFile>(join(home, "Connections", "registry.json"));
  const providers = registry?.providers?.filter((p) => p.trim()) ?? [];
  if (providers.length === 0) return;
  env.CLAWQL_BUNDLED_PROVIDERS = providers.join(",");
}
