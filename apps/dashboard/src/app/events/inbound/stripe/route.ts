import { postStripeInbound } from "@/lib/managed/e2e/handlers";
import { runHarnessOrGatewayProxy } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Stripe webhook target. Prefer pointing Stripe at the payments/gateway host;
 * when the console receives it, proxy via CLAWQL_MANAGED_GATEWAY_URL.
 */
export async function POST(req: Request) {
  return runHarnessOrGatewayProxy(req, postStripeInbound, "/events/inbound/stripe");
}
