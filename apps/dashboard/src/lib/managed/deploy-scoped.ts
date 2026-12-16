/**
 * Deploy-scoped managed surfaces (fixture catalog / single-tenant demo data).
 *
 * Shared multi-tenant mode (`CLAWQL_MANAGED_MULTI_TENANT=1` without a deploy-bound
 * `CLAWQL_MANAGED_ORG_ID`) must not serve these — they have no session-org partition.
 */
import { Effect } from "effect";

import { managedOrgId } from "@/lib/managed/data-source";
import { isManagedMultiTenantModeEffect } from "@/lib/managed/org-home";

/** True when MULTI_TENANT is on and no deploy org binds the process. */
export function isSharedMultiTenantWithoutDeployOrg(env: NodeJS.ProcessEnv = process.env): boolean {
  const multi = Effect.runSync(isManagedMultiTenantModeEffect(env));
  if (!multi) return false;
  return !managedOrgId(env);
}

/**
 * Fail closed for deploy-scoped routes under shared multi-tenant.
 * Returns a Response to send, or null when the route may proceed.
 */
export function refuseSharedMultiTenantDeployScoped(
  env: NodeJS.ProcessEnv = process.env
): Response | null {
  if (!isSharedMultiTenantWithoutDeployOrg(env)) return null;
  return Response.json(
    {
      error:
        "This managed surface is deploy-scoped and unavailable when CLAWQL_MANAGED_MULTI_TENANT=1 without CLAWQL_MANAGED_ORG_ID — use org-partitioned stores or bind CLAWQL_MANAGED_ORG_ID for a single-tenant deploy",
    },
    { status: 403 }
  );
}

/**
 * Relative paths under `app/api/managed/` that are explicitly deploy-scoped
 * (process-bound Stripe customer — not session-org partitioned).
 *
 * Settings, gateway, sessions, automations, and skills already read the caller's
 * org (or return empty live bundles) and must stay available on a shared
 * multi-tenant console.
 */
export const DEPLOY_SCOPED_MANAGED_ROUTES = ["billing/portal"] as const;
