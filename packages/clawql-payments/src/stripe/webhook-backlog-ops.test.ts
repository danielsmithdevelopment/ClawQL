import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderLaunchPrometheusMetrics, resetLaunchPrometheusMetricsForTests } from "clawql-api";
import { Effect } from "effect";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listPaymentAuditEntries, resetPaymentAuditStoreForTests } from "../audit/index.js";
import { resolvePaymentAuditJsonlPath } from "../config/paths.js";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import {
  runPaymentsStripeWebhookDismiss,
  runPaymentsStripeWebhookList,
  runPaymentsStripeWebhookRetry,
} from "../cli/stripe.js";
import {
  dismissFailedStripeWebhookEventEffect,
  getStripeWebhookBacklogCount,
  listFailedStripeWebhookEvents,
  recordStripeWebhookFailure,
  retryFailedStripeWebhookEventEffect,
} from "./index.js";

describe("T31 Fix 3 — Audited Stripe webhook backlog retry & dismiss", () => {
  let homeDir = "";
  const savedHome = process.env.CLAWQL_HOME;

  beforeEach(async () => {
    resetLaunchPrometheusMetricsForTests();
    resetPaymentsEffectRuntimeForTests();
    await resetPaymentAuditStoreForTests();
    homeDir = await mkdtemp(join(tmpdir(), "clawql-stripe-backlog-ops-"));
    process.env.CLAWQL_HOME = homeDir;
  });

  afterEach(async () => {
    resetLaunchPrometheusMetricsForTests();
    resetPaymentsEffectRuntimeForTests();
    await resetPaymentAuditStoreForTests();
    if (savedHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = savedHome;
    if (homeDir) await rm(homeDir, { recursive: true, force: true });
  });

  it("retries a failed Stripe event, clears failedEventIds and backlog gauge to 0, and writes a WORM audit record", async () => {
    const env = { ...process.env, CLAWQL_HOME: homeDir };
    const eventId = "evt_retry_ops_1";

    await recordStripeWebhookFailure(eventId, env);
    expect(await listFailedStripeWebhookEvents(env)).toEqual([eventId]);
    expect((await renderLaunchPrometheusMetrics()).body).toContain(
      "clawql_billing_webhook_backlog 1"
    );

    const event = {
      id: eventId,
      type: "invoice.paid",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "in_retry_1",
          amount_paid: 2500,
          billing_reason: "subscription_cycle",
          metadata: { clawql_org_id: "org_retry_1" },
        },
      },
    } as unknown as Stripe.Event;

    const result = await Effect.runPromise(
      retryFailedStripeWebhookEventEffect({
        eventId,
        operator: "operator:alice",
        event,
        tenantId: "org_retry_1",
        env,
      })
    );

    expect(result.retried).toBe(true);
    expect(result.handled).toBe(true);
    expect(result.remainingBacklog).toBe(0);
    expect(result.auditWritten).toBe(true);

    expect(await listFailedStripeWebhookEvents(env)).toEqual([]);
    expect(await getStripeWebhookBacklogCount(env)).toBe(0);
    expect((await renderLaunchPrometheusMetrics()).body).toContain(
      "clawql_billing_webhook_backlog 0"
    );

    const auditEntries = await listPaymentAuditEntries(100, env);
    const retryAudit = auditEntries.find((r) => r.action === "STRIPE_WEBHOOK_RETRIED");
    expect(retryAudit).toBeDefined();
    expect(retryAudit?.payload.resource).toBe(eventId);
    expect(retryAudit?.payload.reason).toContain("operator=operator:alice");
    expect(retryAudit?.payload.reason).toContain("action=retry");
  });

  it("dismisses a permanently stuck Stripe event, clears backlog gauge to 0, writes WORM audit with reason, and refuses empty reason", async () => {
    const env = { ...process.env, CLAWQL_HOME: homeDir };
    const eventId = "evt_stuck_ops_2";

    await recordStripeWebhookFailure(eventId, env);
    expect(await listFailedStripeWebhookEvents(env)).toEqual([eventId]);
    expect((await renderLaunchPrometheusMetrics()).body).toContain(
      "clawql_billing_webhook_backlog 1"
    );

    // Must fail closed if reason is missing
    await expect(
      Effect.runPromise(
        dismissFailedStripeWebhookEventEffect({
          eventId,
          operator: "operator:bob",
          reason: "   ",
          env,
        })
      )
    ).rejects.toThrow(/reason is required/i);

    const dismissed = await Effect.runPromise(
      dismissFailedStripeWebhookEventEffect({
        eventId,
        operator: "operator:bob",
        reason: "Customer deleted in Stripe; state verified clean",
        tenantId: "org_stuck_2",
        env,
      })
    );

    expect(dismissed.dismissed).toBe(true);
    expect(dismissed.remainingBacklog).toBe(0);
    expect(dismissed.auditWritten).toBe(true);

    expect(await listFailedStripeWebhookEvents(env)).toEqual([]);
    expect((await renderLaunchPrometheusMetrics()).body).toContain(
      "clawql_billing_webhook_backlog 0"
    );

    const auditEntries = await listPaymentAuditEntries(100, env);
    const dismissAudit = auditEntries.find((r) => r.action === "STRIPE_WEBHOOK_DISMISSED");
    expect(dismissAudit).toBeDefined();
    expect(dismissAudit?.payload.resource).toBe(eventId);
    expect(dismissAudit?.payload.reason).toContain("operator=operator:bob");
    expect(dismissAudit?.payload.reason).toContain("action=dismiss");
    expect(dismissAudit?.payload.reason).toContain("Customer deleted in Stripe");
  });

  it("supports CLI list, retry (with --payload), and dismiss commands end-to-end", async () => {
    const env = { ...process.env, CLAWQL_HOME: homeDir };
    await recordStripeWebhookFailure("evt_cli_retry", env);
    await recordStripeWebhookFailure("evt_cli_dismiss", env);

    expect(await runPaymentsStripeWebhookList({ json: true, env })).toBe(0);

    const payloadPath = join(homeDir, "evt_cli_retry.json");
    await writeFile(
      payloadPath,
      JSON.stringify({
        id: "evt_cli_retry",
        type: "invoice.paid",
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "in_cli_1",
            amount_paid: 1000,
            billing_reason: "subscription_cycle",
            metadata: { clawql_org_id: "org_cli_1" },
          },
        },
      }),
      "utf8"
    );

    expect(
      await runPaymentsStripeWebhookRetry({
        eventId: "evt_cli_retry",
        payloadPath,
        operator: "operator:cli-test",
        json: true,
        env,
      })
    ).toBe(0);
    expect(await listFailedStripeWebhookEvents(env)).toEqual(["evt_cli_dismiss"]);

    expect(
      await runPaymentsStripeWebhookDismiss({
        eventId: "evt_cli_dismiss",
        reason: "Unrecoverable test event",
        operator: "operator:cli-test",
        json: true,
        env,
      })
    ).toBe(0);
    expect(await listFailedStripeWebhookEvents(env)).toEqual([]);
  });

  it("writes the WORM audit entry BEFORE removing the event and keeps the event in failedEventIds if the audit write fails", async () => {
    const env = { ...process.env, CLAWQL_HOME: homeDir };
    const eventId = "evt_audit_fail_keep";

    await recordStripeWebhookFailure(eventId, env);
    expect(await listFailedStripeWebhookEvents(env)).toEqual([eventId]);
    expect((await renderLaunchPrometheusMetrics()).body).toContain(
      "clawql_billing_webhook_backlog 1"
    );

    // Dismissing an event not in failedEventIds must return dismissed=false without writing any audit entry.
    const missing = await Effect.runPromise(
      dismissFailedStripeWebhookEventEffect({
        eventId: "evt_does_not_exist",
        operator: "operator:carol",
        reason: "Checking missing event behavior",
        env,
      })
    );
    expect(missing).toEqual({
      dismissed: false,
      eventId: "evt_does_not_exist",
      remainingBacklog: 1,
      auditWritten: false,
    });
    expect(
      (await listPaymentAuditEntries(100, env)).filter(
        (r) => r.action === "STRIPE_WEBHOOK_DISMISSED"
      )
    ).toEqual([]);

    // Force the real JSONL WORM payment audit store to fail by replacing the audit JSONL file path with a directory.
    const jsonlEnv = { ...env, CLAWQL_PAYMENTS_AUDIT_STORE: "jsonl" };
    resetPaymentsEffectRuntimeForTests();
    await resetPaymentAuditStoreForTests(jsonlEnv);
    const auditJsonlPath = resolvePaymentAuditJsonlPath(jsonlEnv);
    await rm(auditJsonlPath, { recursive: true, force: true });
    await mkdir(auditJsonlPath, { recursive: true });

    try {
      await expect(
        Effect.runPromise(
          dismissFailedStripeWebhookEventEffect({
            eventId,
            operator: "operator:carol",
            reason: "Should fail closed when audit store cannot write",
            tenantId: "org_audit_fail",
            env: jsonlEnv,
          })
        )
      ).rejects.toThrow(/payment audit append failed|EISDIR/i);

      // Critical invariant: event MUST remain intact in failedEventIds and backlog gauge stays 1.
      expect(await listFailedStripeWebhookEvents(env)).toEqual([eventId]);
      expect(await getStripeWebhookBacklogCount(env)).toBe(1);
      expect((await renderLaunchPrometheusMetrics()).body).toContain(
        "clawql_billing_webhook_backlog 1"
      );
    } finally {
      await rm(auditJsonlPath, { recursive: true, force: true });
    }
  });
});
