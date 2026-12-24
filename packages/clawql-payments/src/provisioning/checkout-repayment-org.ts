/**
 * Resolve the signed-in billing admin's org for self-serve repayment Checkout.
 */
import { findOrgsForTenant } from "../credits/org.js";
import { isOrgBillingAdmin } from "../credits/team-invites.js";

/** Org id when the user is a billing admin on at least one org (prefers Stripe-linked orgs). */
export async function existingOrgIdForBillingAdminCheckout(
  userId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const id = userId.trim();
  if (!id) return undefined;
  const orgs = await findOrgsForTenant(id, env);
  const billingAdminOrgs = orgs.filter((org) => isOrgBillingAdmin(org, { userId: id }));
  if (billingAdminOrgs.length === 0) return undefined;
  const withCustomer = billingAdminOrgs.find((org) => org.stripeCustomerId?.trim());
  return (withCustomer ?? billingAdminOrgs[0])?.orgId;
}
