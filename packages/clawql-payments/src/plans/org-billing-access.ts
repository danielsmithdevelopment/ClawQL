/**
 * Hosted org access after Stripe payment state changes.
 * Status comes from subscription events. Access lasts until the paid period ends,
 * then the org is read-only for 90 days with export open.
 * Deletion stays off until T35's list is merged.
 */
import { Effect } from "effect";
import { getOrg, type OrgRecord } from "../credits/org.js";
import { billingRulesEnabled } from "../credits/config.js";
import { isCatalogPlanId, loadStripePrices } from "./stripe-prices.js";

export const READ_ONLY_RETENTION_DAYS = 90;
/** T35 is not merged. Keep the deletion step off. */
export const CANCELLED_ORG_DELETION_ENABLED = false;

const FULL_ACCESS_STATUSES = new Set(["active", "past_due"]);

export type OrgBillingAccess = {
  readonly orgId: string;
  readonly status: string | null;
  readonly readOnly: boolean;
  readonly refused: boolean;
  readonly warn: boolean;
  readonly allowExport: true;
  readonly reason: string | null;
  readonly deletionAtUnix: number | null;
  readonly readOnlySinceUnix: number | null;
};

export type BillingAccessInput = {
  readonly orgId: string;
  readonly planId?: string | null;
  readonly stripeSubscriptionStatus?: string | null;
  readonly cancelAtPeriodEnd?: boolean;
  readonly stripeCurrentPeriodEnd?: number | null;
  readonly readOnlySinceUnix?: number | null;
  readonly nowUnix?: number;
  readonly hosted: boolean;
  readonly env?: NodeJS.ProcessEnv;
};

function hostedNow(env: NodeJS.ProcessEnv): boolean {
  return Effect.runSync(billingRulesEnabled(env));
}

function nowUnixFrom(env: NodeJS.ProcessEnv, fallback?: number): number {
  if (typeof fallback === "number" && Number.isFinite(fallback)) return fallback;
  const raw = env.CLAWQL_BILLING_NOW_UNIX?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n)) return n;
  }
  return Math.floor(Date.now() / 1000);
}

function readOnlyWindow(input: {
  orgId: string;
  status: string | null;
  periodEnd: number | null;
  readOnlySinceUnix?: number | null;
  now: number;
  reason: string;
}): OrgBillingAccess {
  const start = input.periodEnd ?? input.readOnlySinceUnix ?? null;
  const deletionAt = start != null ? start + READ_ONLY_RETENTION_DAYS * 86400 : null;
  return {
    orgId: input.orgId,
    status: input.status,
    readOnly: true,
    refused: false,
    warn: true,
    allowExport: true,
    reason: input.reason,
    deletionAtUnix: deletionAt,
    readOnlySinceUnix: start,
  };
}

