/**
 * What a paying org sees and may do, from signed Stripe events and a local Stripe server
 * through to the console routes. Plans come from the made-up test price file.
 */
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import {
  createOrg,
  getOrg,
  listPaymentAuditEntries,
  verifyAndProcessStripeWebhook,
} from "clawql-payments";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ManagedUsageSnapshot } from "@/lib/managed/live/usage";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  mintAccessTokenJwt,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_wire_billing";
const CUSTOMER = "cus_wire_billing";
const SUBSCRIPTION = "sub_wire_billing";
const WEBHOOK_SECRET = "whsec_wire_billing";
const PRICE_FILE = join(
  process.cwd(),
  "../../packages/clawql-payments/src/plans/stripe-prices.test.json"
);
const DAY = 86_400;
const unixNow = () => Math.floor(Date.now() / 1000);
const usDate = (unix: number) =>
  new Date(unix * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

type StripeObject = Record<string, unknown>;

/** Stripe's API for the few objects the console reads. Lists only return the customer asked for. */
function startStripe() {
  const state = {
    requests: [] as string[],
    subscription: null as StripeObject | null,
    card: null as { brand: string; last4: string } | null,
    invoices: [] as StripeObject[],
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://stripe.test");
    state.requests.push(`${req.method} ${url.pathname}`);
    const customer = url.searchParams.get("customer");
    const mine = <T extends StripeObject>(rows: readonly T[]) =>
      customer ? rows.filter((row) => row.customer === customer) : rows;
    const body =
      url.pathname === "/v1/invoices"
        ? { data: mine(state.invoices) }
        : url.pathname === `/v1/subscriptions/${SUBSCRIPTION}`
          ? state.subscription
          : url.pathname === `/v1/customers/${CUSTOMER}`
            ? {
                id: CUSTOMER,
                invoice_settings: {
                  default_payment_method: state.card ? { card: state.card } : null,
                },
              }
            : url.pathname === "/v1/billing_portal/sessions"
              ? { id: "bps_1", url: "https://billing.stripe.test/session/bps_1" }
              : null;
    res.setHeader("content-type", "application/json");
    res.statusCode = body ? 200 : 404;
    res.end(JSON.stringify(body ?? { error: { message: "not found" } }));
  });
  return { server, state };
}

