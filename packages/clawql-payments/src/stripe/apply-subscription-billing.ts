/**
 * Apply Stripe subscription status onto the org billing record.
 * Plan comes from the Stripe price id. Status comes only from subscription events.
 * Never deletes org data. Export stays available when the org is read-only.
 */
import {
  findOrgByStripeCustomerId,
  findOrgByStripeSubscriptionId,
  patchOrgBilling,
} from "../credits/org.js";
import { planIdFromStripePriceId } from "../plans/stripe-prices.js";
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

export function periodEndFromSubscription(subscription: unknown): number | null {
  if (!subscription || typeof subscription !== "object") return null;
  const value = (subscription as { current_period_end?: unknown }).current_period_end;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function priceIdFromSubscription(subscription: {
  readonly items?: {
    readonly data?: ReadonlyArray<{
      readonly price?: string | { readonly id?: string } | null;
    }>;
  };
}): string | undefined {
  const price = subscription.items?.data?.[0]?.price;
  if (typeof price === "string" && price.trim()) return price.trim();
  if (price && typeof price === "object" && typeof price.id === "string" && price.id.trim()) {
    return price.id.trim();
  }
  return undefined;
}

export async function applyStripeSubscriptionBilling(input: {
  readonly subscriptionId?: string | null;
  readonly customerId?: unknown;
  readonly status: string;
  readonly priceId?: string | null;
  readonly currentPeriodEnd?: number | null;
  readonly cancelAtPeriodEnd?: boolean | null;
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

  const priceId = input.priceId?.trim() || "";
  const mappedPlan = priceId ? planIdFromStripePriceId(priceId, env) : undefined;

  await patchOrgBilling(
    {
      orgId: org.orgId,
      stripeSubscriptionStatus: input.status,
      ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
      ...(customerId ? { stripeCustomerId: customerId } : {}),
      ...(mappedPlan ? { planId: mappedPlan } : {}),
      ...(priceId ? { stripePriceId: priceId } : {}),
      ...(input.currentPeriodEnd != null ? { stripeCurrentPeriodEnd: input.currentPeriodEnd } : {}),
      ...(input.cancelAtPeriodEnd != null ? { cancelAtPeriodEnd: input.cancelAtPeriodEnd } : {}),
    },
    env
  );
  if (subscriptionId) {
    await markSubscriptionEventApplied(subscriptionId, input.eventCreatedUnix, env);
  }
  return { applied: true, orgId: org.orgId };
}
