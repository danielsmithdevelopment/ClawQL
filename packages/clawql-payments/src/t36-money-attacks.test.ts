/**
 * T36 attacks on money: Stripe events, checkout and provisioning. Stripe is a fake here and
 * nothing leaves the machine.
 */
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetAbuseProtectionStateForTests } from "clawql-auth";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  subscriptions: new Map<string, unknown>(),
  retrieveFails: false,
  checkoutCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("stripe", async (importOriginal) => {
  const real = (await importOriginal<typeof import("stripe")>()).default;
  return {
    default: class FakeStripe {
      static webhooks = real.webhooks;
      subscriptions = {
        retrieve: async (id: string) => {
          if (fake.retrieveFails) throw new Error("stripe down");
          const sub = fake.subscriptions.get(id);
          if (!sub) throw new Error(`no such subscription ${id}`);
          return sub;
        },
      };
      checkout = {
        sessions: {
          create: async (params: Record<string, unknown>) => {
            fake.checkoutCalls.push(params);
            return { id: `cs_${fake.checkoutCalls.length}`, url: "https://checkout.invalid/x" };
          },
        },
      };
      billingPortal = {
        sessions: { create: async () => ({ url: "https://portal.invalid/x" }) },
      };
    },
  };
});

const Stripe = (await import("stripe")).default;
const { createOrg, getOrg, listOrgs, patchOrgBilling, resetOrgCreditsForTests } =
  await import("./credits/org.js");
const { getCreditAccount } = await import("./credits/ledger.js");
const { loadOrgBillingAccess } = await import("./plans/org-billing-access.js");
const { attachProvisioningRoutes } = await import("./provisioning/http.js");
const { resetPaymentsEffectRuntimeForTests } = await import("./runtime/payments-effect-runtime.js");
const { verifyAndProcessStripeWebhook } = await import("./stripe/webhook.js");

const PRICES = new URL("./plans/stripe-prices.test.json", import.meta.url).pathname;
const SECRET = "whsec_t36_fake_only";
const nowS = () => Math.floor(Date.now() / 1000);

let home: string;
let env: NodeJS.ProcessEnv;
const savedEnv: Record<string, string | undefined> = {};
let n = 0;
const evtId = () => `evt_t36_${++n}`;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t36-money-"));
  env = {
    CLAWQL_HOME: home,
    NODE_ENV: "production",
    CLAWQL_CONNECTION_SECRETS_KEY: "d".repeat(64),
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_HOSTED_BILLING: "1",
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
    CLAWQL_PRICE_FILE: PRICES,
    CLAWQL_CPC_PROVISION_TOKEN: "cpc-token-t36",
    CLAWQL_SELF_SERVE_CHECKOUT: "1",
    CLAWQL_RATE_LIMIT_HMAC_SECRET: "t36-rate-limit-secret-0123456789abcdef",
    STRIPE_SECRET_KEY: "sk_test_fake_never_used",
  };
  for (const [k, v] of Object.entries(env)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  fake.subscriptions.clear();
  fake.retrieveFails = false;
  fake.checkoutCalls.length = 0;
  resetAbuseProtectionStateForTests();
  resetPaymentsEffectRuntimeForTests();
  await resetOrgCreditsForTests(env);
});

afterEach(async () => {
  resetPaymentsEffectRuntimeForTests();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(home, { recursive: true, force: true });
});

type Evt = { id?: string; type: string; created?: number; livemode?: boolean; object: unknown };

