import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { MANAGED_LAUNCH_INCLUDED_SURFACES } from "@/lib/managed/nav";

import { loadManagedUsageEffect, managedPaymentMethodLabel } from "./usage";

describe("managed usage empty org", () => {
  it("does not inject fixture teamRows or daily series in live mode", async () => {
    const result = await Effect.runPromise(
      loadManagedUsageEffect({
        orgId: "",
        env: {
          ...process.env,
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_MANAGED_ORG_ID: "",
          NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID: "",
        },
      }),
    );
    expect(result.source).toBe("live");
    expect(result.usage.teamRows).toEqual([]);
    expect(result.usage.daily).toEqual([]);
    expect(result.usage.plan.creditBalance).toBe("$0.00");
    expect(result.usage.plan.included).toBe(MANAGED_LAUNCH_INCLUDED_SURFACES);
    expect(result.usage.plan.included).toMatch(/Memory/);
    expect(result.usage.plan.included).toMatch(/Agent Chat/);
    expect(result.usage.plan.included).toMatch(/Sessions/);
    expect(result.usage.plan.included).not.toMatch(/Gateway|Skills|Automations/);
    expect(result.usage.payment.card).not.toMatch(/4242/);
    expect(result.usage.payment.invoiceEmail).not.toMatch(/acme\.example/i);
  });

  it("labels billed orgs as Managed in Stripe when PM digits are absent", () => {
    expect(
      managedPaymentMethodLabel({
        stripeCustomerId: "cus_test",
        planId: null,
        billingMode: null,
      }),
    ).toBe("Managed in Stripe");
    expect(
      managedPaymentMethodLabel({
        stripeCustomerId: null,
        planId: "team",
        billingMode: null,
      }),
    ).toBe("Managed in Stripe");
    expect(
      managedPaymentMethodLabel({
        stripeCustomerId: null,
        planId: null,
        billingMode: "subscription",
      }),
    ).toBe("Managed in Stripe");
    expect(
      managedPaymentMethodLabel({
        stripeCustomerId: null,
        planId: null,
        billingMode: null,
      }),
    ).toBe("No payment method on file");
  });
});