export function billingAccessFromOrg(input: BillingAccessInput): OrgBillingAccess {
  const status = (input.stripeSubscriptionStatus ?? "").trim().toLowerCase() || null;
  const now = input.nowUnix ?? Math.floor(Date.now() / 1000);
  const periodEnd =
    typeof input.stripeCurrentPeriodEnd === "number" ? input.stripeCurrentPeriodEnd : null;

  if (!input.hosted) {
    return {
      orgId: input.orgId,
      status,
      readOnly: false,
      refused: false,
      warn: false,
      allowExport: true,
      reason: null,
      deletionAtUnix: null,
      readOnlySinceUnix: null,
    };
  }

  const planId = input.planId?.trim() || "";
  const catalog = loadStripePrices(input.env ?? process.env);
  const isInternalPlan = planId === catalog.internalPlan.id;
  if (!planId || !isCatalogPlanId(planId, input.env ?? process.env)) {
    return {
      orgId: input.orgId,
      status,
      readOnly: true,
      refused: true,
      warn: true,
      allowExport: true,
      reason:
        "This organization has no plan. Hosted access is closed until a paid plan is assigned.",
      deletionAtUnix: null,
      readOnlySinceUnix: null,
    };
  }

  if (status === "past_due") {
    return {
      orgId: input.orgId,
      status,
      readOnly: false,
      refused: false,
      warn: true,
      allowExport: true,
      reason:
        "Payment failed at renewal. Stripe is retrying. Update the card in the billing portal.",
      deletionAtUnix: null,
      readOnlySinceUnix: null,
    };
  }

  const ended = status === "canceled" || status === "cancelled" || status === "incomplete_expired";
  const unpaid = status === "unpaid";
  const periodStillOpen = periodEnd != null && now < periodEnd;
  const customerCancelStillPaid = Boolean(input.cancelAtPeriodEnd) && periodStillOpen;

  if (ended && customerCancelStillPaid) {
    return {
      orgId: input.orgId,
      status,
      readOnly: false,
      refused: false,
      warn: true,
      allowExport: true,
      reason: "The subscription is set to cancel at the end of the paid period.",
      deletionAtUnix: null,
      readOnlySinceUnix: null,
    };
  }

  if (ended || unpaid || (input.cancelAtPeriodEnd && periodEnd != null && now >= periodEnd)) {
    // Prefer stripeCurrentPeriodEnd (ended_at when Stripe sent it); first-unpaid only when ended_at is absent.
    const windowStart: number | null = periodEnd ?? input.readOnlySinceUnix ?? null;
    return readOnlyWindow({
      orgId: input.orgId,
      status,
      periodEnd: windowStart,
      readOnlySinceUnix: input.readOnlySinceUnix,
      now,
      reason:
        "Paid access has ended. The organization is read-only for 90 days. Export stays available.",
    });
  }

  if (!status) {
    if (isInternalPlan) {
      return {
        orgId: input.orgId,
        status,
        readOnly: false,
        refused: false,
        warn: false,
        allowExport: true,
        reason: null,
        deletionAtUnix: null,
        readOnlySinceUnix: null,
      };
    }
    return {
      orgId: input.orgId,
      status,
      readOnly: true,
      refused: false,
      warn: true,
      allowExport: true,
      reason:
        "This organization has no Stripe subscription status. Paid plans need a known good status.",
      deletionAtUnix: null,
      readOnlySinceUnix: null,
    };
  }

  if (status && !FULL_ACCESS_STATUSES.has(status)) {
    return readOnlyWindow({
      orgId: input.orgId,
      status,
      periodEnd,
      readOnlySinceUnix: input.readOnlySinceUnix,
      now,
      reason: "This subscription status does not allow full access. Export stays available.",
    });
  }

  return {
    orgId: input.orgId,
    status,
    readOnly: false,
    refused: false,
    warn: false,
    allowExport: true,
    reason: null,
    deletionAtUnix: null,
    readOnlySinceUnix: null,
  };
}

export function billingAccessFromStatus(
  orgId: string,
  status: string | null | undefined
): OrgBillingAccess {
  return billingAccessFromOrg({
    orgId,
    planId: loadStripePrices().internalPlan.id,
    stripeSubscriptionStatus: status,
    hosted: true,
  });
}

export async function loadOrgBillingAccess(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgBillingAccess> {
  const id = orgId.trim();
  const hosted = hostedNow(env);
  if (!id) {
    return billingAccessFromOrg({
      orgId: "",
      hosted,
      planId: null,
    });
  }
  const org = await getOrg(id, env);
  if (!org) {
    return billingAccessFromOrg({
      orgId: id,
      hosted,
      planId: hosted ? null : loadStripePrices(env).internalPlan.id,
    });
  }
  return billingAccessFromOrg({
    orgId: id,
    planId: org.planId ?? null,
    stripeSubscriptionStatus: org.stripeSubscriptionStatus,
    cancelAtPeriodEnd: org.cancelAtPeriodEnd,
    stripeCurrentPeriodEnd: org.stripeCurrentPeriodEnd,
    readOnlySinceUnix: org.billingReadOnlySinceUnix ?? null,
    nowUnix: nowUnixFrom(env),
    hosted,
    env,
  });
}

export function orgIsReadOnly(
  org: OrgRecord | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!org) return hostedNow(env);
  return billingAccessFromOrg({
    orgId: org.orgId,
    planId: org.planId ?? null,
    stripeSubscriptionStatus: org.stripeSubscriptionStatus,
    cancelAtPeriodEnd: org.cancelAtPeriodEnd,
    stripeCurrentPeriodEnd: org.stripeCurrentPeriodEnd,
    nowUnix: nowUnixFrom(env),
    hosted: hostedNow(env),
  }).readOnly;
}

