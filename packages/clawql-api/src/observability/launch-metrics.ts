/**
 * T31 Step 1 — Launch & Operations Prometheus Metrics Registry.
 *
 * Emits all required production SLO, queue, dependency, security, and backup
 * metrics with strictly allowlisted low-cardinality labels (zero customer content):
 *
 * 1. Request errors & latency (`clawql_http_requests_total`, `clawql_http_request_errors_total`, `clawql_http_request_duration_seconds`)
 * 2. Sign-in failures & health (`clawql_signin_attempts_total`, `clawql_signin_failures_total`, `clawql_signin_service_up`)
 * 3. Turn success by type (`clawql_agent_turns_total`, `clawql_agent_turn_duration_seconds`)
 * 4. Document jobs (T44) (`clawql_document_jobs_waiting`, `clawql_document_jobs_failed`, `clawql_document_jobs_failed_total`, `clawql_document_jobs_oldest_waiting_age_seconds`)
 * 5. Connected runners & failed runner events (`clawql_runners_connected`, `clawql_runner_events_total`, `clawql_runner_events_failed_total`)
 * 6. Webhook failures & billing backlog (`clawql_webhooks_total`, `clawql_webhook_failures_total`, `clawql_billing_webhook_backlog`)
 * 7. DB / NATS / Vault health (`clawql_dependency_up`, `clawql_dependency_check_duration_seconds`)
 * 8. Disk space (`clawql_disk_usage_ratio`, `clawql_disk_free_bytes`, `clawql_disk_total_bytes`)
 * 9. Certificate expiry (`clawql_tls_cert_expiry_seconds`)
 * 10. Audit chain check & unsaved audit records (T45) (`clawql_audit_chain_check_ok`, `clawql_audit_chain_check_failures_total`, `clawql_audit_record_unsaved_total`, `clawql_audit_chain_entries`, `clawql_audit_worm_append_failures_total`, `clawql_audit_upload_waiting`, `clawql_audit_upload_oldest_seconds`)
 * 11. Backup age (`clawql_backup_last_success_timestamp_seconds`, `clawql_backup_age_seconds`)
 * 12. Cross-org refusals (`clawql_cross_org_refusals_total`)
 */

import { createRequire } from "node:module";
import { Effect } from "effect";

import { allowlistLabel, normalizeTelemetryRoute } from "./telemetry-sanitize.js";

const requireProm = createRequire(import.meta.url);

type PromClient = typeof import("prom-client");
type Registry = InstanceType<PromClient["Registry"]>;
type Counter = InstanceType<PromClient["Counter"]>;
type Gauge = InstanceType<PromClient["Gauge"]>;
type Histogram = InstanceType<PromClient["Histogram"]>;

export type LaunchServiceName = "console" | "gateway";
export type LaunchSignInMethod = "password" | "sso" | "magic" | "passkey" | "session" | "other";
export type LaunchSignInOutcome =
  "ok" | "invalid_credentials" | "rate_limited" | "provider_error" | "unavailable" | "other";
export type LaunchTurnType =
  "cloud_model" | "runner" | "local_model" | "document_qa" | "tool_call" | "stream" | "other";
export type LaunchTurnOutcome = "ok" | "error" | "timeout" | "cancelled" | "blocked" | "other";
export type LaunchDocumentJobStage = "upload" | "extract" | "ocr" | "office" | "index" | "other";
export type LaunchRunnerEventType =
  "hello" | "commands" | "events" | "preview_frame" | "pair" | "other";
export type LaunchRunnerOutcome = "ok" | "error" | "rejected";
export type LaunchRunnerFailureReason =
  "auth" | "seq_gap" | "payload_too_large" | "validation" | "storage" | "other";
export type LaunchWebhookProvider =
  "stripe" | "github" | "nextcloud" | "coneshare" | "langfuse" | "other";
export type LaunchWebhookOutcome = "ok" | "error" | "invalid_signature" | "rate_limited" | "other";
export type LaunchDependencyName = "postgres" | "nats" | "vault" | "supabase";
export type LaunchMountName = "clawql_home" | "tmp" | "root";
export type LaunchCertName = "gateway_tls" | "grpc_tls" | "console_tls";
export type LaunchAuditSource =
  "console" | "gateway" | "approval" | "runner" | "impersonation" | "other";
