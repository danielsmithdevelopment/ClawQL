/**
 * Server-side error capture for the managed console (Next.js route handlers).
 *
 * Always emits a structured JSON line on stderr (no secrets). When
 * `CLAWQL_ENABLE_OTEL_TRACING=1` and an OTLP endpoint is set, also records an
 * OpenTelemetry exception span (same flag family as MCP `src/observability/otel-tracing.ts`).
 *
 * Capture is fail-open: exporter / SDK failures never throw to the request path.
 *
 * Ops enablement:
 * - `CLAWQL_ENABLE_OTEL_TRACING=1`
 * - `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`
 * - optional `OTEL_SERVICE_NAME` / `CLAWQL_OTEL_SERVICE_NAME` (default `clawql-dashboard`)
 */
import {
  decideReleaseForText,
  destinationFromAiProvider,
  LOCAL_ONLY_DOCUMENT_POLICY,
} from "clawql-core/data-policy";
import { Effect } from "effect";

function envTruthy(v: string | undefined): boolean {
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t === "1" || t === "true" || t === "yes" || t === "on";
}

export function dashboardOtelTracingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env.CLAWQL_ENABLE_OTEL_TRACING);
}

function hasOtlpEndpointConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const traces = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  const root = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  return Boolean(traces || root);
}

const SECRET_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-clawql-desktop-token",
  "x-api-key",
  "proxy-authorization",
]);

/** Strip values that look like bearer tokens / JWTs / long secrets from free text. */
export function redactErrorMessage(raw: string): string {
  let out = raw;
  out = out.replace(/Bearer\s+[A-Za-z0-9._~\-+/=]+/gi, "Bearer [redacted]");
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    "[redacted-jwt]"
  );
  // Underscores and dashes are part of these keys: cqk_<id>_<secret>, clpair_<org>.<secret>, sk_live_….
  out = out.replace(
    /\b(?:sk|rk|pk|cqk|whsec|gh[opsur]|github_pat|clpair|clrnr)_[A-Za-z0-9_.-]{8,}/g,
    "[redacted-key]"
  );
  out = out.replace(/\bxox[a-z](?:\.xox[a-z])?-[A-Za-z0-9-]{8,}/g, "[redacted-key]");
  out = out.replace(/\bhv[bs]\.[A-Za-z0-9_-]{8,}/g, "[redacted-key]");
  out = out.replace(
    /\b((?:sb|clawql-supabase|clawql-desktop)-[a-z-]*token)=[^;\s]+/gi,
    "$1=[redacted]"
  );
  if (
    !decideReleaseForText({
      text: out,
      policy: LOCAL_ONLY_DOCUMENT_POLICY,
      destination: destinationFromAiProvider(null),
    }).release
  ) {
    return "[local-only document text omitted]";
  }
  out = out.replace(/password[=:]\s*\S+/gi, "password=[redacted]");
  return out.slice(0, 2000);
}

export type ManagedErrorCaptureContext = {
  readonly route?: string;
  readonly method?: string;
  readonly routeType?: string;
  readonly orgId?: string;
  /** Never pass emails, tokens, or raw headers here. */
  readonly detail?: string;
};

export type ManagedErrorCapturePayload = {
  readonly level: "error";
  readonly source: "clawql-dashboard";
  readonly message: string;
  readonly name?: string;
  readonly digest?: string;
  readonly route?: string;
  readonly method?: string;
  readonly routeType?: string;
  readonly orgId?: string;
  readonly detail?: string;
  readonly ts: string;
};

export function buildManagedErrorPayload(
  error: unknown,
  context: ManagedErrorCaptureContext = {}
): ManagedErrorCapturePayload {
  const message =
    error instanceof Error
      ? redactErrorMessage(error.message || error.name || "Error")
      : redactErrorMessage(String(error));
  const name =
    error instanceof Error ? redactErrorMessage(error.name || "Error").slice(0, 128) : undefined;
  const digest =
    error && typeof error === "object" && "digest" in error
      ? String((error as { digest: unknown }).digest).slice(0, 128)
      : undefined;

  return {
    level: "error",
    source: "clawql-dashboard",
    message,
    name,
    digest,
    route: context.route?.slice(0, 256),
    method: context.method?.slice(0, 16),
    routeType: context.routeType?.slice(0, 32),
    orgId: context.orgId?.slice(0, 128),
    detail: context.detail ? redactErrorMessage(context.detail).slice(0, 512) : undefined,
    ts: new Date().toISOString(),
  };
}

function emitStructuredLog(payload: ManagedErrorCapturePayload): void {
  try {
    console.error(JSON.stringify(payload));
  } catch {
    // fail-open
  }
}

