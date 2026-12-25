import { describe, expect, it } from "vitest";
import { isVerifiedSubscriptionReplacement } from "./apply-subscription-billing.js";

const org = {
  orgId: "acme",
  stripeSubscriptionId: "sub_current",
  stripeSubscriptionStatus: "active",
  stripeCustomerId: "cus_acme",
};

describe("isVerifiedSubscriptionReplacement", () => {
  it("rejects a different subscription when metadata matches but the current subscription is still active", () => {
    expect(
      isVerifiedSubscriptionReplacement({
        org,
        subscriptionId: "sub_old",
        customerId: "cus_acme",
        status: "past_due",
        orgIdHint: "acme",
      })
    ).toBe(false);
  });

  it("allows replacement when the current subscription ended and the new one is active", () => {
    expect(
      isVerifiedSubscriptionReplacement({
        org: { ...org, stripeSubscriptionStatus: "canceled" },
        subscriptionId: "sub_new",
        customerId: "cus_acme",
        status: "active",
      })
    ).toBe(true);
  });
});