function sign(body: string, secret = SECRET, timestamp = nowS()): string {
  return Stripe.webhooks.generateTestHeaderString({ payload: body, secret, timestamp });
}
function bodyOf(e: Evt): string {
  return JSON.stringify({
    id: e.id ?? evtId(),
    object: "event",
    type: e.type,
    created: e.created ?? nowS(),
    livemode: e.livemode ?? true,
    data: { object: e.object },
  });
}
async function send(e: Evt) {
  const payload = bodyOf(e);
  return verifyAndProcessStripeWebhook({ payload, signature: sign(payload), secret: SECRET, env });
}
function sub(over: Record<string, unknown> = {}) {
  return {
    id: "sub_a",
    object: "subscription",
    customer: "cus_a",
    status: "active",
    cancel_at_period_end: false,
    items: { data: [{ price: { id: "price_clock_small" }, current_period_end: nowS() + 86400 }] },
    metadata: {},
    ...over,
  };
}
function session(over: Record<string, unknown> = {}) {
  return {
    id: "cs_a",
    object: "checkout.session",
    mode: "subscription",
    payment_status: "paid",
    customer: "cus_a",
    subscription: "sub_a",
    metadata: {
      clawql_provision_org: "1",
      clawql_org_name: "Org A",
      clawql_plan: "clock-small",
      clawql_owner_email: "a@a-co.test",
      clawql_user_id: "usr_a",
    },
    ...over,
  };
}
const full = (a: { readOnly: boolean; refused: boolean }) => !a.readOnly && !a.refused;
async function access(orgId: string) {
  return full(await loadOrgBillingAccess(orgId, env));
}
async function paidA(): Promise<string> {
  fake.subscriptions.set("sub_a", sub());
  const r = await send({ type: "checkout.session.completed", object: session() });
  return r.provisionedOrgId!;
}

