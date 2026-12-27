/**
 * Hosted / multi-tenant detection for clawql-inference.
 *
 * Hosted mode unconditionally disables semantic caching (both Postgres and
 * in-memory) and refuses shared Postgres inference tables without tenant RLS.
 */

function parseTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * True when running inside the hosted multi-tenant platform (console, gateway,
 * or managed multi-tenant inference).
 */
export function isHostedInferenceMode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (parseTruthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return true;
  if (parseTruthy(env.CLAWQL_MANAGED_GATEWAY)) return true;
  if (parseTruthy(env.CLAWQL_HOSTED_BILLING)) return true;
  if ((env.CLAWQL_CONSOLE_SURFACE ?? "").trim().toLowerCase() === "managed") return true;
  return false;
}

/**
 * True when semantic cache entries must carry non-empty orgId and userId.
 */
export function isMultiTenantSemanticCacheMode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isHostedInferenceMode(env)) return true;
  if (parseTruthy(env.CLAWQL_INFERENCE_MULTI_TENANT)) return true;
  const boundOrg =
    env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim();
  return Boolean(boundOrg);
}

export function assertInferencePostgresAllowed(
  env: NodeJS.ProcessEnv = process.env,
  setting = "CLAWQL_INFERENCE_DATABASE_URL"
): void {
  if (!isHostedInferenceMode(env)) return;
  throw new Error(
    `${setting} / Postgres inference store is refused in hosted multi-tenant mode ` +
      `(CLAWQL_MANAGED_MULTI_TENANT=1). Refusing shared inference tables without tenant isolation.`
  );
}
