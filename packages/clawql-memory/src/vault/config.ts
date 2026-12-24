/**
 * Obsidian vault path: optional `CLAWQL_OBSIDIAN_VAULT_PATH`, or per-org home
 * when hosted multi-tenant mode is on.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, Exit } from "effect";
import { getMcpRequestContext, resolveContainedOrgHomeEffect } from "clawql-core";

/** Default mount path in Docker / NAS deployments. */
export const DEFAULT_OBSIDIAN_VAULT_PATH = "/vault";

const vaultRootAls = new AsyncLocalStorage<string>();

const truthy = (raw: string | undefined): boolean => {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
};

/**
 * Same rule as dashboard `isManagedMultiTenantModeEffect`:
 * `CLAWQL_MANAGED_MULTI_TENANT` truthy, or a bound managed org id is set.
 */
export function isMemoryMultiTenantMode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (truthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return true;
  const org = env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim();
  return Boolean(org);
}

/**
 * Org id for hosted memory: request `orgId`, else `tenantId`.
 * When the deploy binds `CLAWQL_MANAGED_ORG_ID` and the request has no org,
 * that bound id may be used. Never reads tool arguments.
 */
export function resolveMemoryRequestOrgId(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const ctx = getMcpRequestContext();
  const fromCtx = ctx?.orgId?.trim() || ctx?.tenantId?.trim();
  if (fromCtx) return fromCtx;
  if (truthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return undefined;
  const bound = env.CLAWQL_MANAGED_ORG_ID?.trim() || env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim();
  return bound || undefined;
}

/** Bind a vault root for the current async continuation (erase, tests). */
export function runWithVaultRoot<T>(root: string, fn: () => T): T {
  return vaultRootAls.run(root, fn);
}

function resolveMultiTenantVaultPath(env: NodeJS.ProcessEnv): string | null {
  const home = env.CLAWQL_HOME?.trim();
  const orgId = resolveMemoryRequestOrgId(env);
  if (!home || !orgId) return null;
  const exit = Effect.runSyncExit(resolveContainedOrgHomeEffect({ home, orgId }));
  if (Exit.isFailure(exit)) return null;
  const root = exit.value;
  try {
    mkdirSync(root, { recursive: true });
  } catch {
    return null;
  }
  return root;
}

/**
 * Resolved Obsidian vault directory, or `null` if vault integration is disabled
 * (`CLAWQL_OBSIDIAN_VAULT_PATH` unset or empty) or hosted mode cannot name an org.
 */
export function getObsidianVaultPath(): string | null {
  const alsRoot = vaultRootAls.getStore()?.trim();
  if (alsRoot) return resolve(alsRoot);

  if (isMemoryMultiTenantMode()) {
    return resolveMultiTenantVaultPath(process.env);
  }

  const raw = process.env.CLAWQL_OBSIDIAN_VAULT_PATH?.trim();
  if (raw === undefined || raw === "") {
    return null;
  }
  return resolve(raw);
}