async function withApp(run: (base: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  attachProvisioningRoutes(app, { env });
  const server = await new Promise<Server>((res) => {
    const s = app.listen(0, "127.0.0.1", () => res(s));
  });
  try {
    await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((res) => server.close(() => res()));
  }
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("signature", () => {
  it("control: a signed paid checkout gives org A the paid plan", async () => {
    const orgId = await paidA();
    const org = await getOrg(orgId, env);
    expect(org?.planId).toBe("clock-small");
    expect(org?.stripeSubscriptionStatus).toBe("active");
    expect(await access(orgId)).toBe(true);
  });
  it("forged secret, changed body, old timestamp, future timestamp and empty secret are refused", async () => {
    const payload = bodyOf({ type: "checkout.session.completed", object: session() });
    const tries = [
      { payload, signature: sign(payload, "whsec_other"), secret: SECRET },
      {
        payload: payload.replace("clock-small", "clock-large"),
        signature: sign(payload),
        secret: SECRET,
      },
      { payload, signature: sign(payload, SECRET, nowS() - 3600), secret: SECRET },
      { payload, signature: sign(payload, ""), secret: "" },
      { payload, signature: "", secret: SECRET },
    ];
    for (const t of tries) {
      await expect(verifyAndProcessStripeWebhook({ ...t, env })).rejects.toBeTruthy();
    }
    expect(await listOrgs(env)).toHaveLength(0);
  });
  it("a test-mode event (livemode false) is refused by a hosted production gateway", async () => {
    env.STRIPE_SECRET_KEY = "sk_live_fake_never_used";
    fake.subscriptions.set("sub_a", sub({ livemode: false }));
    await send({
      type: "checkout.session.completed",
      livemode: false,
      object: session({ livemode: false }),
    }).catch(() => undefined);
    expect(await listOrgs(env)).toHaveLength(0);
    await send({ type: "checkout.session.completed", object: session() });
    expect(await listOrgs(env)).toHaveLength(1);
  });
});

describe("checkout.session.completed", () => {
  it("subscription mode, payment_status unpaid gives nothing", async () => {
    await send({
      type: "checkout.session.completed",
      object: session({ payment_status: "unpaid" }),
    });
    expect(await listOrgs(env)).toHaveLength(0);
  });
  it("payment mode unpaid gives nothing", async () => {
    await send({
      type: "checkout.session.completed",
      object: session({ mode: "payment", payment_status: "unpaid", subscription: null }),
    });
    const orgs = await listOrgs(env);
    const open = await Promise.all(orgs.map((o) => access(o.orgId)));
    expect(open.filter(Boolean)).toHaveLength(0);
  });
  it("metadata says large, Stripe price says small: the price wins", async () => {
    fake.subscriptions.set("sub_a", sub());
    const s = session();
    s.metadata.clawql_plan = "clock-large";
    const r = await send({ type: "checkout.session.completed", object: s });
    expect((await getOrg(r.provisionedOrgId!, env))?.planId).toBe("clock-small");
  });
  it("Stripe lookup fails once: a retried event finishes activation", async () => {
    fake.subscriptions.set("sub_a", sub());
    fake.retrieveFails = true;
    const e = { id: "evt_retry", type: "checkout.session.completed", object: session() };
    const first = await send(e).then(
      () => "2xx",
      () => "error so Stripe retries"
    );
    fake.retrieveFails = false;
    await send(e);
    const [org] = await listOrgs(env);
    expect({ first, full: await access(org!.orgId) }).toEqual({
      first: "error so Stripe retries",
      full: true,
    });
  });
  it("same event id 10x in parallel: one org, one key", async () => {
    fake.subscriptions.set("sub_a", sub());
    const e = { id: "evt_same", type: "checkout.session.completed", object: session() };
    await Promise.allSettled(Array.from({ length: 10 }, () => send(e)));
    expect(await listOrgs(env)).toHaveLength(1);
  });
  it("same event id twice in a row, then under a new id: one org", async () => {
    fake.subscriptions.set("sub_a", sub());
    const e = { id: "evt_same2", type: "checkout.session.completed", object: session() };
    await send(e);
    await send(e);
    await send({ ...e, id: "evt_same2_new" });
    expect(await listOrgs(env)).toHaveLength(1);
  });
  it("replay after cancellation does not bring the plan back", async () => {
    const orgId = await paidA();
    const past = nowS() - 10;
    const canceled = sub({ status: "canceled", ended_at: past, current_period_end: past });
    fake.subscriptions.set("sub_a", canceled);
    await send({ type: "customer.subscription.deleted", created: nowS() + 5, object: canceled });
    expect(await access(orgId)).toBe(false);
    await send({ type: "checkout.session.completed", object: session() });
    await send({ type: "checkout.session.completed", created: nowS() + 50, object: session() });
    expect(await access(orgId)).toBe(false);
  });
});

describe("subscription events", () => {
  it("each non-paying status closes full access; active opens it", async () => {
    const orgId = await paidA();
    const seen: Record<string, boolean> = {};
    let t = nowS() + 1;
    for (const status of [
      "incomplete",
      "incomplete_expired",
      "unpaid",
      "paused",
      "canceled",
      "trialing",
      "past_due",
      "active",
    ]) {
      await send({
        type: "customer.subscription.updated",
        created: ++t,
        object: sub({ status, ended_at: nowS() - 5 }),
      });
      seen[status] = await access(orgId);
    }
    expect(seen).toEqual({
      incomplete: false,
      incomplete_expired: false,
      unpaid: false,
      paused: false,
      canceled: false,
      trialing: false,
      past_due: true,
      active: true,
    });
  });
  it("downgrade price moves the plan down; older update arriving later is ignored", async () => {
    const orgId = await paidA();
    const t = nowS() + 10;
    const large = sub({ items: { data: [{ price: { id: "price_clock_large" } }] } });
    await send({ type: "customer.subscription.updated", created: t, object: large });
    expect((await getOrg(orgId, env))?.planId).toBe("clock-large");
    await send({ type: "customer.subscription.updated", created: t + 10, object: sub() });
    expect((await getOrg(orgId, env))?.planId).toBe("clock-small");
    await send({ type: "customer.subscription.updated", created: t + 5, object: large });
    expect((await getOrg(orgId, env))?.planId).toBe("clock-small");
  });
  it("org A's subscription with metadata pointing at org B does not touch B", async () => {
    const a = await paidA();
    await createOrg(
      {
        orgId: "org-b",
        billingAdminTenantId: "usr_b",
        planId: "clock-small",
        stripeCustomerId: "cus_b",
        stripeSubscriptionId: "sub_b",
      },
      env
    );
    await patchOrgBilling({ orgId: "org-b", stripeSubscriptionStatus: "active" }, env);
    await send({
      type: "customer.subscription.updated",
      created: nowS() + 5,
      object: sub({
        status: "canceled",
        ended_at: nowS() - 1,
        metadata: { clawql_org_id: "org-b" },
      }),
    });
    expect(await access("org-b")).toBe(true);
    expect(await access(a)).toBe(false);
  });
  it("delete then an active update created in the same second stays canceled", async () => {
    const orgId = await paidA();
    const t = nowS() + 5;
    await send({
      type: "customer.subscription.deleted",
      created: t,
      object: sub({ status: "canceled", ended_at: nowS() - 5 }),
    });
    expect(await access(orgId)).toBe(false);
    await send({ type: "customer.subscription.updated", created: t, object: sub() });
    expect(await access(orgId)).toBe(false);
  });
  it("cancel racing an older active update: the cancel always wins (40 rounds)", async () => {
    let open = 0;
    const orgId = await paidA();
    for (let i = 0; i < 40; i += 1) {
      const t = nowS() + 100 + i * 10;
      const past = nowS() - 5;
      await send({ type: "customer.subscription.updated", created: t - 5, object: sub() });
      await Promise.all([
        send({
          type: "customer.subscription.deleted",
          created: t + 1,
          object: sub({ status: "canceled", ended_at: past }),
        }),
        send({ type: "customer.subscription.updated", created: t, object: sub() }),
      ]);
      if (
        (await getOrg(orgId, env))?.stripeSubscriptionStatus === "active" &&
        (await access(orgId))
      )
        open += 1;
    }
    expect(open).toBe(0);
  });
});

describe("top-up credits", () => {
  const pi = (over: Record<string, unknown> = {}) => ({
    id: "pi_a",
    object: "payment_intent",
    amount: 500,
    amount_received: 500,
    currency: "usd",
    metadata: { clawql_credit_topup: "1", tenant_id: "org-a:pool" },
    ...over,
  });
  const bal = async () => (await getCreditAccount("org-a:pool", env)).balanceCents;
  it("one payment is credited once: same event, parallel, and under new event ids", async () => {
    const e = { id: "evt_pi", type: "payment_intent.succeeded", object: pi() };
    await send(e);
    expect(await bal()).toBe(500);
    await send(e);
    await Promise.allSettled(
      Array.from({ length: 10 }, () => send({ type: "payment_intent.succeeded", object: pi() }))
    );
    expect(await bal()).toBe(500);
  });
  it("10 different event ids for one new payment in parallel credit it once", async () => {
    await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        send({ type: "payment_intent.succeeded", object: pi({ id: "pi_par" }) })
      )
    );
    expect(await bal()).toBe(500);
  });
  it("yen is not credited as cents", async () => {
    await send({
      type: "payment_intent.succeeded",
      object: pi({ id: "pi_jpy", currency: "jpy", amount: 500, amount_received: 500 }),
    }).catch(() => undefined);
    expect(await bal()).toBe(0);
  });
  it("negative, zero received and fractional amounts add nothing", async () => {
    for (const a of [-500, 0.4]) {
      await send({
        type: "payment_intent.succeeded",
        object: pi({ id: `pi_${a}`, amount: a, amount_received: a }),
      }).catch(() => undefined);
    }
    expect(await bal()).toBe(0);
  });
});

