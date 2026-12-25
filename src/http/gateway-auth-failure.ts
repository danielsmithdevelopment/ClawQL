/**
 * HTTP mapping for gateway auth failures.
 * Database / store outages answer 503 with a fixed body. Detail stays on the server.
 */

import type { ServerResponse } from "node:http";
import { GATEWAY_AUTH_UNAVAILABLE_MESSAGE } from "clawql-auth/gateway";

type JsonResponse = Pick<ServerResponse, "statusCode" | "setHeader" | "end"> & {
  status?: (code: number) => { json: (body: unknown) => void };
};

export function writeGatewayAuthHttpFailure(
  res: JsonResponse,
  result: { error: string; unavailable?: boolean }
): void {
  const status = result.unavailable ? 503 : 401;
  const body = {
    error: result.unavailable ? GATEWAY_AUTH_UNAVAILABLE_MESSAGE : result.error,
  };
  if (result.unavailable) {
    console.error("[clawql-mcp-http] authentication store unavailable");
  }
  if (typeof res.status === "function") {
    res.status(status).json(body);
    return;
  }
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}
