/**
 * Hosted Ontologiql gateway (managed multi-tenant). Same rule as dashboard
 * `isManagedMultiTenantModeEffect`.
 */

const truthy = (raw: string | undefined): boolean => {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
};

export function isHostedGatewayMode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (truthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return true;
  const org = env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim();
  return Boolean(org);
}

export const HOSTED_GATEWAY_PROCESS_BLOCKED_MESSAGE =
  "Ontologiql's servers cannot run custom CLI or local MCP processes. Connect your computer or register a remote MCP URL.";
