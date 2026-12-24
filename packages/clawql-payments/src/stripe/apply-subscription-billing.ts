/**
 * Apply Stripe subscription status onto the org billing record.
 * Plan comes from the Stripe price id. Status comes only from subscription events.
 * Never deletes org data. Export stays available when the org is read-only.
 */
import {
  findOrgByStripeCustomerId,
  findOrgByStripeSubscriptionId,
  getOrg,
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

function finiteUnix(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function periodEndFromSubscription(subscription: unknown): number | null {
  if (!subscription || typeof subscription !== "object") return null;
  const record = subscription as {
    status?: unknown;
    current_period_end?: unknown;
    ended_at?: unknown;
    items?: { data?: ReadonlyArray<{ current_period_end?: unknown }> };
  };
  const status = String(record.status ?? "")
    .trim()
    .toLowerCase();
  const endedAt = finiteUnix(record.ended_at);
  if (status === "unpaid") {
    return endedAt;
  }
  if (
    endedAt != null &&
    (status === "canceled" || status === "cancelled" || status === "incomplete_expired")
  ) {
    return endedAt;
  }
  const fromSubscription = finiteUnix(record.current_period_end);
  if (fromSubscription != null) return fromSubscription;
  for (const item of record.items?.data ?? []) {
    const fromItem = finiteUnix(item?.current_period_end);
    if (fromItem != null) return fromItem;
  }
  return endedAt;
}

function subscriptionEnded(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return (
    normalized === "canceled" ||
    normalized === "cancelled" ||
    normalized === "unpaid" ||
    normalized === "incomplete_expired"
  );
}

function subscriptionPaidAgain(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "active" || normalized === "trialing";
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

function orgIdFromMetadata(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const raw = (metadata as Record<string, unknown>).clawql_org_id;
  return typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : undefined;
}

function isVerifiedSubscriptionReplacement(input: {
  readonly org: {
    readonly orgId: string;
    readonly stripeSubscriptionId?: string;
    readonly stripeSubscriptionStatus?: string;
    readonly stripeCustomerId?: string;
  };
  readonly subscriptionId: string;
  readonly customerId?: string;
  readonly status: string;
  readonly orgIdHint?: string;
}): boolean {
  const current = input.org.stripeSubscriptionId?.trim() || "";
  if (!current || current === input.subscriptionId) return true;
  // A late cancel/update for an old subscription must never replace a different current one.
  if (subscriptionEnded(input.status)) return false;
  const hint = input.orgIdHint?.trim().toLowerCase();
  if (hint && hint === input.org.orgId.trim().toLowerCase()) return true;
  const customer = input.customerId?.trim() || "";
  if (
    customer &&
    input.org.stripeCustomerId?.trim() === customer &&
    subscriptionEnded(input.org.stripeSubscriptionStatus ?? "") &&
    subscriptionPaidAgain(input.status)
  ) {
    return true;
  }
  return false;
}

export async function applyStripeSubscriptionBilling(input: {
  readonly subscriptionId?: string | null;
  readonly customerId?: unknown;
  readonly status: string;
  readonly priceId?: string | null;
  readonly currentPeriodEnd?: number | null;
  readonly cancelAtPeriodEnd?: boolean | null;
  readonly eventCreatedUnix: number;
  readonly orgIdHint?: string | null;
  readonly metadata?: Record<string, string> | null;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ applied: boolean; orgId?: string }> {
  const env = input.env ?? process.env;
  const subscriptionId = input.subscriptionId?.trim() || "";
  const customerId = customerIdOf(input.customerId);
  const orgIdHint =
    input.orgIdHint?.trim().toLowerCase() || orgIdFromMetadata(input.metadata) || undefined;

  const org =
    (subscriptionId ? await findOrgByStripeSubscriptionId(subscriptionId, env) : undefined) ??
    (customerId ? await findOrgByStripeCustomerId(customerId, env) : undefined) ??
    (orgIdHint ? await getOrg(orgIdHint, env) : undefined);
  if (!org) return { applied: false };

  if (
    subscriptionId &&
    org.stripeSubscriptionId?.trim() &&
    org.stripeSubscriptionId !== subscriptionId
  ) {
    if (
      !isVerifiedSubscriptionReplacement({
        org,
        subscriptionId,
        customerId,
        status: input.status,
        orgIdHint,
      })
    ) {
      return { applied: false, orgId: org.orgId };
    }
  }

  if (subscriptionId) {
    const apply = await shouldApplySubscriptionEvent(subscriptionId, input.eventCreatedUnix, env);
    if (!apply) return { applied: false, orgId: org.orgId };
  }

  const priceId = input.priceId?.trim() || "";
  const mappedPlan = priceId ? planIdFromStripePriceId(priceId, env) : undefined;
  const ended = subscriptionEnded(input.status);
  const statusNormalized = input.status.trim().toLowerCase();
  const unpaid = statusNormalized === "unpaid";
  const paidAgain = subscriptionPaidAgain(input.status);
  let billingReadOnlySinceUnix = org.billingReadOnlySinceUnix ?? null;
  if (unpaid) {
    if (input.currentPeriodEnd == null) {
      if (billingReadOnlySinceUnix == null) {
        billingReadOnlySinceUnix = input.eventCreatedUnix;
      }
    }
  } else if (paidAgain || (ended && !unpaid)) {
    billingReadOnlySinceUnix = null;
  }
  let periodEnd =
    input.currentPeriodEnd ??
    (ended && !unpaid ? (org.stripeCurrentPeriodEnd ?? input.eventCreatedUnix) : null);
  if (unpaid) {
    periodEnd =
      input.currentPeriodEnd != null
        ? input.currentPeriodEnd
        : (billingReadOnlySinceUnix ?? input.eventCreatedUnix);
  }

  await patchOrgBilling(
    {
      orgId: org.orgId,
      stripeSubscriptionStatus: input.status,
      ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
      ...(customerId ? { stripeCustomerId: customerId } : {}),
      ...(mappedPlan ? { planId: mappedPlan } : {}),
      ...(priceId ? { stripePriceId: priceId } : {}),
      ...(periodEnd != null ? { stripeCurrentPeriodEnd: periodEnd } : {}),
      ...(input.cancelAtPeriodEnd != null ? { cancelAtPeriodEnd: input.cancelAtPeriodEnd } : {}),
      ...(unpaid || paidAgain ? { billingReadOnlySinceUnix: billingReadOnlySinceUnix } : {}),
      ...(paidAgain
        ? { reminderDaysSent: null, reminder83Failed: null, reminder83SentAtUnix: null }
        : {}),
    },
    env
  );
  if (subscriptionId) {
    await markSubscriptionEventApplied(subscriptionId, input.eventCreatedUnix, env);
  }
  return { applied: true, orgId: org.orgId };
}
