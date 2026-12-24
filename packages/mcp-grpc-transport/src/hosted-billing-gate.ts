/**
 * Hosted-mode billing gate for gRPC MCP (same rules as HTTP gateway billing).
 */

export type HostedGrpcBillingAuth = {
  readonly orgId?: string;
  readonly tenantId?: string;
};

export async function hostedGrpcBillingAllows(
  auth: HostedGrpcBillingAuth,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  try {
    const { Effect } = await import("effect");
    const { billingRulesEnabled, loadOrgBillingAccess } = await import("clawql-payments");
    if (!Effect.runSync(billingRulesEnabled(env))) return true;
    const orgId = auth.orgId?.trim() || auth.tenantId?.trim() || "";
    if (!orgId) return false;
    const access = await loadOrgBillingAccess(orgId, env);
    if (access.refused || access.readOnly) return false;
    return true;
  } catch {
    return false;
  }
}
