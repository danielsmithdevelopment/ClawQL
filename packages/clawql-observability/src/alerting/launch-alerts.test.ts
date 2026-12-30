import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  recordAgentTurnMetric,
  recordAuditChainCheckMetric,
  recordAuditRecordUnsavedMetric,
  recordCrossOrgRefusalMetric,
  recordHttpRequestMetric,
  recordRunnerEventMetric,
  recordWebhookMetric,
  renderLaunchPrometheusMetrics,
  resetLaunchPrometheusMetricsForTests,
  setAuditUploadMetrics,
  setWormAppendFailuresMetric,
  setBackupAgeMetric,
  setBillingWebhookBacklogMetric,
  setDependencyHealthMetric,
  setDiskSpaceMetric,
  setDocumentJobQueueMetrics,
  setSignInServiceUpMetric,
  setTlsCertExpiryMetric,
} from "clawql-api";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import { evaluateLaunchAlertsEffect } from "./launch-alert-evaluator.js";
import { loadObservabilityAlertRulesEffect } from "./service.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const launchAlertsPath = join(repoRoot, "manifests/monitoring/alerts/clawql-launch-alerts.yaml");
const helmPrometheusRulePath = join(
  repoRoot,
  "manifests/charts/clawql-mcp/templates/launch-alerts-prometheusrule.yaml"
);

const REQUIRED_LAUNCH_ALERTS = [
  "ClawQLSignInDown",
  "ClawQLHighErrorRate",
  "ClawQLChatFailing",
  "ClawQLBillingWebhooksFailing",
  "ClawQLDocumentQueueStalled",
  "ClawQLRunnerEventFailuresHigh",
  "ClawQLAuditChainCheckFailed",
  "ClawQLAuditRecordUnsaved",
  "ClawQLWormAppendFailing",
  "ClawQLAuditUploadBehind",
  "ClawQLCrossOrgRefusalDetected",
  "ClawQLBackupTooOld",
  "ClawQLDiskUsageHigh",
  "ClawQLDatabaseDown",
  "ClawQLNatsDown",
  "ClawQLVaultDownOrSealed",
  "ClawQLTlsCertExpiringSoon",
] as const;

async function seedHealthyBaseline(): Promise<string> {
  resetLaunchPrometheusMetricsForTests();
  setSignInServiceUpMetric(true);
  for (let i = 0; i < 200; i += 1) {
    recordHttpRequestMetric({
      service: "console",
      route: "/api/managed/agent-chat",
      method: "POST",
      statusCode: 200,
      durationMs: 25,
    });
  }
  for (let i = 0; i < 40; i += 1) {
    recordAgentTurnMetric({ turnType: "cloud_model", outcome: "ok", durationMs: 400 });
  }
  recordWebhookMetric({ provider: "stripe", outcome: "ok" });
  setBillingWebhookBacklogMetric(0);
  setDocumentJobQueueMetrics({ waiting: 2, failed: 0, oldestWaitingAgeSeconds: 30 });
  recordRunnerEventMetric({ eventType: "events", outcome: "ok" });
  recordAuditChainCheckMetric({ ok: true, entries: 100 });
  setAuditUploadMetrics({ waiting: 3, oldestSeconds: 2 });
  setBackupAgeMetric({ lastSuccessTimestampSeconds: 1_750_000_000, nowSeconds: 1_750_003_600 });
  setDiskSpaceMetric({ mount: "clawql_home", totalBytes: 1_000_000, freeBytes: 500_000 });
  setDependencyHealthMetric({ dependency: "postgres", up: true, durationMs: 2 });
  setDependencyHealthMetric({ dependency: "nats", up: true, durationMs: 1 });
  setDependencyHealthMetric({ dependency: "vault", up: true, durationMs: 3 });
  setTlsCertExpiryMetric({ cert: "gateway_tls", expirySeconds: 86400 * 60 });

  return (await renderLaunchPrometheusMetrics()).body;
}

