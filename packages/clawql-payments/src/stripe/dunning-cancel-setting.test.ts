import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("failed-payment retries end in a cancelled subscription", () => {
  it("documents the Stripe setting that cancels the subscription when retries end", () => {
    const docs = readFileSync(
      new URL("../../../../docs/payments/stripe-dunning-proration.md", import.meta.url),
      "utf8"
    );
    expect(docs).toMatch(/cancel the subscription/i);
    expect(docs).toMatch(/retries end/i);
  });
});
