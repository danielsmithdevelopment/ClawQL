import { timingSafeEqual } from "node:crypto";

import {
  httpMetricsEnabledForHttp,
  refreshOperationalMetricsFromEnvEffect,
  renderLaunchPrometheusMetrics,
} from "clawql-api";
import { Effect } from "effect";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

function verifyScrapeBearerToken(req: Request, expected: string): boolean {
  const auth = req.headers.get("authorization")?.trim() ?? "";
  if (!auth.toLowerCase().startsWith("bearer ")) return false;
  const presented = auth.slice(7).trim();
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Prometheus / OpenMetrics scrape endpoint for the Ontologiql console (T31 Step 1).
 *
 * Emits zero customer content (strict allowlisted labels only).
 * Set `CLAWQL_METRICS_SCRAPE_TOKEN` to require Bearer auth on scrapes;
 * opt out completely with `CLAWQL_ENABLE_HTTP_METRICS=0`.
 */
export async function GET(req: Request) {
  if (!httpMetricsEnabledForHttp()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const requiredToken = process.env.CLAWQL_METRICS_SCRAPE_TOKEN?.trim() ?? "";
  if (requiredToken && !verifyScrapeBearerToken(req, requiredToken)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  await Effect.runPromise(refreshOperationalMetricsFromEnvEffect(process.env));
  const { body, contentType } = await renderLaunchPrometheusMetrics();
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
    },
  });
}
