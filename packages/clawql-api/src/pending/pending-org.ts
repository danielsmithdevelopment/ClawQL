/**
 * Tenant org_id resolution for `pending_executions`.
 *
 * In hosted multi-tenant mode (`CLAWQL_MANAGED_MULTI_TENANT=1`), every read,
 * write, list, consume, redrive, and delete MUST resolve a valid org_id —
 * missing or conflicting org_id fails closed.
 */

import { basename, dirname, resolve } from "node:path";
import { Effect, Exit } from "effect";
import { getMcpRequestContext, sanitizeOrgIdEffect, type McpRequestContext } from "clawql-core";

/** An agent can see this, so it does not say which companies. */
const MISMATCH = "Cross-tenant org_id mismatch on pending_executions";

function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function sanitizeOrThrow(orgId: string): string {
  const exit = Effect.runSyncExit(sanitizeOrgIdEffect(orgId));
  if (Exit.isFailure(exit)) {
    throw new Error(`Invalid org_id for pending_executions: ${orgId}`);
  }
  return exit.value;
}

/**
 * Extract `<orgId>` when `home` points to `<root>/orgs/<orgId>`.
 */
export function extractOrgIdFromHomePath(
  home: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const raw = home?.trim();
  if (!raw) return undefined;
  const resolved = resolve(raw);
  const parent = dirname(resolved);
  const configuredHome = env.CLAWQL_HOME?.trim();
  if (configuredHome) {
    const expectedOrgsRoot = resolve(configuredHome, "orgs");
    if (parent === expectedOrgsRoot) {
      return sanitizeOrThrow(basename(resolved));
    }
  }
  if (basename(parent) === "orgs") {
    return sanitizeOrThrow(basename(resolved));
  }
  return undefined;
}

export type PendingOrgScope = {
  readonly orgId?: string | null;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Company captured before a wait. The live request context can belong to another company by then. */
  readonly context?: McpRequestContext;
};

/**
 * Resolve the tenant `org_id` for a `pending_executions` operation.
 *
 * - Hosted multi-tenant (`CLAWQL_MANAGED_MULTI_TENANT=1`): fails closed if missing
 *   or if explicit/home/request-context org ids disagree.
 * - Single-tenant: returns explicit/context/home orgId if present, else `""`.
 */
export function resolvePendingOrgId(scope: PendingOrgScope = {}): string {
  const env = scope.env ?? process.env;
  const explicit = scope.orgId?.trim() || undefined;
  const fromHome = extractOrgIdFromHomePath(scope.home, env);
  const ctx = scope.context ?? getMcpRequestContext();
  const fromCtx = ctx?.orgId?.trim() || ctx?.tenantId?.trim() || undefined;

  if (explicit && fromHome && explicit !== fromHome) {
    throw new Error(MISMATCH);
  }
  if (explicit && fromCtx && explicit !== fromCtx) {
    throw new Error(MISMATCH);
  }
  if (fromHome && fromCtx && fromHome !== fromCtx) {
    throw new Error(MISMATCH);
  }

  const candidate = explicit ?? fromHome ?? fromCtx;
  if (candidate) {
    return sanitizeOrThrow(candidate);
  }

  if (envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT)) {
    throw new Error(
      "org_id is required for pending_executions when CLAWQL_MANAGED_MULTI_TENANT=1. Refusing unscoped access."
    );
  }

  const boundOrg =
    env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim();
  if (boundOrg) {
    return sanitizeOrThrow(boundOrg);
  }

  return "";
}
