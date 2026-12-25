import { NextResponse } from "next/server";

export const runtime = "nodejs";

/**
 * GW-13 local/status aggregation: console liveness plus gateway /healthz
 * and whether billing webhooks are configured. No secrets.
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
    });
    gatewayOk = res.ok;
  } catch {
    gatewayOk = false;
  }
  const stripeWebhook = Boolean(
    process.env.STRIPE_WEBHOOK_SECRET?.trim() || process.env.CLAWQL_STRIPE_WEBHOOK_SECRET?.trim()
  );
  return NextResponse.json({
    ok: gatewayOk,
    console: true,
    gateway: gatewayOk,
    billingWebhooks: stripeWebhook,
    time: new Date().toISOString(),
  });
}
