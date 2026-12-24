/**
 * Enforce price-file limits for a hosted org.
 * Self-hosted installs skip plan limits.
 * Memory counts what the org stores and is not reset monthly.
 */
import { Effect } from "effect";
import { getOrg } from "../credits/org.js";
import { isManagedHosting } from "../credits/config.js";
import { checkEntitlementLimit } from "./limits.js";
import { entitlementsFromPlan } from "./entitlements.js";
import { createUsageStore } from "./usage.js";
import { isClawqlPlanId } from "./tiers.js";

function hosted(env: NodeJS.ProcessEnv): boolean {
  return Effect.runSync(isManagedHosting(env));
}

export async function enforceOrgPlanResource(input: {
  readonly orgId: string;
  readonly resource: "documents" | "memory_mb";
  readonly requested: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  if (!hosted(env)) return;
  const orgId = input.orgId.trim();
  if (!orgId) throw new Error("org_required");
  const org = await getOrg(orgId, env);
  if (!org) throw new Error(`Unknown org: ${orgId}`);
  const rawPlan = org.planId ?? "";
  if (!isClawqlPlanId(rawPlan, env)) {
    throw new Error("org plan is missing");
  }
  const usage = await createUsageStore(env).getUsage(org.poolTenantId);
  const check = checkEntitlementLimit({
    entitlements: entitlementsFromPlan(rawPlan, env),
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
  if (!hosted(env) && input.resource === "documents") {
    // Still record on self-hosted for operator visibility, without enforcing.
  }
  const org = await getOrg(input.orgId.trim(), env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  const rawPlan = org.planId ?? "";
  const planId = isClawqlPlanId(rawPlan, env) ? rawPlan : "";
  await createUsageStore(env).increment(
    org.poolTenantId,
    input.resource,
    input.amount,
    planId || undefined
  );
}

export async function releaseOrgMemory(input: {
  readonly orgId: string;
  readonly amountMb: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const org = await getOrg(input.orgId.trim(), env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  await createUsageStore(env).decrementMemory(org.poolTenantId, input.amountMb);
}
