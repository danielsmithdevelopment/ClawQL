/**
 * Org-scoped connection secret lookup for execute-path provider credentials.
 *
 * Shared by Bearer-header resolvers and AWS SigV4 credential resolution so
 * multi-tenant Managed Cloud never falls back to the gateway process.env
 * (which may hold ClawQL's own provider tokens).
 */

export type ConnectionSecretsEnvLookup = (envKey: string) => string | undefined;

let connectionSecretsEnvLookup: ConnectionSecretsEnvLookup | undefined;

/** Install (or clear) the org connection-secrets env lookup used by execute auth. */
export function setConnectionSecretsEnvLookup(
  lookup: ConnectionSecretsEnvLookup | undefined
): void {
  connectionSecretsEnvLookup = lookup;
}

export function getConnectionSecretsEnvLookup(): ConnectionSecretsEnvLookup | undefined {
  return connectionSecretsEnvLookup;
}

export function isManagedMultiTenant(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.CLAWQL_MANAGED_MULTI_TENANT?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * Resolve a provider credential env key.
 * Multi-tenant: org connection map only — never `process.env`.
 * Single-tenant / self-host: org map first, then process.env.
 */
export function trimProviderCredentialEnv(
  ...keys: string[]
): string | undefined {
  const multi = isManagedMultiTenant();
  for (const k of keys) {
    const fromOrg = connectionSecretsEnvLookup?.(k)?.trim();
    if (fromOrg) return fromOrg;
    if (multi) continue;
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  return undefined;
}
