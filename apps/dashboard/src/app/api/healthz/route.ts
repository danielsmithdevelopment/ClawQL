import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Bare liveness for Kubernetes probes, deploy gates, and uptime checks. Public, so
 * it runs nothing and says nothing about the server. Dependency health is
 * `/api/status`; do not probe that for liveness, or a database outage restarts pods.
 */
export function GET() {
  return NextResponse.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
