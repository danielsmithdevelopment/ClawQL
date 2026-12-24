/**
 * Launch billing lifecycle. Tests use made-up plans in stripe-prices.test.json.
 * Plan changes go through Stripe subscription events, never by setting the plan by hand.
 * When STRIPE_SECRET_KEY is sk_test_ and CLAWQL_STRIPE_TEST_CLOCKS=1, the same
 * life runs on a Stripe test clock.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, getOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { billingAccessFromOrg, loadOrgBillingAccess } from "../plans/org-billing-access.js";
import { paidCheckoutPlans, STRIPE_PRICES } from "../plans/stripe-prices.js";
import { processStripeWebhookEvent } from "./webhook.js";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import { listPaymentAuditEntries, resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { runCancelledOrgRetention } from "./cancelled-org-retention.js";
import type Stripe from "stripe";

const TEST_PRICE_FILE = fileURLToPath(new URL("../plans/stripe-prices.test.json", import.meta.url));

type Clock = { frozenTime: number };

function event(
  id: string,
  type: Stripe.Event.Type,
  created: number,
  object: Record<string, unknown>,
  previous?: Record<string, unknown>
): Stripe.Event {
  return {
    id,
    object: "event",
    type,
    created,
    data: { object, previous_attributes: previous },
  } as unknown as Stripe.Event;
}

function subscriptionObject(input: {
  status: string;
  priceId: string;
  periodEnd: number;
  cancelAtPeriodEnd?: boolean;
}): Record<string, unknown> {
  return {
    id: "sub_acme",
    object: "subscription",
    customer: "cus_acme",
    status: input.status,
    cancel_at_period_end: input.cancelAtPeriodEnd === true,
    current_period_end: input.periodEnd,
    items: {
      data: [{ price: { id: input.priceId } }],
    },
  };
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
      CLAWQL_HOSTED_MODE: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_PRICE_FILE = TEST_PRICE_FILE;
    await resetOrgCreditsForTests(env);
    await resetPaymentAuditStoreForTests(env);
    resetPaymentsEffectRuntimeForTests();
    clock = { frozenTime: 1_700_000_000 };
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "admin",
        billingAdminEmail: "admin@acme.test",
        stripeCustomerId: "cus_acme",
        stripeSubscriptionId: "sub_acme",
      },
      env
    );
  });

  it("production price file has no paid plans and does not charge model usage", async () => {
    const { loadStripePrices } = await import("../plans/stripe-prices.js");
    const production = loadStripePrices({});
    expect(production.plans.filter((p) => p.checkout)).toEqual([]);
    expect(production.topUps).toEqual([]);
    expect(production.chargeModelUsage).toBe(false);
    expect(paidCheckoutPlans(production)).toEqual([]);
  });

  it("maps the Stripe price id to the plan on subscription events", async () => {
    await processStripeWebhookEvent(
      event(
        "evt_created",
        "customer.subscription.created",
        clock.frozenTime,
        subscriptionObject({
          status: "active",
          priceId: "price_clock_small",
          periodEnd: clock.frozenTime + 30 * 86400,
        })
      ),
      { env }
    );
    expect((await getOrg("acme", env))?.planId).toBe("clock-small");
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("active");
  });

  it("changes plans only through subscription events", async () => {
    const periodEnd = clock.frozenTime + 30 * 86400;
    await processStripeWebhookEvent(
      event(
        "evt_small",
        "customer.subscription.created",
        clock.frozenTime,
        subscriptionObject({
          status: "active",
          priceId: "price_clock_small",
          periodEnd,
        })
      ),
      { env }
    );
    clock.frozenTime += 86400;
    await processStripeWebhookEvent(
      event(
        "evt_upgrade",
        "customer.subscription.updated",
        clock.frozenTime,
        subscriptionObject({
          status: "active",
          priceId: "price_clock_large",
          periodEnd,
        })
      ),
      { env }
    );
    expect((await getOrg("acme", env))?.planId).toBe("clock-large");
    clock.frozenTime += 86400;
    await processStripeWebhookEvent(
      event(
        "evt_downgrade",
        "customer.subscription.updated",
        clock.frozenTime,
        subscriptionObject({
          status: "active",
          priceId: "price_clock_small",
          periodEnd,
        })
      ),
      { env }
    );
    expect((await getOrg("acme", env))?.planId).toBe("clock-small");
  });

  it("does not let invoice.payment_failed overwrite unpaid with past_due", async () => {
    const periodEnd = clock.frozenTime + 30 * 86400;
    await processStripeWebhookEvent(
      event(
        "evt_unpaid",
        "customer.subscription.updated",
        clock.frozenTime,
        subscriptionObject({
          status: "unpaid",
          priceId: "price_clock_small",
          periodEnd,
        })
      ),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("unpaid");

    await processStripeWebhookEvent(
      event("evt_fail_late", "invoice.payment_failed", clock.frozenTime + 5, {
        id: "in_fail",
        object: "invoice",
        amount_due: 111,
        customer: "cus_acme",
        subscription: "sub_acme",
        attempt_count: 3,
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("unpaid");
  });

  it("invoice.paid does not set subscription status", async () => {
    await processStripeWebhookEvent(
      event("evt_paid_only", "invoice.paid", clock.frozenTime, {
        id: "in_1",
        object: "invoice",
        amount_paid: 111,
        customer: "cus_acme",
        subscription: "sub_acme",
      }),
      { env }
    );
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBeUndefined();
  });

  it("handles customer.subscription.deleted and starts the 90-day read-only window", async () => {
    const periodEnd = clock.frozenTime;
    await processStripeWebhookEvent(
      event(
        "evt_active",
        "customer.subscription.created",
        clock.frozenTime - 10,
        subscriptionObject({
          status: "active",
          priceId: "price_clock_small",
          periodEnd: periodEnd + 86400,
        })
      ),
      { env }
    );
    await processStripeWebhookEvent(
      event(
        "evt_deleted",
        "customer.subscription.deleted",
        clock.frozenTime,
        subscriptionObject({
          status: "canceled",
          priceId: "price_clock_small",
          periodEnd,
        })
      ),
      { env }
    );
    const org = await getOrg("acme", env);
    expect(org?.stripeSubscriptionStatus).toBe("canceled");
    const access = billingAccessFromOrg({
      orgId: "acme",
      planId: org?.planId ?? null,
      stripeSubscriptionStatus: org?.stripeSubscriptionStatus,
      stripeCurrentPeriodEnd: org?.stripeCurrentPeriodEnd,
      nowUnix: periodEnd + 10,
      hosted: true,
    });
    expect(access.readOnly).toBe(true);
    expect(access.allowExport).toBe(true);
    expect(access.deletionAtUnix).toBe(periodEnd + 90 * 86400);
  });

  it("paying again on day 89 restores the org through a subscription event", async () => {
    const periodEnd = clock.frozenTime;
    await processStripeWebhookEvent(
      event(
        "evt_del",
        "customer.subscription.deleted",
        periodEnd,
        subscriptionObject({
          status: "canceled",
          priceId: "price_clock_small",
          periodEnd,
        })
      ),
      { env }
    );
    const day89 = periodEnd + 89 * 86400;
    await processStripeWebhookEvent(
      event(
        "evt_restore",
        "customer.subscription.created",
        day89,
        subscriptionObject({
          status: "active",
          priceId: "price_clock_small",
          periodEnd: day89 + 30 * 86400,
        })
      ),
      { env }
    );
    const access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(day89),
    });
    expect(access.readOnly).toBe(false);
    expect((await getOrg("acme", env))?.stripeSubscriptionStatus).toBe("active");
  });

  it("records refunds as refunds, not STRIPE_INVOICE_PAID", async () => {
    await processStripeWebhookEvent(
      event("evt_refund", "charge.refunded", clock.frozenTime, {
        id: "ch_1",
        object: "charge",
        customer: "cus_acme",
        refunded: true,
        amount_refunded: 111,
      }),
      { env }
    );
    const entries = await listPaymentAuditEntries(20, env);
    expect(entries.some((e) => e.action === "STRIPE_REFUND")).toBe(true);
    expect(
      entries.some((e) => e.action === "STRIPE_INVOICE_PAID" && /refund/i.test(e.summary))
    ).toBe(false);
  });

  it("sends day 1, 60 and 83 reminders and does not delete before T35", async () => {
    const periodEnd = clock.frozenTime;
    await processStripeWebhookEvent(
      event(
        "evt_del_ret",
        "customer.subscription.deleted",
        periodEnd,
        subscriptionObject({
          status: "canceled",
          priceId: "price_clock_small",
          periodEnd,
        })
      ),
      { env }
    );
    const sent: number[] = [];
    await runCancelledOrgRetention({
      env,
      nowUnix: periodEnd + 1 * 86400,
      sendEmail: async () => {
        sent.push(1);
        return { ok: true };
      },
    });
    await runCancelledOrgRetention({
      env,
      nowUnix: periodEnd + 60 * 86400,
      sendEmail: async () => {
        sent.push(60);
        return { ok: true };
      },
    });
    await runCancelledOrgRetention({
      env,
      nowUnix: periodEnd + 83 * 86400,
      sendEmail: async () => {
        sent.push(83);
        return { ok: true };
      },
    });
    expect(sent).toEqual([1, 60, 83]);
    const after = await runCancelledOrgRetention({
      env,
      nowUnix: periodEnd + 90 * 86400,
      sendEmail: async () => ({ ok: true }),
    });
    expect(after.deletedOrgIds).toEqual([]);
    expect(await getOrg("acme", env)).toBeTruthy();
  });

  it("does not delete when the day 83 reminder could not be sent", async () => {
    const periodEnd = clock.frozenTime;
    await processStripeWebhookEvent(
      event(
        "evt_del_fail",
        "customer.subscription.deleted",
        periodEnd,
        subscriptionObject({
          status: "canceled",
          priceId: "price_clock_small",
          periodEnd,
        })
      ),
      { env }
    );
    await runCancelledOrgRetention({
      env,
      nowUnix: periodEnd + 83 * 86400,
      sendEmail: async () => ({ ok: false, error: "smtp down" }),
    });
    const result = await runCancelledOrgRetention({
      env,
      nowUnix: periodEnd + 90 * 86400,
      sendEmail: async () => ({ ok: true }),
    });
    expect(result.deletedOrgIds).toEqual([]);
    expect(result.alerts.some((a) => /day 83/i.test(a))).toBe(true);
    expect(await getOrg("acme", env)).toBeTruthy();
  });

  it("a hosted org with no plan is refused", async () => {
    await createOrg({ orgId: "orphan", billingAdminTenantId: "admin" }, env);
    const access = await loadOrgBillingAccess("orphan", env);
    expect(access.refused).toBe(true);
  });

  it("the internal plan cannot be chosen by a customer checkout", async () => {
    const { customerMayChoosePlan } = await import("../plans/stripe-prices.js");
    expect(customerMayChoosePlan("internal")).toBe(false);
    expect(customerMayChoosePlan("clock-small")).toBe(true);
  });

  it("ignores an older subscription event after a newer one", async () => {
    await processStripeWebhookEvent(
      event(
        "evt_new",
        "customer.subscription.updated",
        200,
        subscriptionObject({
          status: "unpaid",
          priceId: "price_clock_small",
          periodEnd: 300,
        })
      ),
      { env }
    );
    await processStripeWebhookEvent(
      event(
        "evt_old",
        "customer.subscription.updated",
        100,
        subscriptionObject({
          status: "active",
          priceId: "price_clock_large",
          periodEnd: 300,
        })
      ),
      { env }
    );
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

describe("Stripe test clocks", () => {
  const key = process.env.STRIPE_SECRET_KEY?.trim() ?? "";
  const enabled = process.env.CLAWQL_STRIPE_TEST_CLOCKS === "1" && key.startsWith("sk_test_");

  it.skipIf(!enabled)(
    "runs sign-up through deletion on a Stripe test clock with made-up prices",
    async () => {
      const { runStripeTestClockLifecycle } = await import("./stripe-test-clock-lifecycle.js");
      const result = await runStripeTestClockLifecycle({
        secretKey: key,
        priceFile: TEST_PRICE_FILE,
      });
      expect(result.ok).toBe(true);
    },
    180_000
  );
});
