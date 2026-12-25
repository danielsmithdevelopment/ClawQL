/**
 * Next.js boot hook — refuse production managed console when harness / mock
 * flags are set (V1 / audit 8.01). Optionally start OTLP tracing for server
 * error capture (see `lib/managed/error-capture.ts`).
 */
import type { Instrumentation } from "next";

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "edge") return;
  const { assertNoProdManagedHarnessFlagsSync } = await import("@/lib/managed/prod-harness-refuse");
  assertNoProdManagedHarnessFlagsSync();
  const { assertHostedConsoleStartup } = await import("@/lib/managed/hosted-startup");
  assertHostedConsoleStartup();
  try {
    const { maybeInitDashboardOtelTracing } = await import("@/lib/managed/error-capture");
    await maybeInitDashboardOtelTracing();
  } catch {
    // fail-open — tracing must never block boot
  }
  try {
    const { startCancelledOrgRetentionDailyJob, startCreditsTransferRecoveryJob } = await import(
      /* webpackIgnore: true */ "clawql-payments/retention"
    );
    startCancelledOrgRetentionDailyJob();
    startCreditsTransferRecoveryJob();
  } catch (err) {
    console.error("[dashboard] cancelled-org retention job failed to start:", err);
  }
}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  try {
    const { captureManagedServerError, safeHeadersForCapture } =
      await import("@/lib/managed/error-capture");
    captureManagedServerError(err, {
      route: request.path,
      method: request.method,
      routeType: context.routeType,
      detail: context.routePath,
    });
    // Touch safe header filter so redaction stays covered if we expand attributes later.
    void safeHeadersForCapture(request.headers as Record<string, string | string[]>);
  } catch {
    // fail-open
  }
};
