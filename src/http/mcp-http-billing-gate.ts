/**
 * Hosted billing gate for MCP HTTP surfaces (MCP POST, GraphQL, bound execute).
 */
import type { Request, Response } from "express";
import { recordRefusedToolCalls } from "clawql-api";
import { Effect } from "effect";
import {
  billingRulesEnabled,
  loadOrgBillingAccess,
  mcpBillingAllowsBody,
  type OrgBillingAccess,
} from "clawql-payments";
import type { GrpcAuthContext } from "mcp-grpc-transport";

export type GatewayBillingClaims = {
  readonly orgId?: string;
  readonly tenantId?: string;
  readonly sub?: string;
  readonly virtualKeyId?: string;
  readonly ownerUserId?: string;
  readonly sessionId?: string;
};

/** The plan refuses the call before the MCP server sees it, so its record is written here. */
async function recordPlanRefusal(
  body: unknown,
  claims: GatewayBillingClaims | undefined,
  access: OrgBillingAccess
): Promise<void> {
  await recordRefusedToolCalls(
    body,
    { ...claims, keyId: claims?.virtualKeyId },
    access.refused ? "The company has no plan" : "The company's plan is read-only"
  );
}

export function gatewayOrgIdFromClaims(claims: GatewayBillingClaims | undefined): string {
  return claims?.orgId?.trim() || claims?.tenantId?.trim() || "";
}

async function loadAccess(orgId: string): Promise<OrgBillingAccess> {
  return loadOrgBillingAccess(orgId);
}

function sendBillingRefusal(res: Response, access: OrgBillingAccess, id: unknown = null): void {
  res.status(402).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message:
        access.reason ??
        (access.refused
          ? "Organization has no plan"
          : "Organization is read-only. Export stays available."),
    },
    id,
  });
}

/** Hosted mode: refuse API keys with no org before handler work. */
export async function refuseGatewayWithoutOrg(
  req: Request,
  res: Response,
  claims: GatewayBillingClaims | undefined
): Promise<boolean> {
  if (!Effect.runSync(billingRulesEnabled(process.env))) return false;
  const orgId = gatewayOrgIdFromClaims(claims);
  if (orgId) return false;
  res.status(402).json({
    error: "Organization is required for hosted gateway access",
    refused: true,
  });
  return true;
}

/** MCP JSON-RPC billing gate (batch-aware). */
export async function refuseMcpBilling(
  req: Request,
  res: Response,
  claims: GatewayBillingClaims | undefined
): Promise<boolean> {
  if (await refuseGatewayWithoutOrg(req, res, claims)) return true;
  if (!Effect.runSync(billingRulesEnabled(process.env))) return false;
  const orgId = gatewayOrgIdFromClaims(claims);
  const access = await loadAccess(orgId);
  if (!mcpBillingAllowsBody(req.body, access)) {
    await recordPlanRefusal(req.body, claims, access);
    sendBillingRefusal(
      res,
      access,
      Array.isArray(req.body) ? null : ((req.body as { id?: unknown })?.id ?? null)
    );
    return true;
  }
  return false;
}

/** Non-MCP write surfaces refuse read-only / no-plan orgs entirely. */
export async function refuseHostedOrgWriteBilling(
  res: Response,
  claims: GatewayBillingClaims | undefined
): Promise<boolean> {
  if (!Effect.runSync(billingRulesEnabled(process.env))) return false;
  const orgId = gatewayOrgIdFromClaims(claims);
  if (!orgId) {
    res.status(402).json({
      error: "Organization is required for hosted gateway access",
      refused: true,
    });
    return true;
  }
  const access = await loadAccess(orgId);
  if (access.refused || access.readOnly) {
    res.status(402).json({
      error:
        access.reason ??
        (access.refused ? "Organization has no plan" : "Organization is read-only"),
      refused: access.refused,
      readOnly: access.readOnly,
    });
    return true;
  }
  return false;
}

/** After API-key auth: refuse missing org or no-plan org (read-only orgs may connect). */
export async function hostedGrpcMetadataBillingAllows(
  claims: GatewayBillingClaims | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (!Effect.runSync(billingRulesEnabled(env))) return true;
  const orgId = gatewayOrgIdFromClaims(claims);
  if (!orgId) return false;
  const access = await loadOrgBillingAccess(orgId, env);
  return !access.refused;
}

/** Per-tool gate for gRPC CallTool (matches MCP HTTP read-only rules). */
export async function hostedGrpcToolCallBillingAllows(
  claims: GatewayBillingClaims | undefined,
  toolName: string,
  toolArguments: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (!Effect.runSync(billingRulesEnabled(env))) return true;
  const orgId = gatewayOrgIdFromClaims(claims);
  if (!orgId) return false;
  const access = await loadOrgBillingAccess(orgId, env);
  const body = {
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: toolName, arguments: toolArguments ?? {} },
  };
  const allowed = mcpBillingAllowsBody(body, access);
  if (!allowed) await recordPlanRefusal(body, claims, access);
  return allowed;
}

export function grpcBillingClaimsFromAuthContext(ctx: GrpcAuthContext): GatewayBillingClaims {
  return {
    orgId: ctx.orgId,
    tenantId: ctx.tenantId,
    sub: ctx.sub,
    virtualKeyId: ctx.keyId,
    ownerUserId: ctx.ownerUserId,
    sessionId: ctx.sessionId,
  };
}

/** Session JSON-RPC line gate (single message or batch array). */
export async function hostedGrpcSessionJsonRpcAllows(
  claims: GatewayBillingClaims | undefined,
  body: unknown,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (!Effect.runSync(billingRulesEnabled(env))) return true;
  const orgId = gatewayOrgIdFromClaims(claims);
  if (!orgId) return false;
  const access = await loadOrgBillingAccess(orgId, env);
  const allowed = mcpBillingAllowsBody(body, access);
  if (!allowed) await recordPlanRefusal(body, claims, access);
  return allowed;
}
