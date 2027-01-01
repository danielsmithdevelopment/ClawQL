/**
 * Next.js boot hook — refuse production managed console when harness / mock
 * flags are set (V1 / audit 8.01). Optionally start OTLP tracing for server
 * error capture (see `lib/managed/error-capture.ts`).
 */
import type { Instrumentation } from "next";

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "edge") return;
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installConsoleStop } = await import("@/lib/managed/console-stop");
    installConsoleStop();
  }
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
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Before the jobs below, which write payment audit entries.
    const { startConsoleWorm } = await import("@/lib/managed/console-worm");
    await startConsoleWorm();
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
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    (process.env.VITEST !== "true" || process.env.CLAWQL_TEST_BOOT_DOCUMENT_JOBS === "1")
  ) {
    try {
      const { ensureDocumentJobLeaseSweeperStarted, startDocumentJobStartupRecovery } =
        await import("@/lib/managed/live/document-jobs");
      await startDocumentJobStartupRecovery();
      ensureDocumentJobLeaseSweeperStarted();
    } catch (err) {
      console.error("[dashboard] document job startup recovery failed:", err);
    }
    try {
      const { ensureOrgExportCleanupSweeperStarted } =
        await import("@/lib/managed/live/org-export");
      ensureOrgExportCleanupSweeperStarted();
    } catch (err) {
      console.error("[dashboard] org export cleanup sweeper failed to start:", err);
    }
    try {
      const { ensureDeletedAgentSessionsSweeperStarted } =
        await import("@/lib/managed/live/agent-chat-session-lifecycle");
      ensureDeletedAgentSessionsSweeperStarted();
    } catch (err) {
      console.error("[dashboard] deleted agent sessions sweeper failed to start:", err);
    }
  }
}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  try {
    const { captureManagedServerError, safeHeadersForCapture } =
      await import("@/lib/managed/error-capture");
    captureManagedServerError(err, {
      // The query can carry an invite token or a sign-in code.
      route: request.path.split("?")[0],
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