export type LaunchCrossOrgSurface =
  "console" | "gateway" | "runner" | "documents" | "keys" | "audit" | "export" | "other";

const ALLOWED_SERVICES = new Set<LaunchServiceName>(["console", "gateway"]);
const ALLOWED_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "OTHER",
]);
const ALLOWED_SIGNIN_METHODS = new Set<LaunchSignInMethod>([
  "password",
  "sso",
  "magic",
  "passkey",
  "session",
  "other",
]);
const ALLOWED_SIGNIN_OUTCOMES = new Set<LaunchSignInOutcome>([
  "ok",
  "invalid_credentials",
  "rate_limited",
  "provider_error",
  "unavailable",
  "other",
]);
const ALLOWED_TURN_TYPES = new Set<LaunchTurnType>([
  "cloud_model",
  "runner",
  "local_model",
  "document_qa",
  "tool_call",
  "stream",
  "other",
]);
const ALLOWED_TURN_OUTCOMES = new Set<LaunchTurnOutcome>([
  "ok",
  "error",
  "timeout",
  "cancelled",
  "blocked",
  "other",
]);
const ALLOWED_DOC_STAGES = new Set<LaunchDocumentJobStage>([
  "upload",
  "extract",
  "ocr",
  "office",
  "index",
  "other",
]);
const ALLOWED_RUNNER_EVENTS = new Set<LaunchRunnerEventType>([
  "hello",
  "commands",
  "events",
  "preview_frame",
  "pair",
  "other",
]);
const ALLOWED_RUNNER_OUTCOMES = new Set<LaunchRunnerOutcome>(["ok", "error", "rejected"]);
const ALLOWED_RUNNER_REASONS = new Set<LaunchRunnerFailureReason>([
  "auth",
  "seq_gap",
  "payload_too_large",
  "validation",
  "storage",
  "other",
]);
const ALLOWED_WEBHOOK_PROVIDERS = new Set<LaunchWebhookProvider>([
  "stripe",
  "github",
  "nextcloud",
  "coneshare",
  "langfuse",
  "other",
]);
const ALLOWED_WEBHOOK_OUTCOMES = new Set<LaunchWebhookOutcome>([
  "ok",
  "error",
  "invalid_signature",
  "rate_limited",
  "other",
]);
const ALLOWED_DEPENDENCIES = new Set<LaunchDependencyName>([
  "postgres",
  "nats",
  "vault",
  "supabase",
]);
const ALLOWED_MOUNTS = new Set<LaunchMountName>(["clawql_home", "tmp", "root"]);
const ALLOWED_CERTS = new Set<LaunchCertName>(["gateway_tls", "grpc_tls", "console_tls"]);
const ALLOWED_AUDIT_SOURCES = new Set<LaunchAuditSource>([
  "console",
  "gateway",
  "approval",
  "runner",
  "impersonation",
  "other",
]);
const ALLOWED_CROSS_ORG_SURFACES = new Set<LaunchCrossOrgSurface>([
  "console",
  "gateway",
  "runner",
  "documents",
  "keys",
  "audit",
  "export",
  "other",
]);

function statusClassFromCode(statusCode: number): string {
  if (!Number.isFinite(statusCode)) return "other";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 100 && statusCode < 200) return "1xx";
  return "other";
}

function normalizeHttpMethod(method: string | undefined): string {
  const upper = (method ?? "").trim().toUpperCase();
  return ALLOWED_METHODS.has(upper) ? upper : "OTHER";
}

