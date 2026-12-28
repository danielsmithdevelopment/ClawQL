import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import {
  recordAgentTurnMetric,
  recordAuditChainCheckMetric,
  recordAuditRecordUnsavedMetric,
  recordCrossOrgRefusalMetric,
  recordDocumentJobFailureMetric,
  recordHttpRequestMetric,
  recordRunnerEventMetric,
  recordSignInMetric,
  recordWebhookMetric,
  renderLaunchPrometheusMetrics,
  resetLaunchPrometheusMetricsForTests,
  setBackupAgeMetric,
  setBillingWebhookBacklogMetric,
  setConnectedRunnersMetric,
  setDependencyHealthMetric,
  setDiskSpaceMetric,
  setDocumentJobQueueMetrics,
  setSignInServiceUpMetric,
  setTlsCertExpiryMetric,
} from "./launch-metrics.js";
import {
  collectBackupAgeMetricsEffect,
  collectDiskSpaceMetricsEffect,
  collectTlsCertExpiryMetricsEffect,
} from "./system-probes.js";
import {
  normalizeTelemetryRoute,
  sanitizeErrorForTelemetry,
  sanitizeLogRecordForTelemetry,
} from "./telemetry-sanitize.js";

describe("T31 launch metrics & telemetry sanitization", () => {
  beforeEach(() => {
    resetLaunchPrometheusMetricsForTests();
  });

  it("emits every required T31 Step 1 metric in Prometheus exposition format", async () => {
    recordHttpRequestMetric({
      service: "console",
      route: "/api/managed/agent-chat?threadId=secret_canary_thread",
      method: "POST",
      statusCode: 500,
      durationMs: 245,
    });
    recordSignInMetric({ method: "password", outcome: "invalid_credentials" });
    setSignInServiceUpMetric(true);
    recordAgentTurnMetric({ turnType: "cloud_model", outcome: "ok", durationMs: 850 });
    recordAgentTurnMetric({ turnType: "runner", outcome: "error", durationMs: 120 });
    setDocumentJobQueueMetrics({ waiting: 4, failed: 1, oldestWaitingAgeSeconds: 185 });
    recordDocumentJobFailureMetric("ocr");
    setConnectedRunnersMetric(12);
    recordRunnerEventMetric({ eventType: "events", outcome: "error", failureReason: "seq_gap" });
    recordWebhookMetric({ provider: "stripe", outcome: "error" });
    setBillingWebhookBacklogMetric(3);
    setDependencyHealthMetric({ dependency: "postgres", up: true, durationMs: 4 });
    setDependencyHealthMetric({ dependency: "nats", up: true, durationMs: 2 });
    setDependencyHealthMetric({ dependency: "vault", up: false, durationMs: 15 });
    setDiskSpaceMetric({ mount: "clawql_home", totalBytes: 1000, freeBytes: 150 });
    setTlsCertExpiryMetric({ cert: "gateway_tls", expirySeconds: 86400 * 30 });
    recordAuditChainCheckMetric({ ok: true, entries: 42 });
    recordAuditRecordUnsavedMetric("approval");
    setBackupAgeMetric({ lastSuccessTimestampSeconds: 1_700_000_000, nowSeconds: 1_700_003_600 });
    recordCrossOrgRefusalMetric("documents");

    const { body, contentType } = await renderLaunchPrometheusMetrics();
    expect(contentType).toContain("text/plain");

    const requiredMetricNames = [
      "clawql_http_requests_total",
      "clawql_http_request_errors_total",
      "clawql_http_request_duration_seconds",
      "clawql_signin_attempts_total",
      "clawql_signin_failures_total",
      "clawql_signin_service_up",
      "clawql_agent_turns_total",
      "clawql_agent_turn_duration_seconds",
      "clawql_document_jobs_waiting",
      "clawql_document_jobs_failed",
      "clawql_document_jobs_failed_total",
      "clawql_document_jobs_oldest_waiting_age_seconds",
      "clawql_runners_connected",
      "clawql_runner_events_total",
      "clawql_runner_events_failed_total",
      "clawql_webhooks_total",
      "clawql_webhook_failures_total",
      "clawql_billing_webhook_backlog",
      "clawql_dependency_up",
      "clawql_dependency_check_duration_seconds",
      "clawql_disk_usage_ratio",
      "clawql_disk_free_bytes",
      "clawql_disk_total_bytes",
      "clawql_tls_cert_expiry_seconds",
      "clawql_audit_chain_check_ok",
      "clawql_audit_chain_check_failures_total",
      "clawql_audit_record_unsaved_total",
      "clawql_audit_chain_entries",
      "clawql_backup_last_success_timestamp_seconds",
      "clawql_backup_age_seconds",
      "clawql_cross_org_refusals_total",
    ];

    for (const metricName of requiredMetricNames) {
      expect(body).toContain(metricName);
    }

    expect(body).not.toContain("secret_canary_thread");
    expect(body).toContain('clawql_disk_usage_ratio{mount="clawql_home"} 0.85');
    expect(body).toContain("clawql_backup_age_seconds 3600");
    expect(body).toContain('clawql_cross_org_refusals_total{surface="documents"} 1');
  });

  it("strips customer content from arbitrary labels, routes, logs, and errors", async () => {
    const canary = "CANARY_ZERO_LEAK_9f2a7c";

    recordHttpRequestMetric({
      service: canary,
      route: `/api/managed/documents/${canary}.pdf`,
      method: canary,
      statusCode: 500,
      durationMs: 12,
    });
    recordSignInMetric({ method: canary, outcome: canary });
    recordAgentTurnMetric({ turnType: canary, outcome: canary });
    recordRunnerEventMetric({ eventType: canary, outcome: canary, failureReason: canary });
    recordWebhookMetric({ provider: canary, outcome: canary });
    recordAuditRecordUnsavedMetric(canary);
    recordCrossOrgRefusalMetric(canary);

    const { body } = await renderLaunchPrometheusMetrics();
    expect(body).not.toContain(canary);

    expect(normalizeTelemetryRoute(`/api/managed/documents/${canary}`)).toBe(
      "/api/managed/documents"
    );

    const errWithCanary = new TypeError(`Failed while reading note: ${canary}`);
    const safeErr = sanitizeErrorForTelemetry(errWithCanary);
    expect(safeErr).toEqual({ errorName: "TypeError", errorCode: "unknown" });
    expect(JSON.stringify(safeErr)).not.toContain(canary);

    const safeLog = sanitizeLogRecordForTelemetry({
      event: "chat.turn.failed",
      service: "console",
      route: `/api/managed/agent-chat/${canary}`,
      prompt: `Secret user prompt ${canary}`,
      documentBody: `Uploaded scan ${canary}`,
      toolOutput: `Tool returned ${canary}`,
      noteText: `Private note ${canary}`,
      statusCode: 500,
      durationMs: 44,
    });
    expect(JSON.stringify(safeLog)).not.toContain(canary);
    expect(safeLog.route).toBe("/api/managed/agent-chat");
    expect(safeLog.statusCode).toBe(500);
  });

  it("probes real disk space, backup status file, and X.509 certificate expiry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-probes-"));
    try {
      const statusPath = join(dir, "last-backup-status.json");
      writeFileSync(
        statusPath,
        JSON.stringify({
          lastSuccessTimestampSeconds: 1_700_000_000,
          createdAt: "2023-11-14T22:13:20Z",
        })
      );

      const certPath = join(dir, "test-cert.pem");
      const keyPath = join(dir, "test-key.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-days",
          "10",
          "-nodes",
          "-subj",
          "/CN=probe.test.local",
        ],
        { stdio: "ignore" }
      );

      await Effect.runPromise(
        Effect.all([
          collectDiskSpaceMetricsEffect([{ mount: "tmp", path: dir }]),
          collectBackupAgeMetricsEffect({ statusPath, nowSeconds: 1_700_007_200 }),
          collectTlsCertExpiryMetricsEffect([{ cert: "gateway_tls", path: certPath }]),
        ])
      );

      const { body } = await renderLaunchPrometheusMetrics();
      expect(body).toMatch(/clawql_disk_total_bytes\{mount="tmp"\} [1-9]\d*/);
      expect(body).toContain("clawql_backup_age_seconds 7200");
      expect(body).toMatch(/clawql_tls_cert_expiry_seconds\{cert="gateway_tls"\} [1-9]\d*/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
