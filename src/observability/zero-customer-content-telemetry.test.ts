import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  recordAgentTurnMetric,
  recordAuditRecordUnsavedMetric,
  recordCrossOrgRefusalMetric,
  recordDocumentJobFailureMetric,
  recordHttpRequestMetric,
  recordRunnerEventMetric,
  recordSignInMetric,
  recordWebhookMetric,
  renderPrometheusMetrics,
  resetLaunchPrometheusMetricsForTests,
  sanitizeErrorForTelemetry,
  sanitizeLogRecordForTelemetry,
  setDocumentJobQueueMetrics,
} from "clawql-api";
import {
  evaluateLaunchAlertsEffect,
  loadObservabilityAlertRulesEffect,
} from "clawql-observability";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { wrapMcpToolHandler } from "./otel-tracing.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../..");
const launchAlertsPath = join(repoRoot, "manifests/monitoring/alerts/clawql-launch-alerts.yaml");

describe("T31 Step 3 — Zero customer content in logs, metrics, traces, and alerts", () => {
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;

  beforeEach(() => {
    resetLaunchPrometheusMetricsForTests();
    vi.stubEnv("CLAWQL_ENABLE_OTEL_TRACING", "1");
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    provider.register();
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    vi.unstubAllEnvs();
    resetLaunchPrometheusMetricsForTests();
  });

  const hex = (bytes: number): string => randomBytes(bytes).toString("hex");

  // SEC-14: a document word, then every kind of token, key and pairing code we hand out or store.
  it.each([
    ["a unique canary", `CANARY_T31_${hex(12)}`],
    ["an API key", `cqk_${hex(8)}_${hex(16)}`],
    ["a computer pairing code", `clpair_${hex(6)}.${hex(16)}`],
    ["a computer token", `clrnr_${hex(6)}.rnr_${hex(8)}.${hex(16)}`],
    ["a GitHub token", `ghp_${hex(18)}`],
    ["a Slack token", `xoxb-${hex(12)}`],
    ["a Vault token", `hvs.${hex(12)}`],
    ["a Stripe key", `sk_test_${hex(12)}`],
    ["a session token", `eyJhbGciOiJIUzI1NiJ9.${hex(12)}.${hex(16)}`],
  ])(
    "emits zero occurrences of %s injected into uploaded docs, notes, chat prompts, and tool outputs across logs, metrics, traces, and alerts",
    async (_kind, canary) => {
      const capturedLogs: Array<Record<string, string | number | boolean>> = [];

      const emitTelemetryLog = (raw: Record<string, unknown>) => {
        capturedLogs.push(sanitizeLogRecordForTelemetry(raw));
      };

      const beforeMetrics = (await renderPrometheusMetrics()).body;

      // 1. Uploaded document containing the canary in filename, text body, and OCR failure
      const uploadedDoc = {
        filename: `quarterly-contract-${canary}.pdf`,
        body: `Confidential uploaded document contents: ${canary}`,
      };
      const docError = new Error(`OCR failed for ${uploadedDoc.filename}: ${uploadedDoc.body}`);
      const safeDocErr = sanitizeErrorForTelemetry(docError);
      recordHttpRequestMetric({
        service: "console",
        route: `/api/managed/documents/${uploadedDoc.filename}?note=${canary}`,
        method: "POST",
        statusCode: 500,
        durationMs: 140,
      });
      recordDocumentJobFailureMetric(canary);
      setDocumentJobQueueMetrics({ waiting: 3, failed: 1, oldestWaitingAgeSeconds: 720 });
      emitTelemetryLog({
        event: "document.job.failed",
        service: "console",
        route: `/api/managed/documents/${uploadedDoc.filename}`,
        filename: uploadedDoc.filename,
        documentBody: uploadedDoc.body,
        errorMessage: docError.message,
        errorName: safeDocErr.errorName,
        errorCode: safeDocErr.errorCode,
        statusCode: 500,
        durationMs: 140,
      });

      // 2. Customer note containing the canary (save + recall + cross-org refusal)
      const note = {
        title: `Board notes ${canary}`,
        content: `Private customer note body containing ${canary}`,
      };
      const noteTool = wrapMcpToolHandler("memory_ingest", async () => ({
        stored: true,
        noteText: note.content,
      }));
      const noteResult = await noteTool();
      expect(noteResult.noteText).toContain(canary);
      recordCrossOrgRefusalMetric(`notes_${canary}`);
      emitTelemetryLog({
        event: "memory.note.refused",
        service: "console",
        route: `/api/managed/memory?q=${canary}`,
        title: note.title,
        content: note.content,
        surface: "console",
        statusCode: 403,
      });

      // 3. Chat prompt containing the canary (both successful and failed turns + unsaved audit)
      const chatPrompt = `Summarize merger terms for ${canary} right now.`;
      const chatErr = new RangeError(`Upstream rejected prompt: ${chatPrompt}`);
      const safeChatErr = sanitizeErrorForTelemetry(chatErr);
      recordAgentTurnMetric({ turnType: "cloud_model", outcome: "error", durationMs: 420 });
      recordAgentTurnMetric({ turnType: canary, outcome: "error", durationMs: 310 });
      recordAuditRecordUnsavedMetric(`approval_${canary}`);
      recordSignInMetric({ method: "password", outcome: `failed_${canary}` });
      recordWebhookMetric({ provider: "stripe", outcome: `err_${canary}` });
      recordRunnerEventMetric({
        eventType: "events",
        outcome: "error",
        failureReason: `bad_${canary}`,
      });
      emitTelemetryLog({
        event: "agent.turn.failed",
        service: "console",
        route: `/api/managed/agent-chat?prompt=${encodeURIComponent(chatPrompt)}`,
        prompt: chatPrompt,
        messages: [{ role: "user", content: chatPrompt }],
        errorName: safeChatErr.errorName,
        errorCode: safeChatErr.errorCode,
        turnType: "cloud_model",
        outcome: "error",
        durationMs: 420,
      });

      // 4. MCP tool output containing the canary (both returned output and thrown tool error)
      const toolOk = wrapMcpToolHandler("execute", async () => ({
        toolOutput: `API returned confidential record ${canary}`,
      }));
      const okRes = await toolOk();
      expect(okRes.toolOutput).toContain(canary);

      const toolFail = wrapMcpToolHandler("search", async () => {
        throw new TypeError(`Tool output overflow with secret payload: ${canary}`);
      });
      await expect(toolFail()).rejects.toThrow(canary);

      emitTelemetryLog({
        event: "mcp.tool.error",
        service: "gateway",
        route: `/mcp?toolOutput=${canary}`,
        toolOutput: `API returned confidential record ${canary}`,
        errorName: "TypeError",
        errorCode: "unknown",
        statusCode: 500,
      });

      // Gather ALL 4 telemetry channels: logs, metrics, traces, and alert payloads
      const afterMetrics = (await renderPrometheusMetrics()).body;
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans.length).toBeGreaterThanOrEqual(3);

      const rulesFile = await Effect.runPromise(
        loadObservabilityAlertRulesEffect(launchAlertsPath)
      );
      const alerts = await Effect.runPromise(
        evaluateLaunchAlertsEffect({
          rulesFile,
          beforeMetricsText: beforeMetrics,
          afterMetricsText: afterMetrics,
          windowSeconds: 300,
        })
      );
      const firingAlerts = alerts.filter((a) => a.firing);
      expect(firingAlerts.map((a) => a.alert)).toEqual(
        expect.arrayContaining([
          "ClawQLHighErrorRate",
          "ClawQLChatFailing",
          "ClawQLDocumentQueueStalled",
          "ClawQLAuditRecordUnsaved",
          "ClawQLCrossOrgRefusalDetected",
        ])
      );

      const serializedLogs = JSON.stringify(capturedLogs);
      const serializedMetrics = afterMetrics;
      const serializedTraces = JSON.stringify(
        spans.map((s) => ({
          name: s.name,
          attributes: s.attributes,
          status: s.status,
          events: s.events,
        }))
      );
      const serializedAlerts = JSON.stringify(firingAlerts);

      const needle = canary.toLowerCase();
      expect(serializedLogs.toLowerCase()).not.toContain(needle);
      expect(serializedMetrics.toLowerCase()).not.toContain(needle);
      expect(serializedTraces.toLowerCase()).not.toContain(needle);
      expect(serializedAlerts.toLowerCase()).not.toContain(needle);
    }
  );
});
