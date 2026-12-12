import { postChatCompletions } from "@/lib/managed/e2e/handlers";
import { runHarnessOrGatewayProxy } from "@/lib/managed/prod-shaped-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** OpenAI-compatible chat — harness witness or proxy to CLAWQL_MANAGED_GATEWAY_URL. */
export async function POST(req: Request) {
  return runHarnessOrGatewayProxy(req, postChatCompletions, "/v1/chat/completions");
}