type LiveLaunchRegistry = {
  readonly registry: Registry;
  readonly httpRequestsTotal: Counter;
  readonly httpRequestErrorsTotal: Counter;
  readonly httpRequestDurationSeconds: Histogram;
  readonly signInAttemptsTotal: Counter;
  readonly signInFailuresTotal: Counter;
  readonly signInServiceUp: Gauge;
  readonly agentTurnsTotal: Counter;
  readonly agentTurnDurationSeconds: Histogram;
  readonly documentJobsWaiting: Gauge;
  readonly documentJobsFailed: Gauge;
  readonly documentJobsFailedTotal: Counter;
  readonly documentJobsOldestWaitingAgeSeconds: Gauge;
  readonly runnersConnected: Gauge;
  readonly runnerEventsTotal: Counter;
  readonly runnerEventsFailedTotal: Counter;
  readonly webhooksTotal: Counter;
  readonly webhookFailuresTotal: Counter;
  readonly billingWebhookBacklog: Gauge;
  readonly dependencyUp: Gauge;
  readonly dependencyCheckDurationSeconds: Histogram;
  readonly diskUsageRatio: Gauge;
  readonly diskFreeBytes: Gauge;
  readonly diskTotalBytes: Gauge;
  readonly tlsCertExpirySeconds: Gauge;
  readonly auditChainCheckOk: Gauge;
  readonly auditChainCheckFailuresTotal: Counter;
  readonly auditRecordUnsavedTotal: Counter;
  readonly auditChainEntries: Gauge;
  readonly auditWormAppendFailures: Counter;
  readonly auditUploadWaiting: Gauge;
  readonly auditUploadOldestSeconds: Gauge;
  readonly backupLastSuccessTimestampSeconds: Gauge;
  readonly backupAgeSeconds: Gauge;
  readonly crossOrgRefusalsTotal: Counter;
  readonly authFailuresLimitedTotal: Counter;
};

let liveLaunch: LiveLaunchRegistry | null = null;

