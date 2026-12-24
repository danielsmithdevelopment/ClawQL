import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { processStripeWebhookEvent } from "./webhook.js";
import { runCancelledOrgRetention } from "./cancelled-org-retention.js";
import type Stripe from "stripe";

const TEST_PRICE_FILE = new URL("../plans/stripe-prices.test.json", import.meta.url).pathname;

describe("cancelled org reminder claim", () => {
  it("lets only one concurrent job send the same reminder", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-reminder-claim-"));
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_HOSTED_BILLING: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
    };
    await resetOrgCreditsForTests(env);
    const periodEnd = 1_700_000_000;
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "admin",
        billingAdminEmail: "admin@acme.test",
        stripeCustomerId: "cus_acme",
        stripeSubscriptionId: "sub_acme",
      },
      env
    );
    await processStripeWebhookEvent(
      {
        id: "evt_del_claim",
        object: "event",
        type: "customer.subscription.deleted",
        created: periodEnd,
        data: {
          object: {
            id: "sub_acme",
            object: "subscription",
            customer: "cus_acme",
            status: "canceled",
            current_period_end: periodEnd,
            items: { data: [{ price: { id: "price_clock_small" } }] },
          },
        },
      } as unknown as Stripe.Event,
      { env }
    );

    let sends = 0;
    const sendEmail = async () => {
      sends += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { ok: true as const };
    };
    const nowUnix = periodEnd + 86400;
    const [first, second] = await Promise.all([
      runCancelledOrgRetention({ env, nowUnix, sendEmail }),
      runCancelledOrgRetention({ env, nowUnix, sendEmail }),
    ]);
    expect(sends).toBe(1);
    expect(first.remindersSent.length + second.remindersSent.length).toBe(1);
  });
});
