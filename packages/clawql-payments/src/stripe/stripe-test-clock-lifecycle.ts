/**
 * Optional live Stripe test-clock runner. CI without a test key skips this path.
 * Uses made-up prices from the test price file. Agents never use live keys.
 */
import { readFileSync } from "node:fs";

type StripeJson = {
  id?: string;
  status?: string;
  error?: { message?: string };
};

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
    name: "ontologiql-t33",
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
  await stripe("POST", `test_helpers/test_clocks/${clock.id}/advance`, {
    frozen_time: String(frozen + 32 * 86400),
  });
  await stripe("DELETE", `subscriptions/${subscription.id}`);
  return {
    ok: true,
    detail: `subscription ${subscription.id} on test clock ${clock.id}`,
  };
}
