import {
  httpMetricsEnabledForHttp,
  refreshOperationalMetricsFromEnvEffect,
  renderLaunchPrometheusMetrics,
  verifyMetricsScrapeAuth,
} from "clawql-api";
import { refreshBillingWebhookBacklogMetricEffect } from "clawql-payments/stripe";
import { Effect } from "effect";
import { NextResponse } from "next/server";

import { refreshDocumentJobQueueMetricsEffect } from "@/lib/managed/live/document-jobs";
import { refreshConnectedRunnersMetricEffect } from "@/lib/managed/live/runners";

export const runtime = "nodejs";

/**
 * Prometheus / OpenMetrics scrape endpoint for the Ontologiql console (T31 Step 1).
 *
 * Emits zero customer content (strict allowlisted labels only).
 * - In hosted multi-tenant mode (`CLAWQL_MANAGED_MULTI_TENANT=1`): fails closed (`503`)
 *   when `CLAWQL_METRICS_TOKEN` is unset, and refuses (`401`) without a valid Bearer token.
 * - Opt out completely with `CLAWQL_ENABLE_HTTP_METRICS=0`.
 */
export async function GET(req: Request) {
  if (!httpMetricsEnabledForHttp()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const scrapeAuth = verifyMetricsScrapeAuth(req.headers.get("authorization"), process.env);
  if (!scrapeAuth.ok) {
    return NextResponse.json({ error: scrapeAuth.error }, { status: scrapeAuth.status });
  }

  await Effect.runPromise(
    Effect.all(
      [
        refreshOperationalMetricsFromEnvEffect(process.env),
        refreshDocumentJobQueueMetricsEffect(process.env).pipe(Effect.asVoid),
        refreshConnectedRunnersMetricEffect(process.env).pipe(Effect.asVoid),
        refreshBillingWebhookBacklogMetricEffect(process.env).pipe(Effect.asVoid),
      ],
      { concurrency: 4 }
    )
  );

  const { body, contentType } = await renderLaunchPrometheusMetrics();
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
    },
  });
}
