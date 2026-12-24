/**
 * Apply Stripe subscription status onto the org billing record.
 * Never deletes org data. Export stays available when the org is read-only.
 */
import {
  findOrgByStripeCustomerId,
  findOrgByStripeSubscriptionId,
  patchOrgBilling,
} from "../credits/org.js";
import {
  markSubscriptionEventApplied,
  shouldApplySubscriptionEvent,
} from "./webhook-event-store.js";

function customerIdOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && "id" in value) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return undefined;
}

export async function applyStripeSubscriptionBilling(input: {
  readonly subscriptionId?: string | null;
  readonly customerId?: unknown;
  readonly status: string;
  readonly planId?: "free" | "pro" | "team" | "enterprise";
  readonly eventCreatedUnix: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ applied: boolean; orgId?: string }> {
  const env = input.env ?? process.env;
  const subscriptionId = input.subscriptionId?.trim() || "";
  const customerId = customerIdOf(input.customerId);
  const org =
    (subscriptionId ? await findOrgByStripeSubscriptionId(subscriptionId, env) : undefined) ??
    (customerId ? await findOrgByStripeCustomerId(customerId, env) : undefined);
  if (!org) return { applied: false };

  if (subscriptionId) {
    const apply = await shouldApplySubscriptionEvent(subscriptionId, input.eventCreatedUnix, env);
    if (!apply) return { applied: false, orgId: org.orgId };
  }

  await patchOrgBilling(
    {
      orgId: org.orgId,
      stripeSubscriptionStatus: input.status,
      ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
      ...(customerId ? { stripeCustomerId: customerId } : {}),
      ...(input.planId ? { planId: input.planId } : {}),
    },
    env
  );
  if (subscriptionId) {
    await markSubscriptionEventApplied(subscriptionId, input.eventCreatedUnix, env);
  }
  return { applied: true, orgId: org.orgId };
}