describe("an org's plan, payment and limits", () => {
  const savedEnv = { ...process.env };
  let stub: SupabaseStub;
  let stripe: ReturnType<typeof startStripe>;
  let events = 0;

  beforeEach(async () => {
    stub = await startSupabaseStub();
    stripe = startStripe();
    await new Promise<void>((resolve) => stripe.server.listen(0, "127.0.0.1", resolve));
    applyManagedEnv({
      home: await makeClawqlHome("clawql-billing-wire-"),
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CREDITS_ENABLED: "1",
        CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
        CLAWQL_PRICE_FILE: PRICE_FILE,
        STRIPE_SECRET_KEY: "sk_test_wire_billing",
        STRIPE_API_BASE: `http://127.0.0.1:${(stripe.server.address() as AddressInfo).port}`,
      },
    });
    await createOrg({
      orgId: ORG,
      billingAdminTenantId: "wire-admin",
      billingAdminEmail: "wire-admin@example.test",
      stripeCustomerId: CUSTOMER,
      stripeSubscriptionId: SUBSCRIPTION,
    });
  });

  afterEach(async () => {
    stripe.server.closeAllConnections();
    await new Promise<void>((resolve) => stripe.server.close(() => resolve()));
    await stub.close();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  async function signIn(
    userId: string,
    role: "Billing admin" | "Member",
    orgId = ORG
  ): Promise<string> {
    const token = mintAccessTokenJwt({ sub: userId, auth_time: unixNow() });
    const email = `${userId}@example.test`;
    stub.users.set(token, {
      id: userId,
      email,
      app_metadata: { role, org_id: orgId, org_name: orgId },
    });
    await ensureInternalWireMember({
      orgId,
      userId,
      email,
      orgRole: role === "Billing admin" ? "billing_admin" : "member",
    });
    return token;
  }

  function request(token: string, path: string, body?: unknown): Request {
    return new Request(`http://127.0.0.1:3040${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        host: "127.0.0.1:3040",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function usageOf(token: string): Promise<ManagedUsageSnapshot> {
    const { GET } = await import("../usage/route");
    const res = await GET(request(token, "/api/managed/usage"));
    expect(res.status).toBe(200);
    return ((await res.json()) as { usage: ManagedUsageSnapshot }).usage;
  }

  async function seatsOf(token: string) {
    const { GET } = await import("../team/route");
    const res = await GET(request(token, "/api/managed/team"));
    expect(res.status).toBe(200);
    return (await res.json()).seats as { used: number; pendingInvites: number; limit: number };
  }

  async function invite(token: string, name: string) {
    const { POST } = await import("../team/route");
    return POST(
      request(token, "/api/managed/team", {
        email: `${name}@example.test`,
        name,
        role: "Member",
        acceptCanApprove: true,
        acceptSecurityKeys: true,
        acceptAuditRecorded: true,
        sendEmail: false,
      })
    );
  }

  /** Deliver an event as Stripe does: the raw JSON and a signature over it. */
  async function deliver(type: string, object: StripeObject, created = unixNow(), id?: string) {
    const event = {
      id: id ?? `evt_wire_${++events}`,
      object: "event",
      type,
      created,
      data: { object },
    };
    const payload = JSON.stringify(event);
    const t = unixNow();
    const v1 = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${payload}`).digest("hex");
    return verifyAndProcessStripeWebhook({
      payload,
      signature: `t=${t},v1=${v1}`,
      secret: WEBHOOK_SECRET,
      env: process.env,
    });
  }

  function subscription(input: {
    readonly price: "price_clock_small" | "price_clock_large";
    readonly status?: string;
    readonly periodEnd?: number;
    readonly quantity?: number;
    readonly cancelAtPeriodEnd?: boolean;
  }): StripeObject {
    return {
      id: SUBSCRIPTION,
      object: "subscription",
      customer: CUSTOMER,
      status: input.status ?? "active",
      cancel_at_period_end: input.cancelAtPeriodEnd === true,
      current_period_end: input.periodEnd ?? unixNow() + 20 * DAY,
      items: {
        data: [
          {
            quantity: input.quantity ?? 1,
            price: { id: input.price, recurring: { interval: "month" } },
          },
        ],
      },
    };
  }

  /** Stripe has the subscription, and its event reached us. */
  async function subscribe(object: StripeObject, created?: number): Promise<void> {
    stripe.state.subscription = object;
    await deliver("customer.subscription.updated", object, created);
  }

  it("BILL-01, BILL-02, BILL-03: shows the plan, renewal date, seats, card and invoices Stripe has", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    const periodEnd = unixNow() + 20 * DAY;
    await subscribe(subscription({ price: "price_clock_large", periodEnd, quantity: 4 }));
    stripe.state.card = { brand: "visa", last4: "1881" };
    const invoice = (id: string, customer: string, cents: number): StripeObject => ({
      id,
      customer,
      status: "paid",
      amount_due: cents,
      amount_paid: cents,
      currency: "usd",
      period_end: 1_790_000_000,
      hosted_invoice_url: `https://invoice.stripe.test/${id}`,
      lines: { data: [{ description: "Clock Large", quantity: 1 }] },
    });
    stripe.state.invoices = [
      invoice("in_mine_2", CUSTOMER, 222),
      invoice("in_mine_1", CUSTOMER, 111),
      invoice("in_theirs", "cus_somebody_else", 999),
    ];

    const { plan, payment } = await usageOf(ana);
    expect(plan.planName).toBe("Clock Large");
    expect(plan.renews).toBe(`Billed monthly, renews ${usDate(periodEnd)}`);
    expect(plan.members).toMatch(/of 4 seats used$/);
    expect(payment.card).toBe("Visa ending in 1881");
    expect(plan.invoices.map((row) => [row.amount, row.status, row.extra])).toEqual([
      ["$2.22", "Paid", "https://invoice.stripe.test/in_mine_2"],
      ["$1.11", "Paid", "https://invoice.stripe.test/in_mine_1"],
    ]);
  });

  it("BILL-01, BILL-02, BILL-03: an org Stripe does not know has empty states, and Stripe is not asked", async () => {
    await createOrg({
      orgId: "org_wire_billing_unknown",
      billingAdminTenantId: "wire-admin",
      billingAdminEmail: "wire-admin@example.test",
      planId: "internal",
    });
    const ana = await signIn("user-bill-ana", "Billing admin", "org_wire_billing_unknown");
    stripe.state.card = { brand: "visa", last4: "1881" };
    stripe.state.invoices = [{ id: "in_theirs", customer: "cus_somebody_else", status: "paid" }];

    const { plan, payment } = await usageOf(ana);
    expect(plan.invoices).toEqual([]);
    expect(payment.card).not.toMatch(/\d{4}/);
    expect(plan.renews).not.toMatch(/renews/);
    expect(stripe.state.requests).toEqual([]);
  });

  it("BILL-04, BILL-14, BILL-20: the seat limit follows an upgrade and a downgrade, and one more invite is refused", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    const base = unixNow() - 100;
    await subscribe(subscription({ price: "price_clock_small" }), base);
    // The org's first admin and Ana already use both seats.
    expect(await seatsOf(ana)).toMatchObject({ used: 2, limit: 2 });
    const refused = await invite(ana, "carl");
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe("seat_limit");

    await subscribe(subscription({ price: "price_clock_large" }), base + 10);
    expect(await seatsOf(ana)).toMatchObject({ used: 2, limit: 4 });
    expect((await usageOf(ana)).plan.planName).toBe("Clock Large");
    expect((await invite(ana, "carl")).status).toBe(200);
    expect((await invite(ana, "dana")).status).toBe(200);
    expect((await (await invite(ana, "eve")).json()).error).toBe("seat_limit");

    // A downgrade below the people already there keeps them and refuses more.
    await subscribe(subscription({ price: "price_clock_small" }), base + 20);
    expect(await seatsOf(ana)).toMatchObject({ used: 2, pendingInvites: 2, limit: 2 });
    expect((await (await invite(ana, "eve")).json()).error).toBe("seat_limit");
  });

  it("BILL-16: events that repeat or arrive out of order leave the newest plan and its seats", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    const base = unixNow() - 100;
    const small = subscription({ price: "price_clock_small" });
    const large = subscription({ price: "price_clock_large" });
    await subscribe(small, base);
    await deliver("customer.subscription.updated", large, base + 20, "evt_upgrade");
    await deliver("customer.subscription.updated", small, base + 10, "evt_late");
    await deliver("customer.subscription.updated", large, base + 20, "evt_upgrade");
    await deliver("customer.subscription.updated", small, base + 10, "evt_late");

    expect(await getOrg(ORG)).toMatchObject({
      planId: "clock-large",
      stripeSubscriptionStatus: "active",
    });
    expect((await seatsOf(ana)).limit).toBe(4);
  });

  it("BILL-05, BILL-15: a declined card warns first, then the org is read-only and can still stop, leave and export", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    const base = unixNow() - 100;
    const save = async () => {
      const { POST } = await import("../usage/route");
      return POST(request(ana, "/api/managed/usage", { action: "save_limits", monthBudget: 10 }));
    };
    await subscribe(subscription({ price: "price_clock_small" }), base);
    expect((await usageOf(ana)).payment.billingAlert).toBeNull();

    await subscribe(subscription({ price: "price_clock_small", status: "past_due" }), base + 10);
    expect((await usageOf(ana)).payment.billingAlert).toBe(
      "Payment failed at renewal. Stripe is retrying. Update the card in the billing portal."
    );
    expect((await save()).status).toBe(200);

    await subscribe(subscription({ price: "price_clock_small", status: "unpaid" }), base + 20);
    expect((await usageOf(ana)).payment.billingAlert).toMatch(/read-only until payment/);
    const refused = await save();
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ code: "billing_unpaid", export: "/org/export" });

    const { POST: portal } = await import("./portal/route");
    const opened = await portal(request(ana, "/api/managed/billing/portal", {}));
    expect(opened.status).toBe(200);
    expect((await opened.json()).url).toBe("https://billing.stripe.test/session/bps_1");
    const { POST: team } = await import("../team/route");
    await signIn("user-bill-max", "Member");
    const removed = await team(
      request(ana, "/api/managed/team", { action: "remove", memberTenantId: "user-bill-max" })
    );
    expect(removed.status, await removed.clone().text()).toBe(200);
    const { POST: keys } = await import("../keys/route");
    expect(
      (await keys(request(ana, "/api/managed/keys", { action: "revoke", id: "key_none" }))).status
    ).not.toBe(402);
    expect((await keys(request(ana, "/api/managed/keys", { name: "new" }))).status).toBe(402);

    // Paying again lifts it.
    await subscribe(subscription({ price: "price_clock_small" }), base + 30);
    expect((await usageOf(ana)).payment.billingAlert).toBeNull();
    expect((await save()).status).toBe(200);
  });

  it("BILL-06: a cancelled plan says when access ends", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    const periodEnd = unixNow() + 9 * DAY;
    await subscribe(
      subscription({ price: "price_clock_small", periodEnd, cancelAtPeriodEnd: true })
    );
    expect((await usageOf(ana)).plan.renews).toBe(
      `Cancelled. Access lasts until ${usDate(periodEnd)}`
    );
  });

  it("BILL-08: saving the monthly budget is audited once with who did it, and is shown against the forecast", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    await subscribe(subscription({ price: "price_clock_small" }));
    const { POST } = await import("../usage/route");
    const saved = await POST(
      request(ana, "/api/managed/usage", { action: "save_limits", monthBudget: 750 })
    );
    expect(saved.status).toBe(200);

    const usage = await usageOf(ana);
    expect(usage.monthBudget).toBe(750);
    expect(usage.payment.monthlyBudget).toBe(750);
    expect(usage.forecast).toBe(0);

    const { GET: audit } = await import("../audit/route");
    const body = (await (await audit(request(ana, "/api/managed/audit"))).json()) as {
      entries: { action: string; actor: string; outcome: string }[];
    };
    const entries = body.entries.filter(
      (row) => row.action === "billing.limits" && row.outcome.includes("$750")
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.actor).toContain("user-bill-ana");
  });

  it("BILL-10: a member can read usage, and cannot change the budget or open the billing portal", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    const max = await signIn("user-bill-max", "Member");
    await subscribe(subscription({ price: "price_clock_small" }));

    expect((await usageOf(max)).plan.planName).toBe("Clock Small");
    const { POST: usage } = await import("../usage/route");
    const { POST: portal } = await import("./portal/route");
    const budget = { action: "save_limits", monthBudget: 1 };
    const before = (await usageOf(ana)).monthBudget;
    expect((await usage(request(max, "/api/managed/usage", budget))).status).toBe(403);
    expect((await usageOf(ana)).monthBudget).toBe(before);
    expect((await portal(request(max, "/api/managed/billing/portal", {}))).status).toBe(403);
    expect(stripe.state.requests).not.toContain("POST /v1/billing_portal/sessions");
  });

  it("BILL-12: a refund is recorded and changes nothing for the org", async () => {
    const ana = await signIn("user-bill-ana", "Billing admin");
    await subscribe(subscription({ price: "price_clock_small" }));
    const before = await getOrg(ORG);
    const seats = await seatsOf(ana);

    await deliver("charge.refunded", {
      id: "ch_refunded",
      customer: CUSTOMER,
      amount: 111,
      amount_refunded: 111,
      metadata: { tenant_id: ORG },
    });

    const refunds = (await listPaymentAuditEntries()).filter((entry) =>
      JSON.stringify(entry).includes("ch_refunded")
    );
    expect(refunds).toHaveLength(1);
    expect(JSON.stringify(refunds[0])).toMatch(/refund/i);
    expect(await getOrg(ORG)).toEqual(before);
    expect(await seatsOf(ana)).toEqual(seats);
    expect((await usageOf(ana)).payment.billingAlert).toBeNull();
  });

  it.each([
    { plan: undefined, code: "billing_no_plan" },
    { plan: "made-up", code: "billing_no_plan" },
    // In the price file, but Stripe never said it was paid.
    { plan: "clock-small", code: "billing_unpaid" },
  ])("BILL-19: an org on plan $plan that never paid cannot make a key", async ({ plan, code }) => {
    const orgId = "org_wire_billing_free";
    await createOrg({
      orgId,
      billingAdminTenantId: "wire-admin",
      billingAdminEmail: "wire-admin@example.test",
      planId: plan,
    });
    const ana = await signIn("user-bill-ana", "Billing admin", orgId);
    const { POST: keys } = await import("../keys/route");
    const refused = await keys(request(ana, "/api/managed/keys", { name: "free" }));
    expect(refused.status).toBe(402);
    expect((await refused.json()).code).toBe(code);
  });
});
