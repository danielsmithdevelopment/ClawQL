/**
 * One-time migrations on org-credits.json load.
 * Daniel's test / staging orgs keep access via the internal plan after legacy team/pro ids.
 */
import { loadStripePrices } from "../plans/stripe-prices.js";
import type { OrgCreditsFile, OrgRecord } from "./org.js";

const LEGACY_HOSTED_PLAN_IDS = new Set(["team", "pro"]);

function parseOrgIdList(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw?.trim()) return out;
  for (const part of raw.split(/[\s,;]+/)) {
    const id = part.trim().toLowerCase();
    if (id) out.add(id);
  }
  return out;
}

/** Org ids that may use the internal plan (env list + managed console org). */
export function internalPlanOrgAllowlist(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const ids = parseOrgIdList(env.CLAWQL_INTERNAL_PLAN_ORG_IDS);
  const managed =
    env.CLAWQL_MANAGED_ORG_ID?.trim().toLowerCase() ||
    env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID?.trim().toLowerCase() ||
    "";
  if (managed) ids.add(managed);
  return ids;
}

function migrateOrgRecord(org: OrgRecord, internalPlanId: string, allowlist: Set<string>): void {
  const plan = org.planId?.trim() || "";
  if (!plan || !LEGACY_HOSTED_PLAN_IDS.has(plan)) return;
  if (!allowlist.has(org.orgId.trim().toLowerCase())) return;
  org.planId = internalPlanId;
}

/** Apply in-memory migrations; returns whether any org record changed. */
export function migrateOrgCreditsFile(
  file: OrgCreditsFile,
  env: NodeJS.ProcessEnv = process.env
): { file: OrgCreditsFile; changed: boolean } {
  const internalPlanId = loadStripePrices(env).internalPlan.id;
  const allowlist = internalPlanOrgAllowlist(env);
  if (allowlist.size === 0) return { file, changed: false };
  let changed = false;
  for (const org of Object.values(file.orgs)) {
    const before = org.planId;
    migrateOrgRecord(org, internalPlanId, allowlist);
    if (org.planId !== before) changed = true;
  }
  return { file, changed };
}