function ensureLaunchRegistry(): LiveLaunchRegistry {
  if (liveLaunch) return liveLaunch;
  const prom = requireProm("prom-client") as PromClient;
  const registry = new prom.Registry();

  const httpRequestsTotal = new prom.Counter({
    name: "clawql_http_requests_total",
    help: "Total HTTP requests handled by console and gateway services.",
    labelNames: ["service", "route", "method", "status_class"],
    registers: [registry],
  });

  const httpRequestErrorsTotal = new prom.Counter({
    name: "clawql_http_request_errors_total",
    help: "Total HTTP 5xx server error responses by service and route.",
    labelNames: ["service", "route", "status_class"],
    registers: [registry],
  });

  const httpRequestDurationSeconds = new prom.Histogram({
    name: "clawql_http_request_duration_seconds",
    help: "HTTP request latency in seconds by service, normalized route, and method.",
    labelNames: ["service", "route", "method"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });

  const signInAttemptsTotal = new prom.Counter({
    name: "clawql_signin_attempts_total",
    help: "Total sign-in attempts by auth method and outcome.",
    labelNames: ["method", "outcome"],
    registers: [registry],
  });

  const signInFailuresTotal = new prom.Counter({
    name: "clawql_signin_failures_total",
    help: "Total sign-in failures by auth method and failure reason.",
    labelNames: ["method", "reason"],
    registers: [registry],
  });

  const signInServiceUp = new prom.Gauge({
    name: "clawql_signin_service_up",
    help: "Sign-in service availability (1 = up, 0 = down).",
    registers: [registry],
  });
  signInServiceUp.set(1);

  const agentTurnsTotal = new prom.Counter({
    name: "clawql_agent_turns_total",
    help: "Total agent chat turns by turn type and outcome.",
    labelNames: ["turn_type", "outcome"],
    registers: [registry],
  });

  const agentTurnDurationSeconds = new prom.Histogram({
    name: "clawql_agent_turn_duration_seconds",
    help: "Agent chat turn duration in seconds by turn type.",
    labelNames: ["turn_type"],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [registry],
  });

  const documentJobsWaiting = new prom.Gauge({
    name: "clawql_document_jobs_waiting",
    help: "Number of T44 document conversion jobs currently waiting in queue.",
    registers: [registry],
  });
  documentJobsWaiting.set(0);

  const documentJobsFailed = new prom.Gauge({
    name: "clawql_document_jobs_failed",
    help: "Number of T44 document conversion jobs currently in failed state.",
    registers: [registry],
  });
  documentJobsFailed.set(0);

  const documentJobsFailedTotal = new prom.Counter({
    name: "clawql_document_jobs_failed_total",
    help: "Cumulative failed T44 document conversion jobs by pipeline stage.",
    labelNames: ["stage"],
    registers: [registry],
  });

  const documentJobsOldestWaitingAgeSeconds = new prom.Gauge({
    name: "clawql_document_jobs_oldest_waiting_age_seconds",
    help: "Age in seconds of the oldest waiting T44 document conversion job (0 when queue is empty).",
    registers: [registry],
  });
  documentJobsOldestWaitingAgeSeconds.set(0);

  const runnersConnected = new prom.Gauge({
    name: "clawql_runners_connected",
    help: "Current count of online/connected remote runners.",
    registers: [registry],
  });
  runnersConnected.set(0);

  const runnerEventsTotal = new prom.Counter({
    name: "clawql_runner_events_total",
    help: "Total runner protocol events handled by event type and outcome.",
    labelNames: ["event_type", "outcome"],
    registers: [registry],
  });

  const runnerEventsFailedTotal = new prom.Counter({
    name: "clawql_runner_events_failed_total",
    help: "Total failed or rejected runner protocol events by reason.",
    labelNames: ["reason"],
    registers: [registry],
  });

  const webhooksTotal = new prom.Counter({
    name: "clawql_webhooks_total",
    help: "Total inbound webhook deliveries processed by provider and outcome.",
    labelNames: ["provider", "outcome"],
    registers: [registry],
  });

  const webhookFailuresTotal = new prom.Counter({
    name: "clawql_webhook_failures_total",
    help: "Total failed inbound webhook deliveries by provider and reason.",
    labelNames: ["provider", "reason"],
    registers: [registry],
  });

  const billingWebhookBacklog = new prom.Gauge({
    name: "clawql_billing_webhook_backlog",
    help: "Current count of unprocessed or failing billing webhooks.",
    registers: [registry],
  });
  billingWebhookBacklog.set(0);

  const dependencyUp = new prom.Gauge({
    name: "clawql_dependency_up",
    help: "External dependency health (1 = up, 0 = down) for postgres, nats, vault, and supabase.",
    labelNames: ["dependency"],
    registers: [registry],
  });

  const dependencyCheckDurationSeconds = new prom.Histogram({
    name: "clawql_dependency_check_duration_seconds",
    help: "Dependency health probe duration in seconds.",
    labelNames: ["dependency"],
    buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });

  const diskUsageRatio = new prom.Gauge({
    name: "clawql_disk_usage_ratio",
    help: "Filesystem used ratio (0.0 to 1.0) per monitored mount.",
    labelNames: ["mount"],
    registers: [registry],
  });

  const diskFreeBytes = new prom.Gauge({
    name: "clawql_disk_free_bytes",
    help: "Available filesystem bytes per monitored mount.",
    labelNames: ["mount"],
    registers: [registry],
  });

  const diskTotalBytes = new prom.Gauge({
    name: "clawql_disk_total_bytes",
    help: "Total filesystem bytes per monitored mount.",
    labelNames: ["mount"],
    registers: [registry],
  });

  const tlsCertExpirySeconds = new prom.Gauge({
    name: "clawql_tls_cert_expiry_seconds",
    help: "Seconds remaining until TLS certificate expiry.",
    labelNames: ["cert"],
    registers: [registry],
  });

  const auditChainCheckOk = new prom.Gauge({
    name: "clawql_audit_chain_check_ok",
    help: "Latest audit hash-chain verification result (1 = verified, 0 = failed).",
    registers: [registry],
  });
  auditChainCheckOk.set(1);

  const auditChainCheckFailuresTotal = new prom.Counter({
    name: "clawql_audit_chain_check_failures_total",
    help: "Total failed audit hash-chain verification runs.",
    registers: [registry],
  });

  const auditRecordUnsavedTotal = new prom.Counter({
    name: "clawql_audit_record_unsaved_total",
    help: "Total audit records that failed to save durably (T45 fail-closed / missed audit).",
    labelNames: ["source"],
    registers: [registry],
  });

  const auditChainEntries = new prom.Gauge({
    name: "clawql_audit_chain_entries",
    help: "Number of verified entries observed in the latest audit chain check.",
    registers: [registry],
  });
  auditChainEntries.set(0);

  const auditWormAppendFailures = new prom.Counter({
    name: "clawql_audit_worm_append_failures_total",
    help: "WORM entries that this process could not save, also because its trail is not running.",
    registers: [registry],
  });

  const auditUploadWaiting = new prom.Gauge({
    name: "clawql_audit_upload_waiting",
    help: "WORM entries saved locally that do not have their remote copy yet.",
    registers: [registry],
  });
  auditUploadWaiting.set(0);

  const auditUploadOldestSeconds = new prom.Gauge({
    name: "clawql_audit_upload_oldest_seconds",
    help: "How long the oldest WORM entry has been waiting for its remote copy.",
    registers: [registry],
  });
  auditUploadOldestSeconds.set(0);

  const backupLastSuccessTimestampSeconds = new prom.Gauge({
    name: "clawql_backup_last_success_timestamp_seconds",
    help: "Unix epoch timestamp in seconds of the last verified backup.",
    registers: [registry],
  });

  const backupAgeSeconds = new prom.Gauge({
    name: "clawql_backup_age_seconds",
    help: "Age in seconds since the last verified backup completed.",
    registers: [registry],
  });

  const crossOrgRefusalsTotal = new prom.Counter({
    name: "clawql_cross_org_refusals_total",
    help: "Total cross-organization access refusals (security signal — any non-zero increase triggers an alert).",
    labelNames: ["surface"],
    registers: [registry],
  });

  const authFailuresLimitedTotal = new prom.Counter({
    name: "clawql_auth_failures_limited_total",
    help: "Requests with a failed token answered with 429, by the limit they met (client: one address, overall: all addresses).",
    labelNames: ["limit"],
    registers: [registry],
  });

  liveLaunch = {
    registry,
    httpRequestsTotal,
    httpRequestErrorsTotal,
    httpRequestDurationSeconds,
    signInAttemptsTotal,
    signInFailuresTotal,
    signInServiceUp,
    agentTurnsTotal,
    agentTurnDurationSeconds,
    documentJobsWaiting,
    documentJobsFailed,
    documentJobsFailedTotal,
    documentJobsOldestWaitingAgeSeconds,
    runnersConnected,
    runnerEventsTotal,
    runnerEventsFailedTotal,
    webhooksTotal,
    webhookFailuresTotal,
    billingWebhookBacklog,
    dependencyUp,
    dependencyCheckDurationSeconds,
    diskUsageRatio,
    diskFreeBytes,
    diskTotalBytes,
    tlsCertExpirySeconds,
    auditChainCheckOk,
    auditChainCheckFailuresTotal,
    auditRecordUnsavedTotal,
    auditChainEntries,
    auditWormAppendFailures,
    auditUploadWaiting,
    auditUploadOldestSeconds,
    backupLastSuccessTimestampSeconds,
    backupAgeSeconds,
    crossOrgRefusalsTotal,
    authFailuresLimitedTotal,
  };
  return liveLaunch;
}

export function recordHttpRequestMetric(input: {
  readonly service: LaunchServiceName | string;
  readonly route: string;
  readonly method: string;
  readonly statusCode: number;
  readonly durationMs: number;
}): void {
  const m = ensureLaunchRegistry();
  const service = allowlistLabel(input.service, ALLOWED_SERVICES, "gateway");
  const route = normalizeTelemetryRoute(input.route);
  const method = normalizeHttpMethod(input.method);
  const statusClass = statusClassFromCode(input.statusCode);
  m.httpRequestsTotal.inc({ service, route, method, status_class: statusClass });
  if (statusClass === "5xx") {
    m.httpRequestErrorsTotal.inc({ service, route, status_class: statusClass });
  }
  const durationSec = Number.isFinite(input.durationMs) ? Math.max(0, input.durationMs / 1000) : 0;
  m.httpRequestDurationSeconds.observe({ service, route, method }, durationSec);
}

export function recordSignInMetric(input: {
  readonly method: LaunchSignInMethod | string;
  readonly outcome: LaunchSignInOutcome | string;
}): void {
  const m = ensureLaunchRegistry();
  const method = allowlistLabel(input.method, ALLOWED_SIGNIN_METHODS, "other");
  const outcome = allowlistLabel(input.outcome, ALLOWED_SIGNIN_OUTCOMES, "other");
  m.signInAttemptsTotal.inc({ method, outcome });
  if (outcome !== "ok") {
    m.signInFailuresTotal.inc({ method, reason: outcome });
  }
  if (outcome === "unavailable" || outcome === "provider_error") {
    m.signInServiceUp.set(0);
  } else if (outcome === "ok") {
    m.signInServiceUp.set(1);
  }
}

export function setSignInServiceUpMetric(up: boolean): void {
  ensureLaunchRegistry().signInServiceUp.set(up ? 1 : 0);
}

export function recordAgentTurnMetric(input: {
  readonly turnType: LaunchTurnType | string;
  readonly outcome: LaunchTurnOutcome | string;
  readonly durationMs?: number;
}): void {
  const m = ensureLaunchRegistry();
  const turnType = allowlistLabel(input.turnType, ALLOWED_TURN_TYPES, "other");
  const outcome = allowlistLabel(input.outcome, ALLOWED_TURN_OUTCOMES, "other");
  m.agentTurnsTotal.inc({ turn_type: turnType, outcome });
  if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
    m.agentTurnDurationSeconds.observe(
      { turn_type: turnType },
      Math.max(0, input.durationMs / 1000)
    );
  }
}