export type ReadOnlyWriteCheck = {
  readonly path: string;
  readonly action?: string | null;
  readonly decision?: string | null;
};

/** Writes that stay open while the org is read-only. */
export function isReadOnlyWriteAllowed(input: ReadOnlyWriteCheck): boolean {
  const path = input.path.trim();
  const action = (input.action ?? "").trim();
  const decision = (input.decision ?? "").trim();

  if (
    path === "/api/managed/billing/portal" ||
    path.startsWith("/api/managed/billing/") ||
    path === "/org/export" ||
    path === "/org/delete" ||
    path === "/api/managed/auth/sign-out" ||
    path === "/session/end" ||
    path === "/session/end-others" ||
    path.startsWith("/session/")
  ) {
    return true;
  }
  if (path === "/api/managed/keys" && action === "revoke") return true;
  if (path === "/api/managed/team" && action === "remove") return true;
  if (
    path === "/api/managed/connections" &&
    (action === "disconnect" || action === "remove" || action === "remove_account")
  ) {
    return true;
  }
  if (path === "/api/managed/secrets" && action === "disconnect") return true;
  if (path === "/api/managed/agent-chat" && action === "stop_turn") return true;
  if (
    path === "/api/managed/agent-chat" &&
    action === "decide_permission" &&
    decision === "reject-once"
  ) {
    return true;
  }
  if (path === "/api/managed/review" && (action === "decline" || decision === "decline")) {
    return true;
  }
  return false;
}

const MCP_READ_TOOLS = new Set([
  "search",
  "memory_recall",
  "memory_search",
  "audit",
  "skills_list",
  "skills_get",
  "cache",
]);

const MCP_ALWAYS_ALLOWED_WRITES = new Set(["audit"]);

export function isMcpWriteAllowedWhenReadOnly(input: {
  readonly method?: string;
  readonly toolName?: string;
  readonly cacheOperation?: string;
  readonly auditOperation?: string;
}): boolean {
  const method = (input.method ?? "").trim();
  if (method === "initialize" || method === "notifications/initialized" || method === "ping") {
    return true;
  }
  if (method === "tools/list" || method === "resources/list" || method === "prompts/list") {
    return true;
  }
  if (method !== "tools/call") return true;
  const tool = (input.toolName ?? "").trim();
  if (tool === "cache") {
    const op = (input.cacheOperation ?? "get").trim();
    return op === "get" || op === "list" || op === "search";
  }
  if (tool === "audit") {
    const op = (input.auditOperation ?? "list").trim();
    return op === "list" || op === "verify" || op === "clear";
  }
  return MCP_READ_TOOLS.has(tool) || MCP_ALWAYS_ALLOWED_WRITES.has(tool);
}

type McpJsonRpcItem = {
  readonly method?: string;
  readonly params?: { name?: string; arguments?: { operation?: string } };
};

function mcpItemAllowedWhenReadOnly(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const body = item as McpJsonRpcItem;
  return isMcpWriteAllowedWhenReadOnly({
    method: body.method,
    toolName: body.params?.name,
    cacheOperation: body.params?.arguments?.operation,
    auditOperation: body.params?.arguments?.operation,
  });
}

/** Billing gate for one JSON-RPC object or a batch array. */
export function mcpBillingAllowsBody(body: unknown, access: OrgBillingAccess): boolean {
  if (access.refused) {
    const items = Array.isArray(body) ? body : [body];
    if (items.length === 0) return false;
    return items.every((item) => {
      if (!item || typeof item !== "object") return false;
      const method = String((item as McpJsonRpcItem).method ?? "").trim();
      return method === "initialize" || method === "notifications/initialized" || method === "ping";
    });
  }
  if (!access.readOnly) return true;
  const items = Array.isArray(body) ? body : [body];
  if (items.length === 0) return false;
  return items.every(mcpItemAllowedWhenReadOnly);
}