async function recordOtelException(payload: ManagedErrorCapturePayload): Promise<void> {
  if (!dashboardOtelTracingEnabled() || !hasOtlpEndpointConfigured()) return;
  try {
    const { trace, SpanStatusCode } = await import("@opentelemetry/api");
    const tracer = trace.getTracer("io.clawql.dashboard", "1.0.0");
    tracer.startActiveSpan("dashboard.error", (span) => {
      try {
        if (payload.route) span.setAttribute("clawql.dashboard.route", payload.route);
        if (payload.method) span.setAttribute("http.request.method", payload.method);
        if (payload.routeType) span.setAttribute("clawql.dashboard.route_type", payload.routeType);
        if (payload.orgId) span.setAttribute("clawql.org_id", payload.orgId);
        span.setStatus({ code: SpanStatusCode.ERROR, message: payload.message });
        span.recordException({
          name: payload.name ?? "Error",
          message: payload.message,
        });
      } finally {
        span.end();
      }
    });
  } catch {
    // fail-open — SDK / exporter must never break the request
  }
}

/**
 * Capture a server error (structured log + optional OTel). Never throws.
 */
export function captureManagedServerError(
  error: unknown,
  context: ManagedErrorCaptureContext = {}
): void {
  const payload = buildManagedErrorPayload(error, context);
  emitStructuredLog(payload);
  void recordOtelException(payload);
  void notifyOnCall(payload);
}

/** Deliver a redacted production error to the configured on-call sink. Fail-open. */
async function notifyOnCall(payload: ManagedErrorCapturePayload): Promise<void> {
  const url = process.env.CLAWQL_ONCALL_WEBHOOK_URL?.trim();
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: payload.source,
        level: payload.level,
        message: payload.message,
        route: payload.route,
        method: payload.method,
        orgId: payload.orgId,
        ts: payload.ts,
      }),
    });
  } catch {
    /* paging must not break the request path */
  }
}

/** Effect façade — always succeeds (fail-open). */
export const captureManagedServerErrorEffect = (
  error: unknown,
  context: ManagedErrorCaptureContext = {}
): Effect.Effect<void> =>
  Effect.sync(() => {
    captureManagedServerError(error, context);
  });

/**
 * Filter request headers for logging / OTel attributes — drops auth cookies and tokens.
 */
export function safeHeadersForCapture(
  headers: Record<string, string | string[] | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SECRET_HEADER_NAMES.has(k.toLowerCase())) continue;
    if (v === undefined) continue;
    const joined = Array.isArray(v) ? v.join(",") : v;
    if (!joined) continue;
    out[k.toLowerCase()] = joined.slice(0, 256);
  }
  return out;
}

let otelInitStarted = false;

/**
 * Best-effort OTLP tracer provider for the dashboard Node runtime.
 * Safe to call multiple times; never throws.
 */
export async function maybeInitDashboardOtelTracing(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (otelInitStarted) return;
  if (!dashboardOtelTracingEnabled(env)) return;
  if (!hasOtlpEndpointConfigured(env)) {
    console.error(
      JSON.stringify({
        level: "warn",
        source: "clawql-dashboard",
        message:
          "CLAWQL_ENABLE_OTEL_TRACING is set but neither OTEL_EXPORTER_OTLP_TRACES_ENDPOINT nor OTEL_EXPORTER_OTLP_ENDPOINT is set — OTLP tracing not started",
        ts: new Date().toISOString(),
      })
    );
    return;
  }
  otelInitStarted = true;
  try {
    const { NodeTracerProvider } = await import("@opentelemetry/sdk-trace-node");
    const { BatchSpanProcessor } = await import("@opentelemetry/sdk-trace-base");
    const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
    const { defaultResource, resourceFromAttributes } = await import("@opentelemetry/resources");

    const serviceName =
      env.OTEL_SERVICE_NAME?.trim() || env.CLAWQL_OTEL_SERVICE_NAME?.trim() || "clawql-dashboard";

    const exporter = new OTLPTraceExporter();
    const processor = new BatchSpanProcessor(exporter);
    const resource = defaultResource().merge(
      resourceFromAttributes({
        "service.name": serviceName,
      })
    );
    const provider = new NodeTracerProvider({
      spanProcessors: [processor],
      resource,
    });
    provider.register();

    const { onProcessStopOrSignal } = await import(/* webpackIgnore: true */ "clawql-core");
    onProcessStopOrSignal("flush", "trace export", () => provider.shutdown());

    console.error(
      JSON.stringify({
        level: "info",
        source: "clawql-dashboard",
        message: `OTLP tracing enabled (service.name=${serviceName})`,
        ts: new Date().toISOString(),
      })
    );
  } catch (cause) {
    otelInitStarted = false;
    console.error(
      JSON.stringify({
        level: "warn",
        source: "clawql-dashboard",
        message: "OTLP tracing init failed — continuing without exporter",
        detail: redactErrorMessage(cause instanceof Error ? cause.message : String(cause)),
        ts: new Date().toISOString(),
      })
    );
  }
}

/** @internal test helper */
export function resetDashboardOtelInitFlagForTests(): void {
  otelInitStarted = false;
}