export function setDocumentJobQueueMetrics(input: {
  readonly waiting: number;
  readonly failed: number;
  readonly oldestWaitingAgeSeconds: number;
}): void {
  const m = ensureLaunchRegistry();
  m.documentJobsWaiting.set(Math.max(0, Math.floor(input.waiting)));
  m.documentJobsFailed.set(Math.max(0, Math.floor(input.failed)));
  m.documentJobsOldestWaitingAgeSeconds.set(
    Number.isFinite(input.oldestWaitingAgeSeconds) ? Math.max(0, input.oldestWaitingAgeSeconds) : 0
  );
}

export function recordDocumentJobFailureMetric(stage: LaunchDocumentJobStage | string): void {
  const m = ensureLaunchRegistry();
  const safeStage = allowlistLabel(stage, ALLOWED_DOC_STAGES, "other");
  m.documentJobsFailedTotal.inc({ stage: safeStage });
}

export function setConnectedRunnersMetric(count: number): void {
  ensureLaunchRegistry().runnersConnected.set(Math.max(0, Math.floor(count)));
}

export function recordRunnerEventMetric(input: {
  readonly eventType: LaunchRunnerEventType | string;
  readonly outcome: LaunchRunnerOutcome | string;
  readonly failureReason?: LaunchRunnerFailureReason | string;
}): void {
  const m = ensureLaunchRegistry();
  const eventType = allowlistLabel(input.eventType, ALLOWED_RUNNER_EVENTS, "other");
  const outcome = allowlistLabel(input.outcome, ALLOWED_RUNNER_OUTCOMES, "error");
  m.runnerEventsTotal.inc({ event_type: eventType, outcome });
  if (outcome !== "ok") {
    const reason = allowlistLabel(input.failureReason, ALLOWED_RUNNER_REASONS, "other");
    m.runnerEventsFailedTotal.inc({ reason });
  }
}

