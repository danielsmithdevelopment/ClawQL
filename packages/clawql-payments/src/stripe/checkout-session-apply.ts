import Stripe from "stripe";
import {
  applyStripeSubscriptionBilling,
  periodEndFromSubscription,
  priceIdFromSubscription,
} from "./apply-subscription-billing.js";

async function stripeClient(env: NodeJS.ProcessEnv): Promise<Stripe | null> {
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!key) return null;
  return new Stripe(key);
}

export async function retrieveStripeSubscription(
  subscriptionId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Stripe.Subscription | null> {
  const id = subscriptionId.trim();
  if (!id) return null;
  const client = await stripeClient(env);
  if (!client) return null;
  try {
    return await client.subscriptions.retrieve(id);
  } catch (cause) {
    if ((cause as { code?: unknown } | null)?.code === "resource_missing") return null;
    // Answering "done" here would leave a paying company read-only, because Stripe would not
    // send the event again.
    throw cause;
  }
}

export async function applyBillingFromCheckoutSession(
  session: Stripe.Checkout.Session,
  eventCreatedUnix: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ applied: boolean; orgId?: string }> {
  const subscriptionRef = session.subscription;
  const subscriptionId =
    typeof subscriptionRef === "string"
      ? subscriptionRef
      : subscriptionRef && typeof subscriptionRef === "object" && "id" in subscriptionRef
        ? String((subscriptionRef as { id: string }).id)
        : "";
  if (!subscriptionId) return { applied: false };
  const subscription =
    typeof subscriptionRef === "object" && subscriptionRef && "status" in subscriptionRef
      ? (subscriptionRef as Stripe.Subscription)
      : await retrieveStripeSubscription(subscriptionId, env);
  if (!subscription) return { applied: false };
  const orgIdHint =
    session.metadata?.clawql_org_id?.trim() || session.metadata?.org_id?.trim() || undefined;
  return applyStripeSubscriptionBilling({
    subscriptionId: subscription.id,
    customerId: subscription.customer,
    status: String(subscription.status ?? ""),
    priceId: priceIdFromSubscription(subscription),
    currentPeriodEnd: periodEndFromSubscription(subscription),
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
    eventCreatedUnix,
    orgIdHint,
    metadata: session.metadata ?? undefined,
    env,
  });
}
