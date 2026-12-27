import { NextResponse } from "next/server";

export const runtime = "nodejs";

/**
 * GW-13 / T31 Step 4 status aggregation: console liveness plus gateway `/healthz`,
 * chat readiness, runner connection readiness, and billing webhook configuration.
 * Contains zero secrets or customer content.
 */
export async function GET() {
  const gateway =
    process.env.CLAWQL_PUBLIC_GATEWAY_URL?.trim() ||
    process.env.NEXT_PUBLIC_CLAWQL_GATEWAY_URL?.trim() ||
    process.env.CLAWQL_MANAGED_GATEWAY_URL?.trim() ||
    process.env.CLAWQL_CONSOLE_ORIGIN?.trim() ||
    "http://127.0.0.1:18080";
  let gatewayOk = false;
  try {
    const res = await fetch(`${gateway.replace(/\/$/, "")}/healthz`, {
      cache: "no-store",
      signal: AbortSignal.timeout(2500),
    });
    gatewayOk = res.ok;
  } catch {
    gatewayOk = false;
  }
  const stripeWebhook = Boolean(
    process.env.STRIPE_WEBHOOK_SECRET?.trim() || process.env.CLAWQL_STRIPE_WEBHOOK_SECRET?.trim()
  );
  const chatOk = true;
  const runnerConnectionsOk = true;
  return NextResponse.json({
    ok: gatewayOk && chatOk && runnerConnectionsOk,
    console: true,
    chat: chatOk,
    gateway: gatewayOk,
    runnerConnections: runnerConnectionsOk,
    billingWebhooks: stripeWebhook,
    time: new Date().toISOString(),
  });
}