export function recordWebhookMetric(input: {
  readonly provider: LaunchWebhookProvider | string;
  readonly outcome: LaunchWebhookOutcome | string;
}): void {
  const m = ensureLaunchRegistry();
  const provider = allowlistLabel(input.provider, ALLOWED_WEBHOOK_PROVIDERS, "other");
  const outcome = allowlistLabel(input.outcome, ALLOWED_WEBHOOK_OUTCOMES, "other");
  m.webhooksTotal.inc({ provider, outcome });
  if (outcome !== "ok") {
    m.webhookFailuresTotal.inc({ provider, reason: outcome });
  }
}

export function setBillingWebhookBacklogMetric(count: number): void {
  ensureLaunchRegistry().billingWebhookBacklog.set(Math.max(0, Math.floor(count)));
}

export function setDependencyHealthMetric(input: {
  readonly dependency: LaunchDependencyName | string;
  readonly up: boolean;
  readonly durationMs?: number;
}): void {
  const m = ensureLaunchRegistry();
  const dependency = allowlistLabel(input.dependency, ALLOWED_DEPENDENCIES, "postgres");
  m.dependencyUp.set({ dependency }, input.up ? 1 : 0);
  if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
    m.dependencyCheckDurationSeconds.observe({ dependency }, Math.max(0, input.durationMs / 1000));
  }
}

export function setDiskSpaceMetric(input: {
  readonly mount: LaunchMountName | string;
  readonly totalBytes: number;
  readonly freeBytes: number;
}): void {
  const m = ensureLaunchRegistry();
  const mount = allowlistLabel(input.mount, ALLOWED_MOUNTS, "clawql_home");
  const total = Math.max(0, input.totalBytes);
  const free = Math.max(0, Math.min(total, input.freeBytes));
  const ratio = total > 0 ? Math.min(1, Math.max(0, (total - free) / total)) : 0;
  m.diskTotalBytes.set({ mount }, total);
  m.diskFreeBytes.set({ mount }, free);
  m.diskUsageRatio.set({ mount }, ratio);
}