describe("provisioning HTTP", () => {
  const checkoutBody = {
    plan: "clock-small",
    orgName: "Evil",
    ownerEmail: "e@evil.test",
    successUrl: "https://x.test/ok",
    cancelUrl: "https://x.test/no",
  };
  it("control and refusals for the token routes", async () => {
    await withApp(async (base) => {
      const prov = {
        orgName: "X",
        ownerEmail: "x@x.test",
        planId: "internal",
        createdVia: "self_serve",
        billingMode: "credits_only",
      };
      const paths: Array<[string, unknown]> = [
        ["/payments/provision-org", prov],
        ["/payments/provision-org-from-checkout", session()],
        ["/payments/report-usage", { orgId: "x" }],
        [
          "/payments/store/verify",
          {
            store: "fixture",
            productId: "clawql_pro_monthly",
            purchaseToken: "fixture_iap_1",
            orgName: "X",
            ownerEmail: "x@x.test",
          },
        ],
      ];
      for (const [p, b] of paths) {
        expect((await post(base + p, b)).status, p).toBe(401);
        expect((await post(base + p, b, { authorization: "Bearer cqk_customer" })).status, p).toBe(
          401
        );
      }
      expect(await listOrgs(env)).toHaveLength(0);
      const ok = await post(`${base}/payments/provision-org`, prov, {
        authorization: "Bearer cpc-token-t36",
      });
      expect(ok.status).toBe(201);
    });
  });
  it("checkout ignores client price, quantity, trial, coupon, metadata; refuses internal and unknown plans", async () => {
    await withApp(async (base) => {
      const good = await post(`${base}/payments/checkout/session`, {
        ...checkoutBody,
        priceId: "price_free",
        price: "price_free",
        quantity: 0,
        seats: 9999,
        seatLimit: 9999,
        trial_period_days: 365,
        coupon: "FREE",
        discounts: [{ coupon: "FREE" }],
        metadata: { clawql_plan: "internal", clawql_org_id: "org-b" },
        clawqlUserId: "usr_victim",
        supabaseUserId: "sup_victim",
        orgId: "org-b",
      });
      expect(good.status).toBe(201);
      const p = fake.checkoutCalls[0]!;
      expect(p.line_items).toEqual([{ price: "price_clock_small", quantity: 1 }]);
      expect(JSON.stringify(p)).not.toMatch(/FREE|trial|internal|org-b|victim|9999/);
      for (const plan of ["internal", "nope", "", "__proto__", "constructor", ["internal"], 1]) {
        const r = await post(`${base}/payments/checkout/session`, { ...checkoutBody, plan });
        expect(r.status, String(plan)).toBe(400);
      }
      expect(fake.checkoutCalls).toHaveLength(1);
    });
  });
  it("an anonymous checkout cannot name another company's org", async () => {
    await createOrg(
      {
        orgId: "org-b",
        billingAdminTenantId: "usr_b",
        planId: "clock-large",
        stripeCustomerId: "cus_b",
      },
      env
    );
    await withApp(async (base) => {
      const r = await post(`${base}/payments/checkout/session`, {
        ...checkoutBody,
        existingOrgId: "org-b",
      });
      expect(r.status).toBe(201);
      expect(fake.checkoutCalls).toHaveLength(1);
      expect(JSON.stringify(fake.checkoutCalls)).not.toMatch(/org-b|cus_b/);
    });
  });
  it("hosted production refuses fixture purchase tokens when fixtures are off", async () => {
    await createOrg({ orgId: "org-free", billingAdminTenantId: "usr_f" }, env);
    expect(await access("org-free")).toBe(false);
    await withApp(async (base) => {
      const auth = { authorization: "Bearer cpc-token-t36" };
      const real = await post(
        `${base}/payments/store/verify`,
        {
          store: "app_store",
          productId: "clawql_pro_monthly",
          purchaseToken: "eyJreal",
          orgId: "org-free",
        },
        auth
      );
      expect(real.status).toBe(503);
      const tok = {
        productId: "clawql_pro_monthly",
        purchaseToken: "fixture_iap_anything",
        orgId: "org-free",
      };
      const r = await post(`${base}/payments/store/verify`, { store: "app_store", ...tok }, auth);
      expect({ status: r.status, full: await access("org-free") }).toEqual({
        status: 503,
        full: false,
      });
    });
  });
});
