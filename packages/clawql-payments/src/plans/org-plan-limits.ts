/**
 * Enforce CLAWQL_PLANS document and memory limits for an org.
 * Fail closed when the org or plan is missing.
 */
import { getOrg } from "../credits/org.js";
import { checkEntitlementLimit } from "./limits.js";
import { entitlementsFromPlan } from "./entitlements.js";
import { createUsageStore } from "./usage.js";
import { isClawqlPlanId, type ClawqlPlanId } from "./tiers.js";

export async function enforceOrgPlanResource(input: {
  readonly orgId: string;
  readonly resource: "documents" | "memory_mb";
  readonly requested: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const orgId = input.orgId.trim();
  if (!orgId) throw new Error("org_required");
  const org = await getOrg(orgId, env);
  if (!org) throw new Error(`Unknown org: ${orgId}`);
  const rawPlan = org.planId ?? "";
  if (!isClawqlPlanId(rawPlan)) {
    throw new Error("org plan is missing");
  }
  const planId = rawPlan as ClawqlPlanId;
  const usage = await createUsageStore(env).getUsage(org.poolTenantId);
  const check = checkEntitlementLimit({
    entitlements: entitlementsFromPlan(planId),
    usage,
    resource: input.resource,
    requested: input.requested,
  });
  if (!check.allowed) {
    throw new Error(check.reason);
  }
}

export async function recordOrgPlanUsage(input: {
  readonly orgId: string;
  readonly resource: "documents" | "memory_mb";
  readonly amount: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const org = await getOrg(input.orgId.trim(), env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  const rawPlan = org.planId ?? "";
  if (!isClawqlPlanId(rawPlan)) throw new Error("org plan is missing");
  await createUsageStore(env).increment(org.poolTenantId, input.resource, input.amount, rawPlan);
}
