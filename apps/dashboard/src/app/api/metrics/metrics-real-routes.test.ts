/**
 * T31 Review Fixes 1 & 4 — Real-route metrics & hosted `/api/metrics` auth verification.
 *
 * Exercises EVERY launch metric through the REAL HTTP route handlers / product
 * service handlers (never calling metric mutator helpers directly), then scrapes
 * `GET /api/metrics` and asserts Prometheus exposition values reflect real traffic.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetLaunchPrometheusMetricsForTests } from "clawql-api";
import { createIssuedApiKeyStore } from "clawql-auth";
import { createOrg } from "clawql-payments";
import {
  recordStripeWebhookFailure,
  verifyAndProcessStripeWebhook,
} from "clawql-payments/stripe";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET as getMetrics } from "@/app/api/metrics/route";
import { POST as postRunnerEvents } from "@/app/api/runner/v1/events/route";
import {
  AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
  recordBrowserLocalFailureEffect,
  recordBrowserLocalReplyEffect,
} from "@/lib/managed/live/agent-chat-turn/browser-local";
import { mutateAgentChatJournalEffect } from "@/lib/managed/live/agent-session-journal";
import {
  enqueueDocumentConversionJobEffect,
  recoverInterruptedDocumentJobsEffect,
} from "@/lib/managed/live/document-jobs";
import { revokeManagedKeyEffect } from "@/lib/managed/live/keys";
import {
  consumePairingCodeEffect,
  issuePairingCodeEffect,
} from "@/lib/managed/live/runners";

describe("T31 real-route metrics and hosted /api/metrics auth", () => {
  let homeDir = "";
  const savedEnv = new Map<string, string | undefined>();
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_CONSOLE_SURFACE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_CREDITS_ENABLED",
    "CLAWQL_ENABLE_HTTP_METRICS",
    "CLAWQL_METRICS_TOKEN",
    "CLAWQL_METRICS_SCRAPE_TOKEN",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_CONNECTION_SECRETS_KEY",
  ] as const;

  beforeEach(async () => {
    resetLaunchPrometheusMetricsForTests();
    for (const k of envKeys) savedEnv.set(k, process.env[k]);
    homeDir = await mkdtemp(join(tmpdir(), "clawql-t31-real-routes-"));
    process.env.CLAWQL_HOME = homeDir;
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_ENABLE_HTTP_METRICS = "1";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "a".repeat(64);
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    delete process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_METRICS_TOKEN;
    delete process.env.CLAWQL_METRICS_SCRAPE_TOKEN;
  });

  afterEach(async () => {
    resetLaunchPrometheusMetricsForTests();
    for (const k of envKeys) {
      const prev = savedEnv.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    savedEnv.clear();
    if (homeDir) await rm(homeDir, { recursive: true, force: true });
  });

  it("enforces fail-closed CLAWQL_METRICS_TOKEN auth on /api/metrics in hosted mode (503 unset, 401 bad/missing, 200 valid)", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    delete process.env.CLAWQL_METRICS_TOKEN;

    const missingConfig = await getMetrics(new Request("http://127.0.0.1:3040/api/metrics"));
    expect(missingConfig.status).toBe(503);

    process.env.CLAWQL_METRICS_TOKEN = "secret_hosted_metrics_token";

    const noHeader = await getMetrics(new Request("http://127.0.0.1:3040/api/metrics"));
    expect(noHeader.status).toBe(401);

    const wrongToken = await getMetrics(
      new Request("http://127.0.0.1:3040/api/metrics", {
        headers: { Authorization: "Bearer wrong_token" },
      })
    );
    expect(wrongToken.status).toBe(401);

    const validRes = await getMetrics(
      new Request("http://127.0.0.1:3040/api/metrics", {
        headers: { Authorization: "Bearer secret_hosted_metrics_token" },
      })
    );
    expect(validRes.status).toBe(200);
    const body = await validRes.text();
    expect(body).toContain("clawql_signin_service_up");
  });

  it("wires all 7 previously unused metrics through real product routes and exposes them on GET /api/metrics", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://cloud.ontologiql.com";
    process.env.CLAWQL_METRICS_TOKEN = "real_routes_metrics_tok";
    const orgA = "org_metrics_a";
    const orgB = "org_metrics_b";
    const userA = "usr_metrics_a";
    const nowIso = new Date().toISOString();

    await createOrg(
      {
        orgId: orgA,
        billingAdminTenantId: userA,
        billingAdminEmail: "admin-a@metrics.test",
        planId: "internal",
      },
      process.env
    );

    // 1. Real runner pairing + connected runners gauge + real POST /api/runner/v1/events (401 + 400 + 200)
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: orgA, ownerUserId: userA, env: process.env })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "Metrics Runner",
        platform: "linux",
        runnerVersion: "0.4.0",
        env: process.env,
      })
    );
    const unauthEv = await postRunnerEvents(
      new Request("http://127.0.0.1:3040/api/runner/v1/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ envelopes: [] }),
      })
    );
    expect(unauthEv.status).toBe(401);

    const badBodyEv = await postRunnerEvents(
      new Request("http://127.0.0.1:3040/api/runner/v1/events", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${paired.token}`,
          "Content-Type": "application/json",
        },
        body: "{bad-json",
      })
    );
    expect(badBodyEv.status).toBe(400);

    const okEv = await postRunnerEvents(
      new Request("http://127.0.0.1:3040/api/runner/v1/events", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${paired.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ envelopes: [] }),
      })
    );
    expect(okEv.status).toBe(200);

    // 2. Real Agent Chat turn handlers (ok + error)
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: orgA,
        env: process.env,
        mutate: () => ({
          sessions: [
            {
              id: "acs_turn_ok",
              version: 2,
              title: "Local Turn Ok",
              status: "working",
              reason: AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
              createdByUserId: userA,
              providerId: "local",
              modelId: "llama3",
              createdAt: nowIso,
              updatedAt: nowIso,
              messages: [],
              activity: [
                {
                  id: "act_wait_ok",
                  kind: "status",
                  title: AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
                  detail: "Waiting",
                  at: nowIso,
                  policyDecision: null,
                  wormEntryId: null,
                },
              ],
              queued: [],
              pendingPermission: null,
              pendingGitConfigChange: null,
              deletedAt: null,
              archivedAt: null,
            },
            {
              id: "acs_turn_err",
              version: 2,
              title: "Local Turn Err",
              status: "working",
              reason: AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
              createdByUserId: userA,
              providerId: "local",
              modelId: "llama3",
              createdAt: nowIso,
              updatedAt: nowIso,
              messages: [],
              activity: [
                {
                  id: "act_wait_err",
                  kind: "status",
                  title: AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
                  detail: "Waiting",
                  at: nowIso,
                  policyDecision: null,
                  wormEntryId: null,
                },
              ],
              queued: [],
              pendingPermission: null,
              pendingGitConfigChange: null,
              deletedAt: null,
              archivedAt: null,
            },
          ],
          result: undefined,
        }),
      })
    );

    await Effect.runPromise(
      recordBrowserLocalReplyEffect({
        orgId: orgA,
        sessionId: "acs_turn_ok",
        reply: "Completed turn output",
        actor: "admin-a@metrics.test",
        actorUserId: userA,
        isAdmin: true,
        env: process.env,
      })
    );
    await Effect.runPromise(
      recordBrowserLocalFailureEffect({
        orgId: orgA,
        sessionId: "acs_turn_err",
        reason: "Upstream local model disconnected",
        actor: "admin-a@metrics.test",
        actorUserId: userA,
        isAdmin: true,
        env: process.env,
      })
    );

    // 3. Real cross-org refusal via revokeManagedKeyEffect (orgB attempting to revoke orgA key on shared store)
    const singleTenantEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const sharedKeyPath = join(homeDir, "Auth", "api-keys.json");
    await mkdir(join(homeDir, "Auth"), { recursive: true });
    const issuedKey = await Effect.runPromise(
      createIssuedApiKeyStore({ path: sharedKeyPath }).issue({
        subjectId: userA,
        orgId: orgA,
        role: "admin",
        scope: ["execute"],
      })
    );
    const crossOrgExit = await Effect.runPromiseExit(
      revokeManagedKeyEffect({
        keyId: issuedKey.record.id,
        orgId: orgB,
        actor: "attacker@orgb.test",
        env: singleTenantEnv,
      })
    );
    expect(crossOrgExit._tag).toBe("Failure");

    // 4. Real T44 document job queue (1 waiting job + 1 failed job after expired max-retry lease)
    const waitingJob = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: {
          mode: "supabase",
          userId: userA,
          email: "admin-a@metrics.test",
          displayName: "Admin A",
          role: "Org admin",
          initials: "AA",
          orgId: orgA,
          orgName: "Metrics Org A",
          planLabel: "Internal",
        },
        filename: "scan.pdf",
        bytes: Buffer.from("%PDF-1.4\n"),
        contentType: "application/pdf",
        visibility: "org",
        env: process.env,
      })
    );
    expect(waitingJob.status).toBe("waiting");

    // Plant an expired max-retries job file and run real recovery so it transitions to failed
    const jobsDir = join(homeDir, "orgs", orgA, "Auth", "document-jobs");
    await mkdir(jobsDir, { recursive: true });
    const expiredIso = new Date(Date.now() - 120_000).toISOString();
    await writeFile(
      join(jobsDir, "docjob_fail_real.json"),
      JSON.stringify({
        id: "docjob_fail_real",
        orgId: orgA,
        uploaderUserId: userA,
        fileName: "broken.pdf",
        ext: ".pdf",
        fileSizeBytes: 64,
        sha256: "c".repeat(64),
        visibility: "company",
        status: "reading",
        retries: 2,
        leaseOwner: "dead-worker",
        leaseExpiresAt: expiredIso,
        createdAt: expiredIso,
        updatedAt: expiredIso,
      }),
      "utf8"
    );
    const recovered = await Effect.runPromise(
      recoverInterruptedDocumentJobsEffect({ orgId: orgA, env: process.env })
    );
    expect(recovered.failed).toBe(1);

    // 5. Real Stripe webhook invalid signature + failed delivery backlog
    await expect(
      verifyAndProcessStripeWebhook({
        payload: "{}",
        signature: "t=0,v1=invalid",
        secret: "whsec_real_test",
        env: process.env,
      })
    ).rejects.toThrow();
    await recordStripeWebhookFailure("evt_backlog_real_1", process.env);

    // Scrape REAL GET /api/metrics with Bearer token in hosted mode and assert ALL 7 metrics are populated!
    const res = await getMetrics(
      new Request("http://127.0.0.1:3040/api/metrics", {
        headers: { Authorization: "Bearer real_routes_metrics_tok" },
      })
    );
    expect(res.status).toBe(200);
    const text = await res.text();

    expect(text).toContain('clawql_agent_turns_total{turn_type="local_model",outcome="ok"} 1');
    expect(text).toContain('clawql_agent_turns_total{turn_type="local_model",outcome="error"} 1');
    expect(text).toContain('clawql_cross_org_refusals_total{surface="keys"} 1');
    expect(text).toContain('clawql_runner_events_total{event_type="events",outcome="ok"} 1');
    expect(text).toContain('clawql_runner_events_failed_total{reason="auth"} 1');
    expect(text).toContain('clawql_runner_events_failed_total{reason="validation"} 1');
    expect(text).toContain("clawql_runners_connected 1");
    expect(text).toContain("clawql_document_jobs_waiting 1");
    expect(text).toContain("clawql_document_jobs_failed 1");
    expect(text).toContain('clawql_document_jobs_failed_total{stage="extract"} 1');
    expect(text).toMatch(/clawql_document_jobs_oldest_waiting_age_seconds [0-9.]+/);
    expect(text).toContain(
      'clawql_webhook_failures_total{provider="stripe",reason="invalid_signature"} 1'
    );
    expect(text).toContain("clawql_billing_webhook_backlog 1");
  });
});
