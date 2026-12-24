import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, getOrg, patchOrgBilling, resetOrgCreditsForTests } from "../credits/org.js";
import { periodEndFromSubscription } from "./apply-subscription-billing.js";
import { applyStripeSubscriptionBilling } from "./apply-subscription-billing.js";
import { processStripeWebhookEvent } from "./webhook.js";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import type Stripe from "stripe";

const TEST_PRICE_FILE = new URL("../plans/stripe-prices.test.json", import.meta.url).pathname;

describe("applyStripeSubscriptionBilling", () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-apply-sub-"));
    env = {
      CLAWQL_HOME: home,
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_HOSTED_MODE: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
    };
    await resetOrgCreditsForTests(env);
    resetPaymentsEffectRuntimeForTests();
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "admin",
        stripeCustomerId: "cus_acme",
        stripeSubscriptionId: "sub_current",
        planId: "clock-small",
      },
      env
    );
    await createOrg(
      {
        orgId: "paying",
        billingAdminTenantId: "admin",
        stripeCustomerId: "cus_paying",
        stripeSubscriptionId: "sub_paying",
        planId: "clock-small",
      },
      env
    );
    await patchOrgBilling(
      { orgId: "paying", stripeSubscriptionStatus: "active" },
      env
    );
  });

  it("ignores a late cancel for an old subscription id", async () => {
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_old",
      customerId: "cus_paying",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: 100,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: 200,
      env,
    });
    expect((await getOrg("paying", env))?.stripeSubscriptionStatus).toBe("active");
    expect((await getOrg("paying", env))?.stripeSubscriptionId).toBe("sub_paying");
  });

  it("uses ended_at for the read-only window start on deleted subscriptions", async () => {
    const endedAt = 1_700_000_000;
    const periodEnd = periodEndFromSubscription({
      status: "canceled",
      ended_at: endedAt,
      current_period_end: endedAt - 10_000,
    });
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: endedAt,
      env,
    });
    expect((await getOrg("acme", env))?.stripeCurrentPeriodEnd).toBe(endedAt);
    expect((await getOrg("acme", env))?.cancelAtPeriodEnd).toBe(false);
  });

  it("honors cancel_at_period_end from Stripe on deleted events", async () => {
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: 500,
      cancelAtPeriodEnd: true,
      eventCreatedUnix: 600,
      env,
    });
    expect((await getOrg("acme", env))?.cancelAtPeriodEnd).toBe(true);
  });
});

describe("repayment checkout event order", () => {
  let env: NodeJS.ProcessEnv;
  const periodEnd = 1_700_000_000;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repay-"));
    env = {
      CLAWQL_HOME: home,
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_HOSTED_MODE: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
    };
    await resetOrgCreditsForTests(env);
    resetPaymentsEffectRuntimeForTests();
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "admin",
        stripeCustomerId: "cus_acme",
        stripeSubscriptionId: "sub_old",
        planId: "clock-small",
        stripeSubscriptionStatus: "canceled",
        stripeCurrentPeriodEnd: periodEnd,
      },
      env
    );
  });

  function subscriptionCreated(id: string, created: number): Stripe.Event {
    return {
      id: `evt_${id}`,
      object: "event",
      type: "customer.subscription.created",
      created,
      data: {
        object: {
          id,
          object: "subscription",
          customer: "cus_acme",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: periodEnd + 30 * 86400,
          metadata: { clawql_org_id: "acme" },
          items: { data: [{ price: { id: "price_clock_small" } }] },
        },
      },
    } as unknown as Stripe.Event;
  }

  function checkoutCompleted(id: string, created: number, subscriptionId: string): Stripe.Event {
    return {
      id: `evt_cs_${id}`,
      object: "event",
      type: "checkout.session.completed",
      created,
      data: {
        object: {
          id: `cs_${id}`,
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          customer: "cus_acme",
          subscription: subscriptionId,
          metadata: {
            clawql_provision_org: "1",
            clawql_org_id: "acme",
            clawql_plan: "clock-small",
            clawql_owner_email: "admin@acme.test",
            clawql_org_name: "acme",
          },
        },
      },
    } as unknown as Stripe.Event;
  }

  it("restores access when subscription.created arrives before checkout.session.completed", async () => {
    const newSub = "sub_repay_a";
    await processStripeWebhookEvent(subscriptionCreated(newSub, periodEnd + 1), { env });
    await processStripeWebhookEvent(checkoutCompleted("a", periodEnd + 2, newSub), { env });
    const org = await getOrg("acme", env);
    expect(org?.stripeSubscriptionId).toBe(newSub);
    expect(org?.stripeSubscriptionStatus).toBe("active");
  });

  it("restores access when checkout.session.completed arrives before subscription.created", async () => {
    const newSub = "sub_repay_b";
    await processStripeWebhookEvent(checkoutCompleted("b", periodEnd + 3, newSub), { env });
    await processStripeWebhookEvent(subscriptionCreated(newSub, periodEnd + 4), { env });
    const org = await getOrg("acme", env);
    expect(org?.stripeSubscriptionId).toBe(newSub);
    expect(org?.stripeSubscriptionStatus).toBe("active");
  });
});