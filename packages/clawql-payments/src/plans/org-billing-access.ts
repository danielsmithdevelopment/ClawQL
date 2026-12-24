/**
 * Hosted org access after Stripe payment state changes.
 * past_due: warn, keep access while Stripe retries.
 * unpaid: read-only. Never delete data for non-payment. Export stays allowed.
 */
import { getOrg, type OrgRecord } from "../credits/org.js";

export type OrgBillingAccess = {
  readonly orgId: string;
  readonly status: string | null;
  readonly readOnly: boolean;
  readonly warn: boolean;
  readonly allowExport: true;
  readonly reason: string | null;
};

export function billingAccessFromStatus(
  orgId: string,
  status: string | null | undefined
): OrgBillingAccess {
  const normalized = (status ?? "").trim().toLowerCase() || null;
  if (normalized === "unpaid") {
    return {
      orgId,
      status: normalized,
      readOnly: true,
      warn: true,
      allowExport: true,
      reason:
        "Subscription is unpaid. The organization is read-only until payment is recovered. Data is kept and export remains available.",
    };
  }
  if (normalized === "past_due") {
    return {
      orgId,
      status: normalized,
      readOnly: false,
      warn: true,
      allowExport: true,
      reason:
        "Payment failed at renewal. Stripe is retrying. Update the card in the billing portal.",
    };
  }
  return {
    orgId,
    status: normalized,
    readOnly: false,
    warn: false,
    allowExport: true,
    reason: null,
  };
}

export async function loadOrgBillingAccess(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgBillingAccess> {
  const id = orgId.trim();
  if (!id) {
    return {
      orgId: "",
      status: null,
      readOnly: true,
      warn: true,
      allowExport: true,
      reason: "Organization is required",
    };
  }
  const org = await getOrg(id, env);
  if (!org) {
    return billingAccessFromStatus(id, null);
  }
  return billingAccessFromStatus(id, org.stripeSubscriptionStatus);
}

export function orgIsReadOnly(org: OrgRecord | undefined): boolean {
  return billingAccessFromStatus(org?.orgId ?? "", org?.stripeSubscriptionStatus).readOnly;
}
