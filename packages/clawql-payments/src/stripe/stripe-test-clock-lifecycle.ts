/**
 * Optional live Stripe test-clock runner. CI without a test key skips this path.
 * Uses made-up prices from the test price file. Agents never use live keys.
 *
 * After Stripe creates or cancels the subscription, this feeds those objects
 * through the ClawQL webhook and checks the org's access. That still needs a
 * Stripe test key; without one the run cannot talk to Stripe.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { loadOrgBillingAccess } from "../plans/org-billing-access.js";
import { processStripeWebhookEvent } from "./webhook.js";
import { Effect } from "effect";
import type Stripe from "stripe";

type StripeJson = Record<string, unknown> & {
  id?: string;
  status?: string;
  error?: { message?: string };
};

const TEST_CLOCK_READY_TIMEOUT_MS = 120_000;

async function waitForTestClockReady(
  stripe: (method: string, path: string, body?: Record<string, string>) => Promise<StripeJson>,
  clockId: string
): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const deadline = Date.now() + TEST_CLOCK_READY_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const clock = yield* Effect.tryPromise({
          try: () => stripe("GET", `test_helpers/test_clocks/${clockId}`),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        const status = String(clock.status ?? "");
        if (status === "ready") return;
        if (status === "internal_failure") {
          return yield* Effect.fail(new Error("Stripe test clock entered internal_failure"));
        }
        yield* Effect.sleep("2 seconds");
      }
      return yield* Effect.fail(new Error("Stripe test clock did not become ready"));
    })
  );
}

async function applyClockSubscriptionToApp(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly eventId: string;
  readonly type: "customer.subscription.created" | "customer.subscription.deleted";
  readonly created: number;
  readonly subscription: Record<string, unknown>;
}): Promise<void> {
  await processStripeWebhookEvent(
    {
      id: input.eventId,
      object: "event",
      type: input.type,
      created: input.created,
      data: { object: input.subscription },
    } as unknown as Stripe.Event,
    { env: input.env }
  );
}

export async function runStripeTestClockLifecycle(input: {
  readonly secretKey: string;
  readonly priceFile: string;
}): Promise<{ ok: boolean; detail: string }> {
  if (!input.secretKey.startsWith("sk_test_")) {
    return { ok: false, detail: "test clock lifecycle requires a sk_test_ key" };
  }
  const catalog = JSON.parse(readFileSync(input.priceFile, "utf8")) as {
    plans: Array<{ id: string; monthlyAmountCents: number }>;
  };
  const plan = catalog.plans[0];
  if (!plan) {
    return { ok: false, detail: "test price file has no made-up plans" };
  }

  const stripe = async (method: string, path: string, body?: Record<string, string>) => {
    const res = await fetch(`https://api.stripe.com/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${input.secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body ? new URLSearchParams(body).toString() : undefined,
    });
    const json = (await res.json()) as StripeJson;
    if (!res.ok) throw new Error(json.error?.message || `Stripe ${method} ${path} failed`);
    return json;
  };

  const frozen = Math.floor(Date.now() / 1000);
  const clock = await stripe("POST", "test_helpers/test_clocks", {
    frozen_time: String(frozen),
    name: "clawql-t33",
  });
  const product = await stripe("POST", "products", {
    name: `t33-${plan.id}`,
  });
  const price = await stripe("POST", "prices", {
    product: product.id ?? "",
    currency: "usd",
    unit_amount: String(plan.monthlyAmountCents),
    "recurring[interval]": "month",
  });
  const customer = await stripe("POST", "customers", {
    email: "clock@example.test",
    test_clock: clock.id ?? "",
    payment_method: "pm_card_visa",
    "invoice_settings[default_payment_method]": "pm_card_visa",
  });
  const subscription = await stripe("POST", "subscriptions", {
    customer: customer.id ?? "",
    "items[0][price]": price.id ?? "",
    default_payment_method: "pm_card_visa",
  });
  if (!subscription.id) {
    return { ok: false, detail: "Stripe did not create a subscription" };
  }

  const home = await mkdtemp(join(tmpdir(), "clawql-test-clock-"));
  const mappedPriceFile = join(home, "stripe-prices.clock.json");
  const sourceCatalog = JSON.parse(readFileSync(input.priceFile, "utf8")) as {
    plans: Array<Record<string, unknown>>;
  };
  sourceCatalog.plans = sourceCatalog.plans.map((row, index) =>
    index === 0 ? { ...row, stripePriceId: price.id } : row
  );
  await writeFile(mappedPriceFile, `${JSON.stringify(sourceCatalog, null, 2)}\n`);
  const env: NodeJS.ProcessEnv = {
    CLAWQL_HOME: home,
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_HOSTED_BILLING: "1",
    CLAWQL_PRICE_FILE: mappedPriceFile,
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
  };
  await resetOrgCreditsForTests(env);
  await createOrg(
    {
      orgId: "clock-org",
      billingAdminTenantId: "admin",
      billingAdminEmail: "clock@example.test",
      stripeCustomerId: customer.id,
      stripeSubscriptionId: subscription.id,
    },
    env
  );

  const liveSubscription = await stripe("GET", `subscriptions/${subscription.id}`);
  await applyClockSubscriptionToApp({
    env,
    eventId: `evt_clock_created_${subscription.id}`,
    type: "customer.subscription.created",
    created: frozen,
    subscription: liveSubscription,
  });
  const active = await loadOrgBillingAccess("clock-org", env);
  if (active.readOnly || active.refused) {
    return {
      ok: false,
      detail: `org access was not active after webhook: ${active.reason ?? "unknown"}`,
    };
  }

  await stripe("POST", `test_helpers/test_clocks/${clock.id}/advance`, {
    frozen_time: String(frozen + 32 * 86400),
  });
  await waitForTestClockReady(stripe, clock.id ?? "");
  const canceled = await stripe("DELETE", `subscriptions/${subscription.id}`);
  await applyClockSubscriptionToApp({
    env,
    eventId: `evt_clock_deleted_${subscription.id}`,
    type: "customer.subscription.deleted",
    created: frozen + 32 * 86400,
    subscription: { ...canceled, status: canceled.status ?? "canceled" },
  });
  const readOnly = await loadOrgBillingAccess("clock-org", {
    ...env,
    CLAWQL_BILLING_NOW_UNIX: String(frozen + 32 * 86400 + 10),
  });
  if (!readOnly.readOnly) {
    return { ok: false, detail: "org was not read-only after the cancelled webhook" };
  }
  return {
    ok: true,
    detail: `subscription ${subscription.id} on test clock ${clock.id}; webhook applied and org access checked`,
  };
}
