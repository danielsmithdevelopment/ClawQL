import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createOrg,
  getOrg,
  listOrgs,
  patchOrgBilling,
  resetOrgCreditsForTests,
} from "../credits/org.js";
import { loadOrgBillingAccess } from "../plans/org-billing-access.js";
import {
  applyStripeSubscriptionBilling,
  isVerifiedSubscriptionReplacement,
  periodEndFromSubscription,
} from "./apply-subscription-billing.js";
import { runCancelledOrgRetention } from "./cancelled-org-retention.js";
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
    await patchOrgBilling({ orgId: "paying", stripeSubscriptionStatus: "active" }, env);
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

  it("ignores late past_due then cancel on an old subscription while a different subscription is current", async () => {
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_old",
      customerId: "cus_paying",
      status: "past_due",
      priceId: "price_clock_small",
      currentPeriodEnd: 500,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: 600,
      orgIdHint: "paying",
      metadata: { clawql_org_id: "paying" },
      env,
    });
    let org = await getOrg("paying", env);
    expect(org?.stripeSubscriptionId).toBe("sub_paying");
    expect(org?.stripeSubscriptionStatus).toBe("active");

    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_old",
      customerId: "cus_paying",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: 700,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: 800,
      orgIdHint: "paying",
      metadata: { clawql_org_id: "paying" },
      env,
    });
    org = await getOrg("paying", env);
    expect(org?.stripeSubscriptionId).toBe("sub_paying");
    expect(org?.stripeSubscriptionStatus).toBe("active");
    const access = await loadOrgBillingAccess("paying", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: "900",
    });
    expect(access.readOnly).toBe(false);
  });

  it("ignores a late cancel for an old subscription id even when clawql_org_id matches", async () => {
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_old",
      customerId: "cus_paying",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: 100,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: 200,
      orgIdHint: "paying",
      metadata: { clawql_org_id: "paying" },
      env,
    });
    const org = await getOrg("paying", env);
    expect(org?.stripeSubscriptionStatus).toBe("active");
    expect(org?.stripeSubscriptionId).toBe("sub_paying");
    const access = await loadOrgBillingAccess("paying", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: "300",
    });
    expect(access.readOnly).toBe(false);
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

  it("starts the 90-day window at ended_at when a canceled subscription is deleted", async () => {
    const endedAt = 1_750_000_000;
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: endedAt,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: endedAt,
      env,
    });
    const access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(endedAt + 10),
    });
    expect(access.readOnly).toBe(true);
    expect(access.deletionAtUnix).toBe(endedAt + 90 * 86400);
  });

  it("keeps the 90-day read-only window anchor when unpaid becomes canceled", async () => {
    const day0 = 1_700_000_000;
    const day21 = day0 + 21 * 86400;
    const day50 = day0 + 50 * 86400;
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "unpaid",
      priceId: "price_clock_small",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: day21,
      env,
    });
    let access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(day21 + 10),
    });
    expect(access.deletionAtUnix).toBe(day21 + 90 * 86400);
    expect((await getOrg("acme", env))?.billingReadOnlySinceUnix).toBe(day21);

    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: day50,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: day50,
      env,
    });
    access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(day50 + 10),
    });
    expect(access.deletionAtUnix).toBe(day21 + 90 * 86400);
    expect(access.deletionAtUnix).not.toBe(day50 + 90 * 86400);
    expect((await getOrg("acme", env))?.billingReadOnlySinceUnix).toBe(day21);
  });

  it("sends day 1, 60, and 83 reminders from the unpaid read-only anchor after later cancel", async () => {
    const day0 = 1_700_000_000;
    const day21 = day0 + 21 * 86400;
    const day50 = day0 + 50 * 86400;
    await patchOrgBilling({ orgId: "acme", billingAdminEmail: "admin@acme.test" }, env);
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "unpaid",
      priceId: "price_clock_small",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: day21,
      env,
    });
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "canceled",
      priceId: "price_clock_small",
      currentPeriodEnd: day50,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: day50,
      env,
    });
    const sent: number[] = [];
    await runCancelledOrgRetention({
      env,
      nowUnix: day21 + 1 * 86400,
      sendEmail: async () => {
        sent.push(1);
        return { ok: true };
      },
    });
    await runCancelledOrgRetention({
      env,
      nowUnix: day21 + 60 * 86400,
      sendEmail: async () => {
        sent.push(60);
        return { ok: true };
      },
    });
    await runCancelledOrgRetention({
      env,
      nowUnix: day21 + 83 * 86400,
      sendEmail: async () => {
        sent.push(83);
        return { ok: true };
      },
    });
    expect(sent).toEqual([1, 60, 83]);
  });

  it("clears billingReadOnlySinceUnix when the customer pays again after unpaid", async () => {
    const day21 = 1_700_000_000 + 21 * 86400;
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "unpaid",
      priceId: "price_clock_small",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: day21,
      env,
    });
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "active",
      priceId: "price_clock_small",
      currentPeriodEnd: day21 + 30 * 86400,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: day21 + 5 * 86400,
      env,
    });
    const org = await getOrg("acme", env);
    expect(org?.billingReadOnlySinceUnix).toBeUndefined();
    const access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(day21 + 10),
    });
    expect(access.readOnly).toBe(false);
  });

  it("starts the 90-day window at ended_at on the first unpaid event even when the event is later", async () => {
    const endedAt = 1_770_000_000;
    const eventTime = 1_770_259_200;
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "unpaid",
      priceId: "price_clock_small",
      currentPeriodEnd: endedAt,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: eventTime,
      env,
    });
    const access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(eventTime + 10),
    });
    expect(access.deletionAtUnix).toBe(endedAt + 90 * 86400);
    expect(access.deletionAtUnix).not.toBe(eventTime + 90 * 86400);
  });

  it("starts the 90-day window when unpaid yearly renewal omits ended_at", async () => {
    const unpaidSince = 1_760_000_000;
    const yearlyPeriodEnd = unpaidSince + 365 * 86400;
    await applyStripeSubscriptionBilling({
      subscriptionId: "sub_current",
      customerId: "cus_acme",
      status: "unpaid",
      priceId: "price_clock_small",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      eventCreatedUnix: unpaidSince,
      env,
    });
    const org = await getOrg("acme", env);
    expect(org?.billingReadOnlySinceUnix).toBe(unpaidSince);
    expect(org?.stripeCurrentPeriodEnd).toBe(unpaidSince);
    expect(
      periodEndFromSubscription({
        status: "unpaid",
        current_period_end: yearlyPeriodEnd,
      })
    ).toBeNull();
    const access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(unpaidSince + 10),
    });
    expect(access.readOnly).toBe(true);
    expect(access.deletionAtUnix).toBe(unpaidSince + 90 * 86400);
    expect(access.deletionAtUnix).toBeLessThan(yearlyPeriodEnd + 90 * 86400);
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
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_PRICE_FILE = TEST_PRICE_FILE;
    await resetOrgCreditsForTests(env);
    resetPaymentsEffectRuntimeForTests();
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "admin",
        billingAdminEmail: "admin@acme.test",
        stripeCustomerId: "cus_acme",
        stripeSubscriptionId: "sub_old",
        planId: "clock-small",
      },
      env
    );
    await patchOrgBilling(
      {
        orgId: "acme",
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
            clawql_user_id: "admin",
          },
        },
      },
    } as unknown as Stripe.Event;
  }

  async function expectReturningCustomerKeptOneOrg(newSub: string): Promise<void> {
    const orgs = await listOrgs(env);
    expect(orgs).toHaveLength(1);
    const org = await getOrg("acme", env);
    expect(org?.stripeSubscriptionId).toBe(newSub);
    expect(org?.stripeSubscriptionStatus).toBe("active");
    const access = await loadOrgBillingAccess("acme", {
      ...env,
      CLAWQL_BILLING_NOW_UNIX: String(periodEnd + 10),
    });
    expect(access.readOnly).toBe(false);
    expect(access.refused).toBe(false);
    expect(orgs.filter((row) => row.stripeSubscriptionId === newSub)).toHaveLength(1);
    expect(orgs.some((row) => row.orgId !== "acme" && row.stripeSubscriptionId === newSub)).toBe(
      false
    );
  }

  it("restores access when subscription.created arrives before checkout.session.completed", async () => {
    const newSub = "sub_repay_a";
    await processStripeWebhookEvent(subscriptionCreated(newSub, periodEnd + 1), { env });
    await processStripeWebhookEvent(checkoutCompleted("a", periodEnd + 2, newSub), { env });
    await expectReturningCustomerKeptOneOrg(newSub);
  });

  it("restores access when checkout.session.completed arrives before subscription.created", async () => {
    const newSub = "sub_repay_b";
    await processStripeWebhookEvent(checkoutCompleted("b", periodEnd + 3, newSub), { env });
    await processStripeWebhookEvent(subscriptionCreated(newSub, periodEnd + 4), { env });
    await expectReturningCustomerKeptOneOrg(newSub);
  });

  it("does not attach a stranger checkout to an existing org named in metadata", async () => {
    const before = await listOrgs(env);
    await processStripeWebhookEvent(
      {
        id: "evt_cs_stranger",
        object: "event",
        type: "checkout.session.completed",
        created: periodEnd + 5,
        data: {
          object: {
            id: "cs_stranger",
            object: "checkout.session",
            mode: "subscription",
            payment_status: "paid",
            customer: "cus_stranger",
            subscription: "sub_stranger",
            metadata: {
              clawql_provision_org: "1",
              clawql_org_id: "acme",
              clawql_plan: "clock-small",
              clawql_owner_email: "stranger@evil.test",
              clawql_org_name: "Acme",
              clawql_user_id: "usr_stranger",
            },
          },
        },
      } as unknown as Stripe.Event,
      { env }
    );
    const real = await getOrg("acme", env);
    expect(real?.stripeCustomerId).toBe("cus_acme");
    expect(real?.stripeSubscriptionId).toBe("sub_old");
    const after = await listOrgs(env);
    expect(after.length).toBe(before.length + 1);
    expect(
      after.some((row) => row.orgId !== "acme" && row.stripeCustomerId === "cus_stranger")
    ).toBe(true);
  });
});
