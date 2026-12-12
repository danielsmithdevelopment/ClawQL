import { getBillingEntitlements } from "@/lib/managed/e2e/handlers";
import { runHarnessOrGatewayProxy } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  return runHarnessOrGatewayProxy(req, getBillingEntitlements, "/billing/entitlements");
}
