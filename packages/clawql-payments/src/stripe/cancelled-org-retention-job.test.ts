import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { processStripeWebhookEvent } from "./webhook.js";
import type Stripe from "stripe";

const TEST_PRICE_FILE = new URL("../plans/stripe-prices.test.json", import.meta.url).pathname;

describe("cancelled org retention daily job", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("runs the retention job once a day and sends reminder email through the configured provider", async () => {
    const { startCancelledOrgRetentionDailyJob, sendCancelledOrgRetentionEmail } =
      await import("./cancelled-org-retention-job.js");
    const home = await mkdtemp(join(tmpdir(), "clawql-retention-job-"));
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_HOSTED_MODE: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
      CLAWQL_CREDITS_INVITE_EMAIL: "1",
      CLAWQL_CREDITS_INVITE_EMAIL_DRY_RUN: "0",
      CLAWQL_CREDITS_INVITE_EMAIL_PROVIDER: "webhook",
      CLAWQL_CREDITS_INVITE_EMAIL_WEBHOOK_URL: "https://email.example.test/send",
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_PRICE_FILE = TEST_PRICE_FILE;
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
        id: "evt_del_job",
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

    const posts: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { body?: string }) => {
        posts.push(init?.body ? JSON.parse(init.body) : null);
        return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
      })
    );

    const email = await sendCancelledOrgRetentionEmail(
      {
        orgId: "acme",
        toEmail: "admin@acme.test",
        day: 1,
        deletionAtUnix: periodEnd + 90 * 86400,
      },
      env
    );
    expect(email.ok).toBe(true);
    expect(posts.length).toBe(1);

    vi.useFakeTimers();
    const runs: number[] = [];
    const stop = startCancelledOrgRetentionDailyJob({
      env,
      nowUnix: () => periodEnd + 86400,
      intervalMs: 60_000,
      run: async () => {
        runs.push(Date.now());
        return { remindersSent: [], deletedOrgIds: [], alerts: [] };
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    stop();
  });

  it("alerts Daniel when the daily job returns retention alerts", async () => {
    const { startCancelledOrgRetentionDailyJob } = await import("./cancelled-org-retention-job.js");
    const home = await mkdtemp(join(tmpdir(), "clawql-retention-alert-"));
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_HOSTED_BILLING: "1",
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = startCancelledOrgRetentionDailyJob({
      env,
      nowUnix: () => 1,
      intervalMs: 60_000,
      run: async () => ({
        remindersSent: [],
        deletedOrgIds: [],
        alerts: ["Day 83 reminder failed for org acme: smtp down"],
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(errorSpy.mock.calls.some((c) => /billing-alert/i.test(String(c[0])))).toBe(true);
    errorSpy.mockRestore();
    stop();
  });
});
