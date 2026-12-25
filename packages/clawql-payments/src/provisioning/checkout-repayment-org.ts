/**
 * Signed-in self-serve Checkout: which Ontologiql org (or new company) to bill.
 */
import { findOrgsForTenant, getOrg, type OrgRecord } from "../credits/org.js";
import { isOrgBillingAdmin } from "../credits/team-invites.js";

export type BillingAdminCheckoutOrgOption = {
  readonly orgId: string;
  readonly displayName: string;
  readonly stripeSubscriptionStatus: string | null;
};

const PORTAL_SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due"]);

export function orgHasActiveStripeSubscription(org: OrgRecord): boolean {
  const status = (org.stripeSubscriptionStatus ?? "").trim().toLowerCase();
  return PORTAL_SUBSCRIPTION_STATUSES.has(status);
}

export async function listBillingAdminCheckoutOrgsWithStripeCustomer(
  userId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<BillingAdminCheckoutOrgOption[]> {
  const id = userId.trim();
  if (!id) return [];
  const orgs = await findOrgsForTenant(id, env);
  return orgs
    .filter((org) => isOrgBillingAdmin(org, { userId: id }))
    .filter((org) => Boolean(org.stripeCustomerId?.trim()))
    .map((org) => ({
      orgId: org.orgId,
      displayName: org.displayName?.trim() || org.orgId,
      stripeSubscriptionStatus: org.stripeSubscriptionStatus?.trim() || null,
    }));
}

export type ResolveSignedInCheckoutOrgInput = {
  readonly userId: string;
  readonly existingOrgId?: string | null;
  readonly newCompany?: boolean | null;
  readonly env?: NodeJS.ProcessEnv;
};

export type ResolveSignedInCheckoutOrgResult =
  | { readonly kind: "needs_choice"; readonly orgs: BillingAdminCheckoutOrgOption[] }
  | { readonly kind: "new_company" }
  | { readonly kind: "existing"; readonly org: OrgRecord }
  | { readonly kind: "invalid"; readonly message: string };

/**
 * @deprecated Prefer {@link resolveSignedInCheckoutOrg} — never auto-picks the first org.
 */
export async function existingOrgIdForBillingAdminCheckout(
  userId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const resolved = await resolveSignedInCheckoutOrg({ userId, env });
  if (resolved.kind === "existing") return resolved.org.orgId;
  return undefined;
}

export async function resolveSignedInCheckoutOrg(
  input: ResolveSignedInCheckoutOrgInput
): Promise<ResolveSignedInCheckoutOrgResult> {
  const env = input.env ?? process.env;
  const userId = input.userId.trim();
  if (!userId) {
    return { kind: "invalid", message: "Signed-in user is required for org checkout choice." };
  }
  const orgs = await listBillingAdminCheckoutOrgsWithStripeCustomer(userId, env);
  const newCompany = input.newCompany === true;
  const existingOrgId = input.existingOrgId?.trim().toLowerCase();

  if (newCompany && existingOrgId) {
    return {
      kind: "invalid",
      message: 'Choose either an existing organization or "new company", not both.',
    };
  }

  if (existingOrgId) {
    const org = await getOrg(existingOrgId, env);
    if (!org || !isOrgBillingAdmin(org, { userId }) || !org.stripeCustomerId?.trim()) {
      return {
        kind: "invalid",
        message: "That organization cannot be used for Ontologiql checkout.",
      };
    }
    return { kind: "existing", org };
  }

  if (newCompany || orgs.length === 0) {
    return { kind: "new_company" };
  }

  if (orgs.length >= 1) {
    return { kind: "needs_choice", orgs };
  }

  return { kind: "new_company" };
}
