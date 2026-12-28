/**
 * T29 leftover clawql-payments stores on live Postgres 16.
 *
 * Verifies cancelled-org reminder claims, Stripe webhook event dedupe, and
 * x402 outbound one-shot operator approvals serialize via Postgres row locks
 * across two separate `CLAWQL_HOME` disks sharing `CLAWQL_STATE_HOME`.
 *
 * Skips cleanly unless `CLAWQL_STATE_DATABASE_URL` is set.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { claimCancelledOrgReminder } from "./cancelled-org-reminder-claim.js";
import { hasProcessedStripeEvent, markStripeEventProcessed } from "./webhook-event-store.js";
import {
  consumeOutboundOperatorApproval,
  parkOutboundPendingQuote,
  recordOutboundOperatorApproval,
} from "../x402/outbound/operator-approval.js";

const dbUrl = stateDatabaseUrl();
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";

describe.skipIf(!dbUrl)("clawql-payments T29 stores on Postgres 16", () => {
  const dirs: string[] = [];

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it("serializes reminder claims, Stripe webhook dedupe, and one-shot x402 approvals across two servers", async () => {
    const homeA = await mkdtemp(join(tmpdir(), "clawql-pay-t29-a-"));
    const homeB = await mkdtemp(join(tmpdir(), "clawql-pay-t29-b-"));
    dirs.push(homeA, homeB);
    const cluster = `pay-t29-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_STATE_DATABASE_URL: dbUrl!,
      CLAWQL_STATE_SYSTEM_DATABASE_URL:
        process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl,
      CLAWQL_STATE_HOME: cluster,
    };
    const envA: NodeJS.ProcessEnv = { ...base, CLAWQL_HOME: homeA };
    const envB: NodeJS.ProcessEnv = { ...base, CLAWQL_HOME: homeB };

    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();

    // Cancelled-org reminder claim: exactly ONE of two racing servers wins.
    const claims = await Promise.all([
      claimCancelledOrgReminder({
        orgId: "org-cancel",
        readOnlySinceUnix: 1000,
        day: 7,
        nowUnix: 1050,
        env: envA,
      }),
      claimCancelledOrgReminder({
        orgId: "org-cancel",
        readOnlySinceUnix: 1000,
        day: 7,
        nowUnix: 1050,
        env: envB,
      }),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);

    // Concurrent Stripe webhook event marks preserve both event IDs.
    await Promise.all([
      markStripeEventProcessed("evt_a", envA),
      markStripeEventProcessed("evt_b", envB),
    ]);
    expect(await hasProcessedStripeEvent("evt_a", envB)).toBe(true);
    expect(await hasProcessedStripeEvent("evt_b", envA)).toBe(true);

    // Outbound x402 one-shot approval: two racing servers consuming the same approval — only ONE wins.
    await parkOutboundPendingQuote({
      home: homeA,
      quoteDigest: "digest-t29",
      amount: "1.00",
      asset: "USDC",
      payee: "0xpayee",
      resourceUrl: "https://api.example/paid",
      tenantId: "t1",
      env: envA,
    });
    const approved = await recordOutboundOperatorApproval({
      home: homeB,
      quoteDigest: "digest-t29",
      principal: "op@acme.test",
      tenantId: "t1",
      env: envB,
    });
    const consumed = await Promise.all([
      consumeOutboundOperatorApproval({
        home: homeA,
        approvalId: approved.id,
        quoteDigest: "digest-t29",
        tenantId: "t1",
        env: envA,
      }),
      consumeOutboundOperatorApproval({
        home: homeB,
        approvalId: approved.id,
        quoteDigest: "digest-t29",
        tenantId: "t1",
        env: envB,
      }),
    ]);
    expect(consumed.filter((c) => c !== null)).toHaveLength(1);
  });
});