export function setTlsCertExpiryMetric(input: {
  readonly cert: LaunchCertName | string;
  readonly expirySeconds: number;
}): void {
  const m = ensureLaunchRegistry();
  const cert = allowlistLabel(input.cert, ALLOWED_CERTS, "gateway_tls");
  m.tlsCertExpirySeconds.set(
    { cert },
    Number.isFinite(input.expirySeconds) ? input.expirySeconds : 0
  );
}

export function recordAuditChainCheckMetric(input: {
  readonly ok: boolean;
  readonly entries?: number;
}): void {
  const m = ensureLaunchRegistry();
  m.auditChainCheckOk.set(input.ok ? 1 : 0);
  if (!input.ok) {
    m.auditChainCheckFailuresTotal.inc();
  }
  if (typeof input.entries === "number" && Number.isFinite(input.entries)) {
    m.auditChainEntries.set(Math.max(0, Math.floor(input.entries)));
  }
}

export function recordAuditRecordUnsavedMetric(source: LaunchAuditSource | string): void {
  const m = ensureLaunchRegistry();
  const safeSource = allowlistLabel(source, ALLOWED_AUDIT_SOURCES, "other");
  m.auditRecordUnsavedTotal.inc({ source: safeSource });
}

let countedWormAppendFailures = 0;

/** `total` counts from the start of the process, as the trail does. */
export function setWormAppendFailuresMetric(total: number): void {
  const m = ensureLaunchRegistry();
  if (total > countedWormAppendFailures) {
    m.auditWormAppendFailures.inc(total - countedWormAppendFailures);
  }
  countedWormAppendFailures = total;
}

export function setAuditUploadMetrics(input: {
  readonly waiting: number;
  readonly oldestSeconds: number;
}): void {
  const m = ensureLaunchRegistry();
  m.auditUploadWaiting.set(Math.max(0, input.waiting));
  m.auditUploadOldestSeconds.set(Math.max(0, input.oldestSeconds));
}

export function setBackupAgeMetric(input: {
  readonly lastSuccessTimestampSeconds: number;
  readonly nowSeconds?: number;
}): void {
  const m = ensureLaunchRegistry();
  const nowSec =
    typeof input.nowSeconds === "number" && Number.isFinite(input.nowSeconds)
      ? input.nowSeconds
      : Math.floor(Date.now() / 1000);
  const lastSec = Number.isFinite(input.lastSuccessTimestampSeconds)
    ? Math.max(0, input.lastSuccessTimestampSeconds)
    : 0;
  m.backupLastSuccessTimestampSeconds.set(lastSec);
  m.backupAgeSeconds.set(Math.max(0, nowSec - lastSec));
}

export function recordCrossOrgRefusalMetric(surface: LaunchCrossOrgSurface | string): void {
  const m = ensureLaunchRegistry();
  const safeSurface = allowlistLabel(surface, ALLOWED_CROSS_ORG_SURFACES, "other");
  m.crossOrgRefusalsTotal.inc({ surface: safeSurface });
}

export function recordAuthFailureLimitedMetric(limit: "client" | "overall"): void {
  ensureLaunchRegistry().authFailuresLimitedTotal.inc({ limit });
}

export function renderLaunchPrometheusMetricsEffect(): Effect.Effect<
  { readonly body: string; readonly contentType: string },
  Error
> {
  return Effect.tryPromise({
    try: async () => {
      const { registry } = ensureLaunchRegistry();
      const body = await registry.metrics();
      return { body, contentType: registry.contentType };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link renderLaunchPrometheusMetricsEffect} for Effect callers. */
export async function renderLaunchPrometheusMetrics(): Promise<{
  readonly body: string;
  readonly contentType: string;
}> {
  return Effect.runPromise(renderLaunchPrometheusMetricsEffect());
}

/** Vitest only — resets all launch metrics between tests. */
export function resetLaunchPrometheusMetricsForTests(): void {
  if (liveLaunch) {
    liveLaunch.registry.resetMetrics();
  }
  liveLaunch = null;
  countedWormAppendFailures = 0;
}
