/**
 * Strict telemetry sanitizer (T31 Step 3).
 *
 * Guarantees that customer content (uploaded document bodies/filenames, notes,
 * chat prompts, tool outputs, user emails, and free-form error strings that may
 * embed user input) NEVER appears in logs, Prometheus metrics, OpenTelemetry
 * traces, or alert payloads.
 */

const ALLOWED_LOG_KEYS = new Set([
  "event",
  "service",
  "route",
  "method",
  "statusCode",
  "statusClass",
  "durationMs",
  "outcome",
  "errorName",
  "errorCode",
  "dependency",
  "surface",
  "provider",
  "turnType",
  "stage",
  "count",
  "alert",
  "severity",
  "timestamp",
]);

const SAFE_TOKEN_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;

export type SanitizedTelemetryError = {
  readonly errorName: string;
  readonly errorCode: string;
};

/**
 * Extract ONLY bounded, non-content error identifiers (`errorName`, `errorCode`)
 * from an unknown thrown value. Never returns `err.message` or `err.stack`
 * because error messages may echo customer prompts, filenames, notes, or tool output.
 */
export function sanitizeErrorForTelemetry(cause: unknown): SanitizedTelemetryError {
  if (cause && typeof cause === "object") {
    const rec = cause as { name?: unknown; code?: unknown; _tag?: unknown };
    const rawName =
      typeof rec._tag === "string" ? rec._tag : typeof rec.name === "string" ? rec.name : "Error";
    const rawCode =
      typeof rec.code === "string" || typeof rec.code === "number" ? String(rec.code) : "unknown";
    const errorName = SAFE_TOKEN_RE.test(rawName) ? rawName : "Error";
    const errorCode = SAFE_TOKEN_RE.test(rawCode) ? rawCode : "unknown";
    return { errorName, errorCode };
  }
  return { errorName: "Error", errorCode: "unknown" };
}

/**
 * Restrict a metric label value to a finite allowlist so high-cardinality or
 * customer-controlled values can never enter Prometheus series labels.
 */
export function allowlistLabel<T extends string>(
  value: string | undefined | null,
  allowed: ReadonlySet<T>,
  fallback: T
): T {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase() as T;
  return allowed.has(normalized) ? normalized : fallback;
}

/**
 * Normalize an arbitrary HTTP request path into a fixed low-cardinality route
 * label with zero path parameters, query parameters, document names, or IDs.
 */
export function normalizeTelemetryRoute(rawPath: string | undefined | null): string {
  if (!rawPath) return "/other";
  const path = rawPath.split("?")[0]?.trim().toLowerCase() ?? "";
  if (path === "/api/auth/login") return "/api/auth/login";
  if (path === "/api/auth/logout") return "/api/auth/logout";
  if (path === "/api/auth/session") return "/api/auth/session";
  if (path === "/api/auth/sso") return "/api/auth/sso";
  if (path === "/api/auth/magic") return "/api/auth/magic";
  if (path === "/api/auth/password") return "/api/auth/password";
  if (path === "/api/auth/reset") return "/api/auth/reset";
  if (path === "/api/managed/agent-chat/stream") return "/api/managed/agent-chat/stream";
  if (path === "/api/managed/agent-chat" || path.startsWith("/api/managed/agent-chat/")) {
    return "/api/managed/agent-chat";
  }
  if (path === "/api/agent/chat/stream") return "/api/agent/chat/stream";
  if (path === "/api/agent/chat" || path.startsWith("/api/agent/chat/")) return "/api/agent/chat";
  if (path === "/api/managed/documents/jobs") return "/api/managed/documents/jobs";
  if (path === "/api/managed/documents" || path.startsWith("/api/managed/documents/")) {
    return "/api/managed/documents";
  }
  if (path === "/api/managed/memory" || path.startsWith("/api/managed/memory/")) {
    return "/api/managed/memory";
  }
  if (path === "/api/managed/audit" || path.startsWith("/api/managed/audit/")) {
    return "/api/managed/audit";
  }
  if (path === "/api/managed/runners" || path.startsWith("/api/managed/runners/")) {
    return "/api/managed/runners";
  }
  if (path === "/api/managed/billing" || path.startsWith("/api/managed/billing/")) {
    return "/api/managed/billing";
  }
  if (path === "/api/runner/v1/hello") return "/api/runner/v1/hello";
  if (path === "/api/runner/v1/commands") return "/api/runner/v1/commands";
  if (path === "/api/runner/v1/events") return "/api/runner/v1/events";
  if (path === "/api/runner/v1/pair") return "/api/runner/v1/pair";
  if (path === "/api/runner/v1/preview-frame") return "/api/runner/v1/preview-frame";
  if (path === "/api/status") return "/api/status";
  if (path === "/api/metrics") return "/api/metrics";
  if (path === "/api/healthz") return "/api/healthz";
  if (path === "/api/k8s/health") return "/api/k8s/health";
  if (path === "/mcp" || path.startsWith("/mcp/")) return "/mcp";
  if (path === "/healthz") return "/healthz";
  if (path === "/health") return "/health";
  if (path === "/metrics") return "/metrics";
  if (path.startsWith("/webhooks/stripe") || path.startsWith("/api/webhooks/stripe")) {
    return "/webhooks/stripe";
  }
  if (
    path.startsWith("/webhooks/") ||
    path.startsWith("/api/webhooks/") ||
    path.includes("/webhook")
  ) {
    return "/webhooks/other";
  }
  if (path.startsWith("/v1/chat")) return "/v1/chat";
  return "/other";
}

/**
 * Build a strictly allowlisted structured log record containing only bounded
 * operational metadata. Any non-allowlisted key (such as prompt, document text,
 * note body, tool output, email, or raw exception message) is stripped.
 */
export function sanitizeLogRecordForTelemetry(
  record: Readonly<Record<string, unknown>>
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!ALLOWED_LOG_KEYS.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (key === "route") {
        out[key] = normalizeTelemetryRoute(trimmed);
      } else if (key === "timestamp") {
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(trimmed)) {
          out[key] = trimmed;
        }
      } else if (SAFE_TOKEN_RE.test(trimmed)) {
        out[key] = trimmed;
      } else {
        out[key] = "redacted";
      }
    }
  }
  return out;
}
