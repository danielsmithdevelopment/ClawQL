/**
 * Resolve the signed-in billing admin's org for self-serve repayment Checkout.
 */
import { findOrgsForTenant } from "../credits/org.js";
import { isOrgBillingAdmin } from "../credits/team-invites.js";

/** Billing-admin org id only when Stripe customer reuse is possible (repayment checkout). */
export async function existingOrgIdForBillingAdminCheckout(
  userId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const id = userId.trim();
  if (!id) return undefined;
  const orgs = await findOrgsForTenant(id, env);
  const billingAdminOrgs = orgs.filter((org) => isOrgBillingAdmin(org, { userId: id }));
  const withCustomer = billingAdminOrgs.find((org) => org.stripeCustomerId?.trim());
  return withCustomer?.orgId;
}
