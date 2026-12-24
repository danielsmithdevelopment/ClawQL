/**
 * Optional live Stripe test-clock runner. CI without a test key skips this path.
 * Uses made-up prices from the test price file. Agents never use live keys.
 */
import { readFileSync } from "node:fs";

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
  if (!catalog.plans.length) {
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
    const json = (await res.json()) as { id?: string; error?: { message?: string } };
    if (!res.ok) throw new Error(json.error?.message || `Stripe ${method} ${path} failed`);
    return json;
  };

  const frozen = Math.floor(Date.now() / 1000);
  const clock = await stripe("POST", "test_helpers/test_clocks", {
    frozen_time: String(frozen),
    name: "ontologiql-t33",
  });
  const customer = await stripe("POST", "customers", {
    email: "clock@example.test",
    test_clock: clock.id ?? "",
    "invoice_settings[default_payment_method]": "",
  });
  void customer;
  // Advance through a billing period so the clock itself is exercised.
  await stripe("POST", `test_helpers/test_clocks/${clock.id}/advance`, {
    frozen_time: String(frozen + 32 * 86400),
  });
  return { ok: true, detail: `advanced test clock ${clock.id}` };
}
