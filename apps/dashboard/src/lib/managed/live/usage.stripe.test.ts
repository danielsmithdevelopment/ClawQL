import { describe, expect, it } from "vitest";

import { mapStripeInvoices } from "./usage";

describe("mapStripeInvoices", () => {
  it("marks a failed cycle invoice and keeps the hosted invoice link", () => {
    const rows = mapStripeInvoices([
      {
        id: "in_cycle_1",
        status: "open",
        amount_due: 14903,
        amount_paid: 0,
        currency: "usd",
        period_end: 1790000000,
        hosted_invoice_url: "http://127.0.0.1:12111/invoices/in_cycle_1",
        billing_reason: "subscription_cycle",
        lines: { data: [{ description: "Inference usage", quantity: 3, amount: 3 }] },
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("Payment failed");
    expect(rows[0]?.statusTone).toBe("danger");
    expect(rows[0]?.extra).toBe("http://127.0.0.1:12111/invoices/in_cycle_1");
    expect(rows[0]?.amount).toBe("$149.03");
  });
});
