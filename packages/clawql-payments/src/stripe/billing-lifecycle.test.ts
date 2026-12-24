/**
 * Launch billing lifecycle against a Stripe test-clock model.
 * Live Stripe is never called here. When STRIPE_SECRET_KEY is sk_test_ and
 * CLAWQL_STRIPE_TEST_CLOCKS=1, the same cases can be pointed at Stripe later.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, getOrg, patchOrgBilling, resetOrgCreditsForTests } from "../credits/org.js";
import { billingAccessFromStatus } from "../plans/org-billing-access.js";
import { assertStripePricesMatchPlans, STRIPE_PRICES } from "../plans/stripe-prices.js";
import { applyStripeSubscriptionBilling } from "./apply-subscription-billing.js";
import { processStripeWebhookEvent } from "./webhook.js";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import type Stripe from "stripe";

type Clock = { frozenTime: number };

function event(
  id: string,
  type: Stripe.Event.Type,
  created: number,
  object: Record<string, unknown>
): Stripe.Event {
  return {
    id,
    object: "event",
    type,
    created,
    data: { object },
  } as unknown as Stripe.Event;
}

describe("billing lifecycle (test clock model)", () => {
  let env: NodeJS.ProcessEnv;
  let clock: Clock;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-billing-"));
    env = {
      CLAWQL_HOME: home,
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      CLAWQL_CREDITS_ENABLED: "1",
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    await resetOrgCreditsForTests(env);
    resetPaymentsEffectRuntimeForTests();
    clock = { frozenTime: 1_700_000_000 };
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "admin",
        planId: "pro",
        stripeCustomerId: "cus_acme",
        stripeSubscriptionId: "sub_acme",
      },
      env
    );
  });

  it("price file matches CLAWQL_PLANS and does not charge model usage", () => {
    assertStripePricesMatchPlans();
    expect(STRIPE_PRICES.chargeModelUsage).toBe(false);
    expect(STRIPE_PRICES.plans.find((p) => p.id === "pro")?.monthlyAmountCents).toBe(2900);
    expect(STRIPE_PRICES.plans.find((p) => p.id === "team")?.seats).toBe(20);
  });

  it("sign-up checkout provision metadata maps team separately from pro", async () => {
    const { provisionOrgInputFromCheckoutSession } =
      await import("../provisioning/checkout-handoff.js");
    const handoff = provisionOrgInputFromCheckoutSession({
      id: "cs_team",
      customer: "cus_team",
      subscription: "sub_team",
      mode: "subscription",
      customer_email: "o@team.test",
      customer_details: null,
      metadata: {
        clawql_provision_org: "1",
        clawql_org_name: "Team Co",
        clawql_owner_email: "o@team.test",
        clawql_plan: "teams",
      },
    } as never);
    expect(handoff.ok).toBe(true);
    if (handoff.ok) expect(handoff.input.planId).toBe("team");
  });

  it("first invoice, upgrade, downgrade, seats, failed payment, recovery, cancel, refund", async () => {
    await processStripeWebhookEvent(
      event("evt_paid_1", "invoice.paid", clock.frozenTime, {
        id: "in_1",
        object: "invoice",
        amount_paid: 2900,
        customer: "cus_acme",
        subscription: "sub_acme",
        billing_reason: "subscription_create",
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("active");

    clock.frozenTime += 86400;
    await patchOrgBilling({ orgId: "acme", planId: "team" }, env);
    expect((await getOrg("acme", env))?.planId).toBe("team");

    clock.frozenTime += 86400;
    await patchOrgBilling({ orgId: "acme", planId: "pro" }, env);
    expect((await getOrg("acme", env))?.planId).toBe("pro");

    await patchOrgBilling({ orgId: "acme", seatLimit: 3 }, env);
    expect((await getOrg("acme", env))?.seatLimit).toBe(3);
    await patchOrgBilling({ orgId: "acme", seatLimit: 1 }, env);
    expect((await getOrg("acme", env))?.seatLimit).toBe(1);

    clock.frozenTime += 86400 * 30;
    await processStripeWebhookEvent(
      event("evt_fail_1", "invoice.payment_failed", clock.frozenTime, {
        id: "in_fail",
        object: "invoice",
        amount_due: 2900,
        customer: "cus_acme",
        subscription: "sub_acme",
        attempt_count: 1,
        next_payment_attempt: clock.frozenTime + 86400,
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("past_due");
    expect(billingAccessFromStatus("acme", "past_due").readOnly).toBe(false);
    expect(billingAccessFromStatus("acme", "past_due").warn).toBe(true);

    clock.frozenTime += 86400;
    await processStripeWebhookEvent(
      event("evt_fail_1", "invoice.payment_failed", clock.frozenTime, {
        id: "in_fail",
        object: "invoice",
        amount_due: 2900,
        customer: "cus_acme",
        subscription: "sub_acme",
        attempt_count: 2,
        next_payment_attempt: clock.frozenTime + 86400,
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("past_due");

    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_acme",
      customerId: "cus_acme",
      status: "unpaid",
      eventCreatedUnix: clock.frozenTime + 10,
      env,
    });
    expect(
      billingAccessFromStatus("acme", (await getOrg("acme", env))?.stripeSubscriptionStatus)
        .readOnly
    ).toBe(true);
    expect(billingAccessFromStatus("acme", "unpaid").allowExport).toBe(true);

    await processStripeWebhookEvent(
      event("evt_paid_recover", "invoice.paid", clock.frozenTime + 20, {
        id: "in_recover",
        object: "invoice",
        amount_paid: 2900,
        customer: "cus_acme",
        subscription: "sub_acme",
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("active");

    await processStripeWebhookEvent(
      event("evt_cancel", "customer.subscription.updated", clock.frozenTime + 30, {
        id: "sub_acme",
        object: "subscription",
        customer: "cus_acme",
        status: "canceled",
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("canceled");
    expect(await getOrg("acme", env)).toBeTruthy();

    await processStripeWebhookEvent(
      event("evt_refund", "charge.refunded", clock.frozenTime + 40, {
        id: "ch_1",
        object: "charge",
        customer: "cus_acme",
        refunded: true,
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.orgId).toBe("acme");
  });

  it("ignores an older subscription event after a newer one", async () => {
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_acme",
      customerId: "cus_acme",
      status: "unpaid",
      eventCreatedUnix: 200,
      env,
    });
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_acme",
      customerId: "cus_acme",
      status: "active",
      eventCreatedUnix: 100,
      env,
    });
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("unpaid");
  });

  it("automatic tax and extra card checks are requested on Checkout", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./stripe-billing-service.ts", import.meta.url), "utf8");
    expect(src).toContain("automatic_tax: { enabled: true }");
    expect(src).toContain('payment_method_collection: "always"');
    expect(src).toContain('payment_behavior: "default_incomplete"');
  });
});
