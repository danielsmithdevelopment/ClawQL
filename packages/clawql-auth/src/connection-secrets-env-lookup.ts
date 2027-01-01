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

/**
 * Lets the host refuse a provider call when the org saved a credential that
 * cannot be read right now, and learn whether the provider accepted it.
 * Without this, an unreadable credential becomes an unauthenticated call.
 */
export type ConnectionCredentialHooks = {
  /** Reason the org's saved credential for this provider cannot be used, if any. */
  readonly refusal: (specLabel: string) => string | undefined;
  readonly onUpstreamAuth: (specLabel: string, outcome: "accepted" | "rejected") => Promise<void>;
};

let connectionCredentialHooks: ConnectionCredentialHooks | undefined;

export function setConnectionCredentialHooks(hooks: ConnectionCredentialHooks | undefined): void {
  connectionCredentialHooks = hooks;
}

export function connectionCredentialRefusal(specLabel: string | undefined): string | undefined {
  const label = specLabel?.trim().toLowerCase();
  return label ? connectionCredentialHooks?.refusal(label) : undefined;
}

/** Record a 401 (or a success after one) against the org's saved connection. Never throws. */
export async function reportConnectionUpstreamStatus(
  specLabel: string | undefined,
  status: number
): Promise<void> {
  const label = specLabel?.trim().toLowerCase();
  if (!label || !connectionCredentialHooks) return;
  const accepted = status >= 200 && status < 300;
  if (!accepted && status !== 401) return;
  try {
    await connectionCredentialHooks.onUpstreamAuth(label, accepted ? "accepted" : "rejected");
  } catch (cause) {
    console.error(
      `[connection-secrets] could not record upstream auth result for ${label}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`
    );
  }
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
export function trimProviderCredentialEnv(...keys: string[]): string | undefined {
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