describe("T31 Step 2 — Launch alert rules, runbook links, and live firing verification", () => {
  beforeEach(() => {
    resetLaunchPrometheusMetricsForTests();
  });

  it("loads every launch alert rule, validates all runbooks exist on disk, and matches Helm template parity", async () => {
    const rulesFile = await Effect.runPromise(loadObservabilityAlertRulesEffect(launchAlertsPath));
    const allRules = rulesFile.groups.flatMap((g) => g.rules);
    const alertNames = allRules.map((r) => r.alert);

    for (const required of REQUIRED_LAUNCH_ALERTS) {
      expect(alertNames).toContain(required);
    }

    const helmTemplate = readFileSync(helmPrometheusRulePath, "utf8");
    for (const rule of allRules) {
      const runbookPath = rule.annotations?.runbook_path ?? "";
      const runbookUrl = rule.annotations?.runbook_url ?? "";
      expect(runbookPath, `alert ${rule.alert} missing runbook_path`).toMatch(
        /^docs\/runbooks\/[a-z0-9-]+\.md$/
      );
      expect(runbookUrl, `alert ${rule.alert} missing runbook_url`).toContain(runbookPath);
      expect(
        existsSync(join(repoRoot, runbookPath)),
        `runbook ${runbookPath} for alert ${rule.alert} does not exist`
      ).toBe(true);
      expect(helmTemplate, `Helm PrometheusRule missing alert ${rule.alert}`).toContain(
        `alert: ${rule.alert}`
      );
    }
  });

  it("keeps ALL launch alerts silent when system metrics are healthy", async () => {
    const rulesFile = await Effect.runPromise(loadObservabilityAlertRulesEffect(launchAlertsPath));
    const before = await seedHealthyBaseline();
    // Advance normal healthy traffic with zero failures
    for (let i = 0; i < 200; i += 1) {
      recordHttpRequestMetric({
        service: "console",
        route: "/api/managed/agent-chat",
        method: "POST",
        statusCode: 200,
        durationMs: 20,
      });
    }
    recordAgentTurnMetric({ turnType: "cloud_model", outcome: "ok", durationMs: 300 });
    recordWebhookMetric({ provider: "stripe", outcome: "ok" });
    const after = (await renderLaunchPrometheusMetrics()).body;

    const evaluated = await Effect.runPromise(
      evaluateLaunchAlertsEffect({
        rulesFile,
        beforeMetricsText: before,
        afterMetricsText: after,
        windowSeconds: 300,
      })
    );
    expect(evaluated.length).toBe(REQUIRED_LAUNCH_ALERTS.length);
    const firing = evaluated.filter((r) => r.firing).map((r) => r.alert);
    expect(firing).toEqual([]);
  });

  const faultScenarios: ReadonlyArray<{
    readonly expectedAlert: (typeof REQUIRED_LAUNCH_ALERTS)[number];
    readonly trigger: () => void;
  }> = [
    {
      expectedAlert: "ClawQLSignInDown",
      trigger: () => setSignInServiceUpMetric(false),
    },
    {
      expectedAlert: "ClawQLHighErrorRate",
      trigger: () => {
        for (let i = 0; i < 100; i += 1) {
          recordHttpRequestMetric({
            service: "gateway",
            route: "/mcp",
            method: "POST",
            statusCode: 200,
            durationMs: 10,
          });
        }
        // 2 errors out of 102 requests = 1.96% > 0.5%
        for (let i = 0; i < 2; i += 1) {
          recordHttpRequestMetric({
            service: "gateway",
            route: "/mcp",
            method: "POST",
            statusCode: 500,
            durationMs: 15,
          });
        }
      },
    },
    {
      expectedAlert: "ClawQLChatFailing",
      trigger: () => {
        for (let i = 0; i < 8; i += 1) {
          recordAgentTurnMetric({ turnType: "cloud_model", outcome: "ok", durationMs: 250 });
        }
        for (let i = 0; i < 2; i += 1) {
          recordAgentTurnMetric({ turnType: "cloud_model", outcome: "error", durationMs: 100 });
        }
      },
    },
    {
      expectedAlert: "ClawQLBillingWebhooksFailing",
      trigger: () => {
        recordWebhookMetric({ provider: "stripe", outcome: "error" });
        setBillingWebhookBacklogMetric(4);
      },
    },
    {
      expectedAlert: "ClawQLDocumentQueueStalled",
      trigger: () => {
        setDocumentJobQueueMetrics({ waiting: 5, failed: 0, oldestWaitingAgeSeconds: 615 });
      },
    },
    {
      expectedAlert: "ClawQLRunnerEventFailuresHigh",
      trigger: () => {
        // 40 failures over 300s = 0.133/s > 0.1/s
        for (let i = 0; i < 40; i += 1) {
          recordRunnerEventMetric({
            eventType: "events",
            outcome: "error",
            failureReason: "storage",
          });
        }
      },
    },
    {
      expectedAlert: "ClawQLAuditChainCheckFailed",
      trigger: () => {
        recordAuditChainCheckMetric({ ok: false, entries: 100 });
      },
    },
    {
      expectedAlert: "ClawQLAuditRecordUnsaved",
      trigger: () => {
        recordAuditRecordUnsavedMetric("approval");
      },
    },
    {
      expectedAlert: "ClawQLWormAppendFailing",
      trigger: () => {
        setWormAppendFailuresMetric(Number.MAX_SAFE_INTEGER);
      },
    },
    {
      expectedAlert: "ClawQLAuditUploadBehind",
      trigger: () => {
        setAuditUploadMetrics({ waiting: 40, oldestSeconds: 700 });
      },
    },
    {
      expectedAlert: "ClawQLCrossOrgRefusalDetected",
      trigger: () => {
        // Even a SINGLE cross-org refusal MUST fire immediately
        recordCrossOrgRefusalMetric("console");
      },
    },
    {
      expectedAlert: "ClawQLBackupTooOld",
      trigger: () => {
        // 27 hours = 97,200s > 26h (93,600s)
        setBackupAgeMetric({
          lastSuccessTimestampSeconds: 1_750_000_000,
          nowSeconds: 1_750_097_200,
        });
      },
    },
    {
      expectedAlert: "ClawQLDiskUsageHigh",
      trigger: () => {
        // 85% > 80%
        setDiskSpaceMetric({ mount: "clawql_home", totalBytes: 1_000_000, freeBytes: 150_000 });
      },
    },
    {
      expectedAlert: "ClawQLDatabaseDown",
      trigger: () => {
        setDependencyHealthMetric({ dependency: "postgres", up: false, durationMs: 500 });
      },
    },
    {
      expectedAlert: "ClawQLNatsDown",
      trigger: () => {
        setDependencyHealthMetric({ dependency: "nats", up: false, durationMs: 500 });
      },
    },
    {
      expectedAlert: "ClawQLVaultDownOrSealed",
      trigger: () => {
        setDependencyHealthMetric({ dependency: "vault", up: false, durationMs: 500 });
      },
    },
    {
      expectedAlert: "ClawQLTlsCertExpiringSoon",
      trigger: () => {
        // 7 days remaining < 14 days (1,209,600s)
        setTlsCertExpiryMetric({ cert: "gateway_tls", expirySeconds: 86400 * 7 });
      },
    },
  ];

  for (const scenario of faultScenarios) {
    it(`fires ${scenario.expectedAlert} when triggered and keeps unrelated alerts silent`, async () => {
      const rulesFile = await Effect.runPromise(
        loadObservabilityAlertRulesEffect(launchAlertsPath)
      );
      const before = await seedHealthyBaseline();

      scenario.trigger();

      const after = (await renderLaunchPrometheusMetrics()).body;
      const evaluated = await Effect.runPromise(
        evaluateLaunchAlertsEffect({
          rulesFile,
          beforeMetricsText: before,
          afterMetricsText: after,
          windowSeconds: 300,
        })
      );

      const firing = evaluated.filter((r) => r.firing).map((r) => r.alert);
      expect(firing).toEqual([scenario.expectedAlert]);
    });
  }

  it("fires absent() alerts for sign-in, database, NATS, Vault, and backup age when metrics are completely missing", async () => {
    const rulesFile = await Effect.runPromise(loadObservabilityAlertRulesEffect(launchAlertsPath));
    const evaluated = await Effect.runPromise(
      evaluateLaunchAlertsEffect({
        rulesFile,
        beforeMetricsText: "",
        afterMetricsText: "",
        windowSeconds: 300,
      })
    );

    const firing = evaluated
      .filter((r) => r.firing)
      .map((r) => r.alert)
      .sort();
    expect(firing).toEqual(
      [
        "ClawQLBackupTooOld",
        "ClawQLDatabaseDown",
        "ClawQLNatsDown",
        "ClawQLSignInDown",
        "ClawQLVaultDownOrSealed",
      ].sort()
    );
  });
});
