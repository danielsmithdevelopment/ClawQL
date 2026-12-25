/** Hosted multi-tenant console: `CLAWQL_MANAGED_MULTI_TENANT=1`. */

export function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function isHostedMultiTenant(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT);
}
