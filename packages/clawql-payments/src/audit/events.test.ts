import { describe, expect, it } from "vitest";
import {
  buildAccountDeletedEntry,
  buildConnectAccountCreatedEntry,
  buildOrgPlanChangedEntry,
  buildOrgProvisionedEntry,
  buildPaymentWormEntry,
  buildRampFundCreatedEntry,
  buildStripeInvoicePaidEntry,
  buildStripePaymentFailedEntry,
  buildStripeRefundEntry,
  buildX402PaymentFailedEntry,
  buildX402PaymentReceivedEntry,
} from "./events.js";

describe("payment audit events", () => {
  it("builds x402 payment received entry", () => {
    const entry = buildX402PaymentReceivedEntry({
      tenantId: "tenant-1",
      amountUsdc: 0.001,
      resource: "tool:knowledge_search",
      agentId: "agent-42",
      correlationId: "corr-1",
    });

    expect(entry.category).toBe("payment");
    expect(entry.action).toBe("X402_PAYMENT_RECEIVED");
    expect(entry.payload.provider).toBe("x402");
    expect(entry.correlationId).toBe("corr-1");
  });

  it("builds x402 payment failed entry", () => {
    const entry = buildX402PaymentFailedEntry({
      tenantId: "tenant-1",
      resource: "/v1/chat/completions",
      reason: "invalid signature",
      correlationId: "corr-fail",
    });

    expect(entry.action).toBe("X402_PAYMENT_FAILED");
    expect(entry.payload.provider).toBe("x402");
    expect(entry.payload.resource).toBe("/v1/chat/completions");
    expect(entry.summary).toContain("invalid signature");
  });

  it("builds generic payment worm entry", () => {
    const entry = buildPaymentWormEntry({
      eventKind: "PLAN_UPGRADED",
      summary: "upgrade",
      payload: { provider: "stripe", tenant_id: "t1", plan: "pro" },
    });
    expect(entry.action).toBe("PLAN_UPGRADED");
  });

  it("T35-5: clawql_payments_audit entries hold only IDs and amounts (no emails, names, invoice URLs, or filenames)", () => {
    const samples = [
      buildStripeInvoicePaidEntry({
        tenantId: "usr_01",
        amountUsd: 49,
        plan: "pro",
        resource: "in_12345",
        subscriptionId: "sub_987",
      }),
      buildStripeRefundEntry({
        tenantId: "usr_01",
        amountUsd: 10,
        resource: "re_555",
      }),
      buildStripePaymentFailedEntry({
        tenantId: "usr_01",
        amountUsd: 49,
        invoiceId: "in_12345",
        dunningStage: "past_due",
        billingReason: "subscription_cycle",
        attemptCount: 2,
        isProration: false,
        subscriptionId: "sub_987",
        hostedInvoiceUrl: "https://invoice.stripe.com/i/acct_secret/secret_customer_name",
      }),
      buildConnectAccountCreatedEntry({
        tenantId: "usr_01",
        accountId: "acct_123",
        email: "founder@secretcompany.example",
      }),
      buildRampFundCreatedEntry({
        tenantId: "usr_01",
        fundId: "fund_123",
        displayName: "Jane Doe Personal Card",
        limitUsd: 500,
      }),
      buildOrgProvisionedEntry({
        orgId: "org_123",
        ownerTenantId: "usr_01",
        planId: "pro",
        billingMode: "stripe",
        createdVia: "checkout",
      }),
      buildOrgPlanChangedEntry({
        orgId: "org_123",
        tenantId: "usr_01",
        fromPlan: "starter",
        toPlan: "pro",
      }),
      buildAccountDeletedEntry({
        deletionJobId: "adj_01",
        orgCount: 1,
        stripeCustomerCount: 1,
        supabaseSubjectCount: 1,
      }),
    ];

    const serialized = JSON.stringify(samples);
    expect(serialized).not.toContain("founder@secretcompany.example");
    expect(serialized).not.toContain("Jane Doe");
    expect(serialized).not.toContain("invoice.stripe.com");
    expect(serialized).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  });
});
