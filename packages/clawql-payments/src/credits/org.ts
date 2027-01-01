/**
 * Closed-loop enterprise org credits — company credit pool, role budgets,
 * member balances, and within-org peer transfers.
 *
 * Credits are redeemable only for ClawQL services. Transfers never leave the org.
 * This is distinct from cross-tenant Venmo-like P2P (`CLAWQL_CREDITS_P2P_ENABLED`).
 *
 * @see docs/payments/org-credits.md
 * @see docs/payments/hosted-vs-self-hosted-compliance.md
 */

import { Context, Data, Effect, Layer } from "effect";
import {
  loadOrgCreditsRecord,
  loadOrgCreditsStore,
  mutateOrgCreditsRecord,
  mutateOrgCreditsStore,
  saveOrgCreditsStore,
} from "./org-credits-store.js";
import {
  getCreditAccount,
  hasKeyedTransfer,
  requireIdempotencyKey,
  transferAllCredits,
  transferCredits,
  type CreditTransferResult,
} from "./ledger.js";
import {
  assertCreditsOrgTransferEnabled,
  isCreditsEnabled,
  isCreditsOrgTransferEnabled,
  isManagedHosting,
} from "./config.js";
import { getPlanDefinition, isClawqlPlanId } from "../plans/tiers.js";
import { migrateOrgCreditsFile } from "./org-credits-migrate.js";

export { isCreditsOrgTransferEnabled, assertCreditsOrgTransferEnabled };
export type OrgRoleId = "intern" | "employee" | "senior" | "staff" | (string & {});

export type OrgMemberRole = "billing_admin" | "manager" | "member";

export type OrgRolePolicy = {
  roleId: OrgRoleId;
  /** USD cents granted from the pool to each member with this role at period distribute. */
  defaultGrantCents: number;
  /** Optional cap on member spendable balance after allocate/transfer. */
  maxBalanceCents?: number;
};

export type OrgMembership = {
  memberTenantId: string;
  /** Job-family role for budget allocation (intern / employee / senior / …). */
  allocationRoleId: OrgRoleId;
  /** Capability role within the org. */
  orgRole: OrgMemberRole;
  /** Set when an admin chose this role. From then on no outside role claim is honored. */
  roleChangedAt?: string;
  status: "active" | "suspended" | "left";
  displayName?: string;
  /** Work email used for SSO / invites (must match allowedEmailDomains when set). */
  email?: string;
  /** Manager this member reports to (tenant id of an org manager/billing_admin). */
  reportsToTenantId?: string;
  invitedAt?: string;
  invitedByTenantId?: string;
  joinedAt: string;
};

export type OrgSsoPolicy = {
  /** Company email domains that may join via SSO (e.g. `acme.com`). */
  allowedEmailDomains: string[];
  /** Optional per-org IdP issuer (multi-tenant SaaS). */
  issuer?: string;
  /** Optional per-org JWKS URL. */
  jwksUrl?: string;
};

export type OrgCreditPeriodPolicy = "expire_to_pool" | "rollover";

/** How the org was first created (CPC). */
export type OrgCreatedVia = "self_serve" | "enterprise_sales";

/**
 * How money settles with Stripe (CPC hybrid billing).
 * - stripe_checkout: self-serve Billing subscription (Checkout → Subscription)
 * - stripe_invoice: enterprise NET terms / manual invoice
 * - hybrid: subscription included quota + prepaid credits beyond / beside it
 * - credits_only: no recurring subscription; prepaid top-ups only
 * - store_iap: App Store / Play Billing subscription (PhoneApprove)
 * - dual: web Stripe **or** store IAP can grant the same plan entitlements
 */
export type OrgBillingMode =
  "stripe_checkout" | "stripe_invoice" | "hybrid" | "credits_only" | "store_iap" | "dual";

/** Additive CPC billing fields on {@link OrgRecord}. */
export type OrgBillingFields = {
  createdVia?: OrgCreatedVia;
  billingMode?: OrgBillingMode;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  /** Stripe Checkout Session id that last provisioned this org (webhook idempotency). */
  stripeCheckoutSessionId?: string;
  /** App Store / Play product id when billingMode is store_iap / dual. */
  storeProductId?: string;
  /** Original transaction / purchase token id (fixture or store). */
  storeOriginalTransactionId?: string;
  storePlatform?: "app_store" | "play" | "fixture";
};

export type OrgRecord = {
  orgId: string;
  displayName?: string;
  /** Ledger account that holds the company pool (convention: org:{orgId}:pool). */
  poolTenantId: string;
  billingAdminTenantIds: string[];
  rolePolicies: OrgRolePolicy[];
  members: OrgMembership[];
  /** Company-email SSO binding (domains + optional IdP). */
  sso?: OrgSsoPolicy;
  /**
   * Plan id from the price file. Hosted orgs without a plan are refused.
   * The internal plan is for staging and Daniel's test orgs only.
   */
  planId?: string;
  /** Optional hard seat cap override (takes precedence over plan seats when set). */
  seatLimit?: number;
  /** What happens to unused member credits at period redistribute. Default expire_to_pool. */
  periodEndPolicy: OrgCreditPeriodPolicy;
  /** CPC: self-serve vs enterprise sales. */
  createdVia?: OrgCreatedVia;
  /** CPC: Stripe settlement mode. */
  billingMode?: OrgBillingMode;
  /** Stripe Customer id when linked. */
  stripeCustomerId?: string;
  /** Stripe Subscription id when linked. */
  stripeSubscriptionId?: string;
  /** Last Stripe subscription status (`active`, `past_due`, `unpaid`, …). */
  stripeSubscriptionStatus?: string;
  /** Stripe price id last mapped from a subscription event. */
  stripePriceId?: string;
  stripeCurrentPeriodEnd?: number;
  /** Unix seconds when read-only billing access began (unpaid without ended_at). */
  billingReadOnlySinceUnix?: number;
  /** When Stripe made the last subscription event that was applied to this record. */
  stripeSubscriptionEventUnix?: number;
  cancelAtPeriodEnd?: boolean;
  reminderDaysSent?: number[];
  /** Unix seconds when the day-83 reminder was successfully sent. */
  reminder83SentAtUnix?: number;
  reminder83Failed?: boolean;
  /** Stripe Checkout Session that provisioned this org (idempotent webhook replay). */
  stripeCheckoutSessionId?: string;
  /** App Store / Play product id when billingMode is store_iap / dual. */
  storeProductId?: string;
  /** Original transaction / purchase token id (fixture or store). */
  storeOriginalTransactionId?: string;
  storePlatform?: "app_store" | "play" | "fixture";
  createdAt: string;
  updatedAt: string;
};

export type OrgCreditsFile = {
  version: 1;
  orgs: Record<string, OrgRecord>;
};

function emptyFile(): OrgCreditsFile {
  return { version: 1, orgs: {} };
}

export function poolTenantIdForOrg(orgId: string): string {
  return `org:${orgId.trim()}:pool`;
}

/** @deprecated Prefer OrgCreditsService.loadFile — Promise façade retained for legacy callers. */
async function loadOrgCreditsFileImpl(
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgCreditsFile> {
  const file = await loadOrgCreditsStore(env);
  const migrated = migrateOrgCreditsFile(file, env);
  if (migrated.changed) {
    await mutateOrgCreditsStore(env, (current) => {
      const again = migrateOrgCreditsFile(current, env);
      current.orgs = again.file.orgs;
      current.version = again.file.version;
    });
  }
  return migrated.file;
}

export function loadOrgCreditsFileEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgCreditsFile, Error> {
  return Effect.tryPromise({
    try: () => loadOrgCreditsFileImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link loadOrgCreditsFileEffect} for Effect callers. */
export async function loadOrgCreditsFile(
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgCreditsFile> {
  return Effect.runPromise(loadOrgCreditsFileEffect(env));
}

async function saveOrgCreditsFile(
  file: OrgCreditsFile,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await saveOrgCreditsStore(file, env);
}

async function mutateOneOrgFile<T>(
  orgId: string,
  env: NodeJS.ProcessEnv,
  change: (file: OrgCreditsFile) => T | Promise<T>
): Promise<T> {
  const key = orgId.trim().toLowerCase();
  return mutateOrgCreditsRecord(key, env, async (current) => {
    const file: OrgCreditsFile = {
      version: 1,
      orgs: current ? { [key]: current } : {},
    };
    const migrated = migrateOrgCreditsFile(file, env);
    file.orgs = migrated.file.orgs;
    file.version = migrated.file.version;
    const result = await change(file);
    return { next: file.orgs[key], result };
  });
}

/** @deprecated Prefer OrgCreditsService.reset — Promise façade retained for legacy/test callers. */
async function resetOrgCreditsForTestsImpl(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await saveOrgCreditsFile(emptyFile(), env);
}

export function resetOrgCreditsForTestsEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => resetOrgCreditsForTestsImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link resetOrgCreditsForTestsEffect} for Effect callers. */
export async function resetOrgCreditsForTests(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return Effect.runPromise(resetOrgCreditsForTestsEffect(env));
}

const DEFAULT_ROLE_POLICIES: OrgRolePolicy[] = [
  { roleId: "intern", defaultGrantCents: 1000 },
  { roleId: "employee", defaultGrantCents: 2000 },
  { roleId: "senior", defaultGrantCents: 5000 },
  { roleId: "staff", defaultGrantCents: 5000 },
];

export type CreateOrgInput = {
  orgId: string;
  displayName?: string;
  billingAdminTenantId: string;
  rolePolicies?: OrgRolePolicy[];
  periodEndPolicy?: OrgCreditPeriodPolicy;
  /** Seed company-email SSO domains (e.g. `["acme.com"]`). */
  allowedEmailDomains?: string[];
  ssoIssuer?: string;
  ssoJwksUrl?: string;
  billingAdminEmail?: string;
  planId?: OrgRecord["planId"];
  seatLimit?: number;
  /** CPC billing fields (optional on legacy create; set by provisionOrg). */
  createdVia?: OrgCreatedVia;
  billingMode?: OrgBillingMode;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  stripeCheckoutSessionId?: string;
};

/** @deprecated Prefer OrgCreditsService.create — Promise façade retained for legacy callers. */
async function createOrgImpl(
  input: CreateOrgInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  if (!Effect.runSync(isCreditsEnabled(env))) {
    throw new Error("Credits disabled — set CLAWQL_CREDITS_ENABLED=1");
  }
  const orgId = input.orgId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-");
  if (!orgId) throw new Error("orgId is required");
  const admin = input.billingAdminTenantId.trim();
  if (!admin) throw new Error("billingAdminTenantId is required");

  return mutateOneOrgFile(orgId, env, (file) => {
    if (file.orgs[orgId]) throw new Error(`Org already exists: ${orgId}`);

    const now = new Date().toISOString();
    const domains = normalizeDomains(input.allowedEmailDomains);
    const org: OrgRecord = {
      orgId,
      displayName: input.displayName?.trim() || orgId,
      poolTenantId: poolTenantIdForOrg(orgId),
      billingAdminTenantIds: [admin],
      rolePolicies: input.rolePolicies?.length ? input.rolePolicies : DEFAULT_ROLE_POLICIES,
      members: [
        {
          memberTenantId: admin,
          allocationRoleId: "staff",
          orgRole: "billing_admin",
          status: "active",
          email: input.billingAdminEmail?.trim().toLowerCase() || undefined,
          joinedAt: now,
        },
      ],
      ...(domains.length || input.ssoIssuer || input.ssoJwksUrl
        ? {
            sso: {
              allowedEmailDomains: domains,
              issuer: input.ssoIssuer?.trim() || undefined,
              jwksUrl: input.ssoJwksUrl?.trim() || undefined,
            },
          }
        : {}),
      periodEndPolicy: input.periodEndPolicy ?? "expire_to_pool",
      ...(input.planId ? { planId: input.planId } : {}),
      seatLimit: input.seatLimit,
      ...(input.createdVia ? { createdVia: input.createdVia } : {}),
      ...(input.billingMode ? { billingMode: input.billingMode } : {}),
      ...(input.stripeCustomerId?.trim()
        ? { stripeCustomerId: input.stripeCustomerId.trim() }
        : {}),
      ...(input.stripeSubscriptionId?.trim()
        ? { stripeSubscriptionId: input.stripeSubscriptionId.trim() }
        : {}),
      ...(input.stripeCheckoutSessionId?.trim()
        ? { stripeCheckoutSessionId: input.stripeCheckoutSessionId.trim() }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    file.orgs[orgId] = org;
    return org;
  });
}

export function createOrgEffect(
  input: CreateOrgInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => createOrgImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link createOrgEffect} for Effect callers. */
export async function createOrg(
  input: CreateOrgInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(createOrgEffect(input, env));
}

export type PatchOrgBillingInput = {
  orgId: string;
  /** Checked on the stored record in the same step as the write. False changes nothing. */
  onlyIf?: (org: OrgRecord) => boolean;
  planId?: OrgRecord["planId"];
  billingMode?: OrgBillingMode;
  createdVia?: OrgCreatedVia;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  stripeSubscriptionStatus?: string | null;
  stripePriceId?: string | null;
  stripeCurrentPeriodEnd?: number | null;
  billingReadOnlySinceUnix?: number | null;
  stripeSubscriptionEventUnix?: number;
  cancelAtPeriodEnd?: boolean | null;
  reminderDaysSent?: number[] | null;
  reminder83SentAtUnix?: number | null;
  reminder83Failed?: boolean | null;
  stripeCheckoutSessionId?: string | null;
  storeProductId?: string | null;
  storeOriginalTransactionId?: string | null;
  storePlatform?: "app_store" | "play" | "fixture" | null;
  seatLimit?: number;
};

/** @deprecated Prefer OrgCreditsService.patchBilling — Promise façade retained for legacy callers. */
async function patchOrgBillingImpl(
  input: PatchOrgBillingInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return mutateOneOrgFile(input.orgId, env, (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    if (input.onlyIf && !input.onlyIf(org)) return org;
    if (input.planId) org.planId = input.planId;
    if (input.billingMode) org.billingMode = input.billingMode;
    if (input.createdVia) org.createdVia = input.createdVia;
    if (input.seatLimit !== undefined) org.seatLimit = input.seatLimit;
    if (input.stripeCustomerId === null) delete org.stripeCustomerId;
    else if (input.stripeCustomerId !== undefined) {
      org.stripeCustomerId = input.stripeCustomerId.trim() || undefined;
    }
    if (input.stripeSubscriptionId === null) delete org.stripeSubscriptionId;
    else if (input.stripeSubscriptionId !== undefined) {
      org.stripeSubscriptionId = input.stripeSubscriptionId.trim() || undefined;
    }
    if (input.stripeSubscriptionStatus === null) delete org.stripeSubscriptionStatus;
    else if (input.stripeSubscriptionStatus !== undefined) {
      org.stripeSubscriptionStatus = input.stripeSubscriptionStatus.trim() || undefined;
    }
    if (input.stripeSubscriptionEventUnix !== undefined) {
      org.stripeSubscriptionEventUnix = input.stripeSubscriptionEventUnix;
    }
    if (input.stripePriceId === null) delete org.stripePriceId;
    else if (input.stripePriceId !== undefined) {
      org.stripePriceId = input.stripePriceId.trim() || undefined;
    }
    if (input.stripeCurrentPeriodEnd === null) delete org.stripeCurrentPeriodEnd;
    else if (input.stripeCurrentPeriodEnd !== undefined) {
      org.stripeCurrentPeriodEnd = input.stripeCurrentPeriodEnd;
    }
    if (input.billingReadOnlySinceUnix === null) delete org.billingReadOnlySinceUnix;
    else if (input.billingReadOnlySinceUnix !== undefined) {
      org.billingReadOnlySinceUnix = input.billingReadOnlySinceUnix;
    }
    if (input.cancelAtPeriodEnd === null) delete org.cancelAtPeriodEnd;
    else if (input.cancelAtPeriodEnd !== undefined) {
      org.cancelAtPeriodEnd = input.cancelAtPeriodEnd;
    }
    if (input.reminderDaysSent === null) delete org.reminderDaysSent;
    else if (input.reminderDaysSent !== undefined) {
      org.reminderDaysSent = [...input.reminderDaysSent];
    }
    if (input.reminder83SentAtUnix === null) delete org.reminder83SentAtUnix;
    else if (input.reminder83SentAtUnix !== undefined) {
      org.reminder83SentAtUnix = input.reminder83SentAtUnix;
    }
    if (input.reminder83Failed === null) delete org.reminder83Failed;
    else if (input.reminder83Failed !== undefined) {
      org.reminder83Failed = input.reminder83Failed;
    }
    if (input.stripeCheckoutSessionId === null) delete org.stripeCheckoutSessionId;
    else if (input.stripeCheckoutSessionId !== undefined) {
      org.stripeCheckoutSessionId = input.stripeCheckoutSessionId.trim() || undefined;
    }
    if (input.storeProductId === null) delete org.storeProductId;
    else if (input.storeProductId !== undefined) {
      org.storeProductId = input.storeProductId.trim() || undefined;
    }
    if (input.storeOriginalTransactionId === null) delete org.storeOriginalTransactionId;
    else if (input.storeOriginalTransactionId !== undefined) {
      org.storeOriginalTransactionId = input.storeOriginalTransactionId.trim() || undefined;
    }
    if (input.storePlatform === null) delete org.storePlatform;
    else if (input.storePlatform !== undefined) {
      org.storePlatform = input.storePlatform;
    }
    org.updatedAt = new Date().toISOString();
    file.orgs[key] = org;
    return org;
  });
}

export function patchOrgBillingEffect(
  input: PatchOrgBillingInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => patchOrgBillingImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link patchOrgBillingEffect} for Effect callers. */
export async function patchOrgBilling(
  input: PatchOrgBillingInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(patchOrgBillingEffect(input, env));
}

/** @deprecated Prefer OrgCreditsService.get — Promise façade retained for legacy callers. */
async function getOrgImpl(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  const key = orgId.trim().toLowerCase();
  const org = await loadOrgCreditsRecord(key, env);
  if (!org) return undefined;
  const migrated = migrateOrgCreditsFile(
    { version: 1, orgs: { [key]: JSON.parse(JSON.stringify(org)) as OrgRecord } },
    env
  );
  const next = migrated.file.orgs[key] ?? org;
  if (migrated.changed) {
    await mutateOrgCreditsRecord(key, env, async (current) => {
      if (!current) return { next: undefined, result: undefined };
      const again = migrateOrgCreditsFile(
        { version: 1, orgs: { [key]: JSON.parse(JSON.stringify(current)) as OrgRecord } },
        env
      );
      return { next: again.file.orgs[key] ?? current, result: undefined };
    });
  }
  return next;
}

export function getOrgEffect(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord | undefined, Error> {
  return Effect.tryPromise({
    try: () => getOrgImpl(orgId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link getOrgEffect} for Effect callers. */
export async function getOrg(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  return Effect.runPromise(getOrgEffect(orgId, env));
}

export async function listOrgs(env: NodeJS.ProcessEnv = process.env): Promise<OrgRecord[]> {
  const file = await loadOrgCreditsFile(env);
  return Object.values(file.orgs);
}

/** @deprecated Prefer OrgCreditsService.findForTenant — Promise façade retained for legacy callers. */
async function findOrgsForTenantImpl(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord[]> {
  const id = tenantId.trim();
  if (!id) return [];
  const file = await loadOrgCreditsFile(env);
  return Object.values(file.orgs).filter(
    (org) =>
      org.billingAdminTenantIds.includes(id) ||
      org.members.some((m) => m.memberTenantId === id && m.status === "active")
  );
}

export function findOrgsForTenantEffect(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord[], Error> {
  return Effect.tryPromise({
    try: () => findOrgsForTenantImpl(tenantId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link findOrgsForTenantEffect} for Effect callers. */
export async function findOrgsForTenant(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord[]> {
  return Effect.runPromise(findOrgsForTenantEffect(tenantId, env));
}

async function findOrgByCheckoutSessionIdImpl(
  checkoutSessionId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  const id = checkoutSessionId.trim();
  if (!id) return undefined;
  const file = await loadOrgCreditsFile(env);
  return Object.values(file.orgs).find((org) => org.stripeCheckoutSessionId === id);
}

export function findOrgByCheckoutSessionIdEffect(
  checkoutSessionId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord | undefined, Error> {
  return Effect.tryPromise({
    try: () => findOrgByCheckoutSessionIdImpl(checkoutSessionId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export async function findOrgByCheckoutSessionId(
  checkoutSessionId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  return Effect.runPromise(findOrgByCheckoutSessionIdEffect(checkoutSessionId, env));
}

async function findOrgByStripeCustomerIdImpl(
  stripeCustomerId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  const id = stripeCustomerId.trim();
  if (!id) return undefined;
  const file = await loadOrgCreditsFile(env);
  return Object.values(file.orgs).find((org) => org.stripeCustomerId === id);
}

export async function findOrgByStripeCustomerId(
  stripeCustomerId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  return findOrgByStripeCustomerIdImpl(stripeCustomerId, env);
}

async function findOrgByStripeSubscriptionIdImpl(
  stripeSubscriptionId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  const id = stripeSubscriptionId.trim();
  if (!id) return undefined;
  const file = await loadOrgCreditsFile(env);
  return Object.values(file.orgs).find((org) => org.stripeSubscriptionId === id);
}

export async function findOrgByStripeSubscriptionId(
  stripeSubscriptionId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  return findOrgByStripeSubscriptionIdImpl(stripeSubscriptionId, env);
}

async function deleteOrgImpl(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  return mutateOneOrgFile(orgId, env, (file) => {
    const key = orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) return undefined;
    delete file.orgs[key];
    return org;
  });
}

export function deleteOrgEffect(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord | undefined, Error> {
  return Effect.tryPromise({
    try: () => deleteOrgImpl(orgId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export async function deleteOrg(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  return Effect.runPromise(deleteOrgEffect(orgId, env));
}

/** @deprecated Prefer OrgCreditsService.setRolePolicies — Promise façade retained for legacy callers. */
async function setOrgRolePoliciesImpl(
  orgId: string,
  policies: OrgRolePolicy[],
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return mutateOneOrgFile(orgId, env, (file) => {
    const key = orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${orgId}`);
    if (!policies.length) throw new Error("At least one role policy is required");
    org.rolePolicies = policies.map((p) => ({
      roleId: p.roleId,
      defaultGrantCents: Math.max(0, Math.round(p.defaultGrantCents)),
      maxBalanceCents:
        p.maxBalanceCents !== undefined ? Math.max(0, Math.round(p.maxBalanceCents)) : undefined,
    }));
    org.updatedAt = new Date().toISOString();
    file.orgs[key] = org;
    return org;
  });
}

export function setOrgRolePoliciesEffect(
  orgId: string,
  policies: OrgRolePolicy[],
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => setOrgRolePoliciesImpl(orgId, policies, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link setOrgRolePoliciesEffect} for Effect callers. */
export async function setOrgRolePolicies(
  orgId: string,
  policies: OrgRolePolicy[],
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(setOrgRolePoliciesEffect(orgId, policies, env));
}

export type AddOrgMemberInput = {
  orgId: string;
  memberTenantId: string;
  allocationRoleId: OrgRoleId;
  orgRole?: OrgMemberRole;
  displayName?: string;
  email?: string;
  reportsToTenantId?: string;
  actorTenantId: string;
  /** Skip seat entitlement check (billing admin override). */
  bypassSeatCheck?: boolean;
};

/** @deprecated Prefer OrgCreditsService.addMember — Promise façade retained for legacy callers. */
async function addOrgMemberImpl(
  input: AddOrgMemberInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return mutateOneOrgFile(input.orgId, env, (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    assertBillingAdmin(org, input.actorTenantId);

    const memberId = input.memberTenantId.trim();
    if (!memberId) throw new Error("memberTenantId is required");
    if (memberId === org.poolTenantId) throw new Error("Cannot add pool account as a member");
    if (input.email) assertEmailMatchesOrgDomains(org, input.email);

    const existing = org.members.find((m) => m.memberTenantId === memberId);
    const now = new Date().toISOString();
    const becomingActive = !existing || existing.status !== "active";
    if (becomingActive && !input.bypassSeatCheck) {
      assertOrgSeatAvailable(org);
    }
    if (existing) {
      existing.status = "active";
      existing.allocationRoleId = input.allocationRoleId;
      existing.orgRole = input.orgRole ?? existing.orgRole;
      if (input.displayName) existing.displayName = input.displayName;
      if (input.email) existing.email = input.email.trim().toLowerCase();
      if (input.reportsToTenantId !== undefined) {
        existing.reportsToTenantId = input.reportsToTenantId.trim() || undefined;
      }
    } else {
      org.members.push({
        memberTenantId: memberId,
        allocationRoleId: input.allocationRoleId,
        orgRole: input.orgRole ?? "member",
        status: "active",
        displayName: input.displayName,
        email: input.email?.trim().toLowerCase(),
        reportsToTenantId: input.reportsToTenantId?.trim() || undefined,
        joinedAt: now,
      });
    }
    if (input.orgRole === "billing_admin" && !org.billingAdminTenantIds.includes(memberId)) {
      org.billingAdminTenantIds.push(memberId);
    }
    org.updatedAt = now;
    file.orgs[key] = org;
    return org;
  });
}

export function addOrgMemberEffect(
  input: AddOrgMemberInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => addOrgMemberImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link addOrgMemberEffect} for Effect callers. */
export async function addOrgMember(
  input: AddOrgMemberInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(addOrgMemberEffect(input, env));
}

function assertBillingAdmin(org: OrgRecord, actorTenantId: string): void {
  const actor = actorTenantId.trim();
  if (!org.billingAdminTenantIds.includes(actor)) {
    throw new Error(`Actor ${actor} is not a billing admin for org ${org.orgId}`);
  }
}

export function countActiveSeats(org: OrgRecord): number {
  return org.members.filter((m) => m.status === "active").length;
}

/** Effective seat limit: explicit seatLimit, else plan seats (default team). */
export function resolveOrgSeatLimit(org: OrgRecord): number {
  if (org.seatLimit !== undefined && Number.isFinite(org.seatLimit)) {
    return Math.max(0, Math.round(org.seatLimit));
  }
  const planId = org.planId?.trim() ?? "";
  if (!planId || !isClawqlPlanId(planId)) return Number.POSITIVE_INFINITY;
  return getPlanDefinition(planId).seats;
}

export function assertOrgSeatAvailable(org: OrgRecord, additionalSeats = 1): void {
  const limit = resolveOrgSeatLimit(org);
  if (!Number.isFinite(limit)) return;
  const used = countActiveSeats(org);
  if (used + additionalSeats > limit) {
    throw new Error(
      `Org ${org.orgId} seat limit reached (${used}/${limit}). Upgrade plan or raise seatLimit.`
    );
  }
}

export function assertManagerOrBillingAdmin(org: OrgRecord, actorTenantId: string): void {
  const actor = actorTenantId.trim();
  if (org.billingAdminTenantIds.includes(actor)) return;
  const m = findMembership(org, actor);
  if (m?.orgRole === "manager") return;
  throw new Error(`Actor ${actor} is not a manager or billing admin for org ${org.orgId}`);
}

export function isReportOfManager(
  org: OrgRecord,
  managerTenantId: string,
  reportTenantId: string
): boolean {
  const report = findMembership(org, reportTenantId);
  return report?.reportsToTenantId === managerTenantId.trim();
}

function normalizeDomains(domains: string[] | undefined): string[] {
  if (!domains?.length) return [];
  return [...new Set(domains.map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean))];
}

export function emailDomainOf(email: string): string | undefined {
  const at = email.lastIndexOf("@");
  if (at < 0) return undefined;
  return (
    email
      .slice(at + 1)
      .trim()
      .toLowerCase() || undefined
  );
}

export function assertEmailMatchesOrgDomains(org: OrgRecord, email: string): void {
  const domains = org.sso?.allowedEmailDomains ?? [];
  if (!domains.length) return;
  const domain = emailDomainOf(email.trim().toLowerCase());
  if (!domain || !domains.includes(domain)) {
    throw new Error(
      `Email must be under company domain(s) ${domains.join(", ")} for org ${org.orgId}`
    );
  }
}

/** @deprecated Prefer OrgCreditsService.findByEmailDomain — Promise façade retained for legacy callers. */
async function findOrgByEmailDomainImpl(
  domain: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  const needle = domain.trim().toLowerCase().replace(/^@/, "");
  if (!needle) return undefined;
  const file = await loadOrgCreditsFile(env);
  return Object.values(file.orgs).find((o) => (o.sso?.allowedEmailDomains ?? []).includes(needle));
}

export function findOrgByEmailDomainEffect(
  domain: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord | undefined, Error> {
  return Effect.tryPromise({
    try: () => findOrgByEmailDomainImpl(domain, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link findOrgByEmailDomainEffect} for Effect callers. */
export async function findOrgByEmailDomain(
  domain: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord | undefined> {
  return Effect.runPromise(findOrgByEmailDomainEffect(domain, env));
}

/**
 * @deprecated Prefer OrgCreditsService.setSsoPolicy — Promise façade retained for legacy callers.
 */
async function setOrgSsoPolicyImpl(
  input: {
    orgId: string;
    actorTenantId: string;
    allowedEmailDomains: string[];
    issuer?: string;
    jwksUrl?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return mutateOneOrgFile(input.orgId, env, (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    assertBillingAdmin(org, input.actorTenantId);
    const domains = normalizeDomains(input.allowedEmailDomains);
    if (!domains.length) throw new Error("At least one allowedEmailDomain is required");
    org.sso = {
      allowedEmailDomains: domains,
      issuer: input.issuer?.trim() || org.sso?.issuer,
      jwksUrl: input.jwksUrl?.trim() || org.sso?.jwksUrl,
    };
    org.updatedAt = new Date().toISOString();
    file.orgs[key] = org;
    return org;
  });
}

export function setOrgSsoPolicyEffect(
  input: {
    orgId: string;
    actorTenantId: string;
    allowedEmailDomains: string[];
    issuer?: string;
    jwksUrl?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => setOrgSsoPolicyImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link setOrgSsoPolicyEffect} for Effect callers. */
export async function setOrgSsoPolicy(
  input: {
    orgId: string;
    actorTenantId: string;
    allowedEmailDomains: string[];
    issuer?: string;
    jwksUrl?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(setOrgSsoPolicyEffect(input, env));
}

export type InviteOrgMemberInput = {
  orgId: string;
  email: string;
  memberTenantId?: string;
  allocationRoleId: OrgRoleId;
  orgRole?: OrgMemberRole;
  displayName?: string;
  reportsToTenantId?: string;
  actorTenantId: string;
  /** Checkout owners sign in with a Supabase subject; billing admin may be keyed by email. */
  actorEmail?: string;
  bypassSeatCheck?: boolean;
};

/**
 * @deprecated Prefer OrgCreditsService.inviteMember — Promise façade retained for legacy callers.
 * `memberTenantId` defaults to a slug derived from the email local-part + org.
 */
async function inviteOrgMemberImpl(
  input: InviteOrgMemberInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  const email = input.email.trim().toLowerCase();
  if (!email.includes("@")) throw new Error("Valid work email is required");
  const memberTenantId =
    input.memberTenantId?.trim() ||
    `${input.orgId.trim().toLowerCase()}:${email.replace(/[^a-z0-9]+/gi, "-")}`;

  return mutateOneOrgFile(input.orgId, env, async (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    const { isOrgBillingAdmin } = await import("./team-invites.js");
    const { stableActorIds } = await import("./team-invites.js");
    const actorIds = await stableActorIds(input.actorTenantId, env);
    if (
      !isOrgBillingAdmin(org, { userId: input.actorTenantId, userIds: actorIds }) &&
      !actorIds.some((id) => org.billingAdminTenantIds.includes(id))
    ) {
      throw new Error(`Actor ${input.actorTenantId} is not a billing admin for org ${org.orgId}`);
    }
    assertEmailMatchesOrgDomains(org, email);

    const now = new Date().toISOString();
    const existing = org.members.find(
      (m) => m.memberTenantId === memberTenantId || m.email === email
    );
    const becomingActive = !existing || existing.status !== "active";
    if (becomingActive && !input.bypassSeatCheck) {
      assertOrgSeatAvailable(org);
    }
    if (existing) {
      existing.status = "active";
      existing.email = email;
      existing.allocationRoleId = input.allocationRoleId;
      existing.orgRole = input.orgRole ?? existing.orgRole;
      if (input.displayName) existing.displayName = input.displayName;
      if (input.reportsToTenantId !== undefined) {
        existing.reportsToTenantId = input.reportsToTenantId.trim() || undefined;
      }
      existing.invitedAt = now;
      existing.invitedByTenantId = input.actorTenantId.trim();
    } else {
      org.members.push({
        memberTenantId,
        allocationRoleId: input.allocationRoleId,
        orgRole: input.orgRole ?? "member",
        status: "active",
        displayName: input.displayName,
        email,
        reportsToTenantId: input.reportsToTenantId?.trim() || undefined,
        invitedAt: now,
        invitedByTenantId: input.actorTenantId.trim(),
        joinedAt: now,
      });
    }
    if (input.orgRole === "billing_admin" && !org.billingAdminTenantIds.includes(memberTenantId)) {
      org.billingAdminTenantIds.push(memberTenantId);
    }
    org.updatedAt = now;
    file.orgs[key] = org;
    return org;
  });
}

export function inviteOrgMemberEffect(
  input: InviteOrgMemberInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => inviteOrgMemberImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link inviteOrgMemberEffect} for Effect callers. */
export async function inviteOrgMember(
  input: InviteOrgMemberInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(inviteOrgMemberEffect(input, env));
}

/** True when the member row was created from an email slug and has no stable user id yet. */
export function memberHasNoStableUserId(
  orgId: string,
  email: string | undefined,
  memberTenantId: string
): boolean {
  const id = memberTenantId.trim();
  if (!id) return true;
  const workEmail = email?.trim().toLowerCase() ?? "";
  if (!workEmail.includes("@")) return false;
  const org = orgId.trim().toLowerCase();
  const local = workEmail.split("@")[0] ?? "owner";
  const localSlug =
    local
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "owner";
  const emailSlug = workEmail.replace(/[^a-z0-9]+/gi, "-");
  return id === `${org}:${localSlug}` || id === `${org}:${emailSlug}`;
}

/**
 * Permanently bind a member that has no stable user id yet.
 * Refuses when the target id already belongs to a different member.
 */
async function bindOrgMemberUserIdImpl(
  input: {
    readonly orgId: string;
    readonly fromMemberTenantId: string;
    readonly toMemberTenantId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  const fromId = input.fromMemberTenantId.trim();
  const toId = input.toMemberTenantId.trim();
  if (!fromId || !toId) throw new Error("member user id bind requires both ids");
  return mutateOneOrgFile(input.orgId, env, (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    if (fromId === toId) return org;
    const member = org.members.find((m) => m.memberTenantId === fromId);
    if (!member) throw new Error(`Unknown member: ${fromId}`);
    if (!memberHasNoStableUserId(org.orgId, member.email, member.memberTenantId)) {
      throw new Error("member already has a stable user id");
    }
    if (org.members.some((m) => m.memberTenantId === toId && m !== member)) {
      throw new Error("target user id is already bound to another member");
    }
    member.memberTenantId = toId;
    org.billingAdminTenantIds = org.billingAdminTenantIds.map((id) => (id === fromId ? toId : id));
    for (const row of org.members) {
      if (row.reportsToTenantId === fromId) row.reportsToTenantId = toId;
      if (row.invitedByTenantId === fromId) row.invitedByTenantId = toId;
    }
    org.updatedAt = new Date().toISOString();
    file.orgs[key] = org;
    return org;
  });
}

export function bindOrgMemberUserIdEffect(
  input: {
    readonly orgId: string;
    readonly fromMemberTenantId: string;
    readonly toMemberTenantId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => bindOrgMemberUserIdImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link bindOrgMemberUserIdEffect}. */
export async function bindOrgMemberUserId(
  input: {
    readonly orgId: string;
    readonly fromMemberTenantId: string;
    readonly toMemberTenantId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(bindOrgMemberUserIdEffect(input, env));
}

/** @deprecated Prefer OrgCreditsService.listMembers — Promise façade retained for legacy callers. */
async function listOrgMembersImpl(
  orgId: string,
  options: { status?: OrgMembership["status"] | "any"; actorTenantId?: string } = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgMembership[]> {
  const org = await getOrg(orgId, env);
  if (!org) throw new Error(`Unknown org: ${orgId}`);
  if (options.actorTenantId) assertManagerOrBillingAdmin(org, options.actorTenantId);
  const status = options.status ?? "active";
  let members =
    status === "any" ? [...org.members] : org.members.filter((m) => m.status === status);
  // Managers see only themselves + direct reports unless billing admin
  if (options.actorTenantId) {
    const actor = options.actorTenantId.trim();
    if (!org.billingAdminTenantIds.includes(actor)) {
      members = members.filter((m) => m.memberTenantId === actor || m.reportsToTenantId === actor);
    }
  }
  return members;
}

export function listOrgMembersEffect(
  orgId: string,
  options: { status?: OrgMembership["status"] | "any"; actorTenantId?: string } = {},
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgMembership[], Error> {
  return Effect.tryPromise({
    try: () => listOrgMembersImpl(orgId, options, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link listOrgMembersEffect} for Effect callers. */
export async function listOrgMembers(
  orgId: string,
  options: { status?: OrgMembership["status"] | "any"; actorTenantId?: string } = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgMembership[]> {
  return Effect.runPromise(listOrgMembersEffect(orgId, options, env));
}

/**
 * @deprecated Prefer OrgCreditsService.setSeatPolicy — Promise façade retained for legacy callers.
 */
async function setOrgSeatPolicyImpl(
  input: {
    orgId: string;
    actorTenantId: string;
    planId?: OrgRecord["planId"];
    seatLimit?: number;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return mutateOneOrgFile(input.orgId, env, (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    assertBillingAdmin(org, input.actorTenantId);
    if (input.planId) org.planId = input.planId;
    if (input.seatLimit !== undefined) {
      org.seatLimit = Math.max(0, Math.round(input.seatLimit));
    }
    org.updatedAt = new Date().toISOString();
    file.orgs[key] = org;
    return org;
  });
}

export function setOrgSeatPolicyEffect(
  input: {
    orgId: string;
    actorTenantId: string;
    planId?: OrgRecord["planId"];
    seatLimit?: number;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => setOrgSeatPolicyImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link setOrgSeatPolicyEffect} for Effect callers. */
export async function setOrgSeatPolicy(
  input: {
    orgId: string;
    actorTenantId: string;
    planId?: OrgRecord["planId"];
    seatLimit?: number;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(setOrgSeatPolicyEffect(input, env));
}

/** @deprecated Prefer OrgCreditsService.setMemberReportsTo — Promise façade retained for legacy callers. */
async function setMemberReportsToImpl(
  input: {
    orgId: string;
    memberTenantId: string;
    reportsToTenantId: string | null;
    actorTenantId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return mutateOneOrgFile(input.orgId, env, (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    assertBillingAdmin(org, input.actorTenantId);
    const member = org.members.find((m) => m.memberTenantId === input.memberTenantId.trim());
    if (!member) throw new Error(`Unknown member: ${input.memberTenantId}`);
    if (input.reportsToTenantId) {
      const manager = findMembership(org, input.reportsToTenantId);
      if (!manager || (manager.orgRole !== "manager" && manager.orgRole !== "billing_admin")) {
        throw new Error("reportsToTenantId must be an active manager or billing_admin");
      }
      member.reportsToTenantId = input.reportsToTenantId.trim();
    } else {
      member.reportsToTenantId = undefined;
    }
    org.updatedAt = new Date().toISOString();
    file.orgs[key] = org;
    return org;
  });
}

export function setMemberReportsToEffect(
  input: {
    orgId: string;
    memberTenantId: string;
    reportsToTenantId: string | null;
    actorTenantId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => setMemberReportsToImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link setMemberReportsToEffect} for Effect callers. */
export async function setMemberReportsTo(
  input: {
    orgId: string;
    memberTenantId: string;
    reportsToTenantId: string | null;
    actorTenantId: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(setMemberReportsToEffect(input, env));
}

/**
 * @deprecated Prefer OrgCreditsService.transferManagerToReport — Promise façade retained for legacy callers.
 */
async function transferManagerToReportImpl(
  input: {
    orgId: string;
    managerTenantId: string;
    reportTenantId: string;
    amountCents: number;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  const org = await getOrg(input.orgId, env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  assertManagerOrBillingAdmin(org, input.managerTenantId);
  const isAdmin = org.billingAdminTenantIds.includes(input.managerTenantId.trim());
  if (!isAdmin && !isReportOfManager(org, input.managerTenantId, input.reportTenantId)) {
    throw new Error(
      `${input.reportTenantId} is not a direct report of manager ${input.managerTenantId}`
    );
  }
  return transferWithinOrg(
    {
      orgId: input.orgId,
      fromMemberTenantId: input.managerTenantId,
      toMemberTenantId: input.reportTenantId,
      amountCents: input.amountCents,
      note: input.note ?? `manager top-up to report`,
      idempotencyKey: input.idempotencyKey,
    },
    env
  );
}

export function transferManagerToReportEffect(
  input: {
    orgId: string;
    managerTenantId: string;
    reportTenantId: string;
    amountCents: number;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreditTransferResult, Error> {
  return Effect.tryPromise({
    try: () => transferManagerToReportImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link transferManagerToReportEffect} for Effect callers. */
export async function transferManagerToReport(
  input: {
    orgId: string;
    managerTenantId: string;
    reportTenantId: string;
    amountCents: number;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  return Effect.runPromise(transferManagerToReportEffect(input, env));
}

/** @deprecated Prefer OrgCreditsService.suspendMember — Promise façade retained for legacy callers. */
async function suspendOrgMemberImpl(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return setMemberStatus({ ...input, status: "suspended" }, env);
}

export function suspendOrgMemberEffect(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => suspendOrgMemberImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link suspendOrgMemberEffect} for Effect callers. */
export async function suspendOrgMember(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(suspendOrgMemberEffect(input, env));
}

/** @deprecated Prefer OrgCreditsService.removeMember — Promise façade retained for legacy callers. */
async function removeOrgMemberImpl(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return setMemberStatus({ ...input, status: "left" }, env);
}

export function removeOrgMemberEffect(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => removeOrgMemberImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link removeOrgMemberEffect} for Effect callers. */
export async function removeOrgMember(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(removeOrgMemberEffect(input, env));
}

export type ChangeOrgMemberRoleInput = {
  orgId: string;
  memberTenantId: string;
  actorTenantId: string;
  /** New capability role — must be ≤ actor's own role. */
  orgRole: OrgMemberRole;
  actorEmail?: string;
};

/**
 * Change an active member's orgRole. Billing admin only; new role capped at the
 * actor's own role; last billing admin cannot be demoted.
 */
async function changeOrgMemberRoleImpl(
  input: ChangeOrgMemberRoleInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  const { parseOrgMemberRole, orgMemberRoleRank, resolveActorOrgRole, isOrgBillingAdmin } =
    await import("./team-invites.js");
  const org = await mutateOneOrgFile(input.orgId, env, async (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);

    const { stableActorIds } = await import("./team-invites.js");
    const actorIds = await stableActorIds(input.actorTenantId, env);
    const actor = {
      userId: input.actorTenantId.trim(),
      userIds: actorIds,
      email: input.actorEmail,
    };
    if (
      !isOrgBillingAdmin(org, actor) &&
      !actorIds.some((id) => org.billingAdminTenantIds.includes(id))
    ) {
      throw new Error("not_billing_admin");
    }

    const memberId = input.memberTenantId.trim();
    const member = org.members.find((m) => m.memberTenantId === memberId && m.status === "active");
    if (!member) throw new Error(`Unknown member: ${memberId}`);

    const actorRole = resolveActorOrgRole(org, actor) ?? "billing_admin";
    const newRole = parseOrgMemberRole(input.orgRole);
    if (orgMemberRoleRank(newRole) > orgMemberRoleRank(actorRole)) {
      throw new Error(`Assigned role (${newRole}) cannot be higher than actor role (${actorRole})`);
    }
    if (orgMemberRoleRank(member.orgRole) > orgMemberRoleRank(actorRole)) {
      throw new Error(
        `Cannot change role of member with higher role (${member.orgRole}) than actor (${actorRole})`
      );
    }

    const wasBillingAdmin =
      member.orgRole === "billing_admin" || org.billingAdminTenantIds.includes(memberId);
    if (wasBillingAdmin && newRole !== "billing_admin") {
      const otherAdmins = org.billingAdminTenantIds.filter((id) => id !== memberId);
      if (otherAdmins.length === 0) {
        throw new Error("Cannot demote the last billing admin");
      }
      org.billingAdminTenantIds = otherAdmins;
    }
    if (newRole === "billing_admin" && !org.billingAdminTenantIds.includes(memberId)) {
      org.billingAdminTenantIds.push(memberId);
    }

    member.orgRole = newRole;
    org.updatedAt = new Date().toISOString();
    member.roleChangedAt = org.updatedAt;
    file.orgs[key] = org;
    return {
      org,
      revokeInvites: wasBillingAdmin && newRole !== "billing_admin",
      memberId,
      actorUserId: actor.userId,
      key,
    };
  });

  // Demotion from billing admin: revoke pending invites they created.
  if (org.revokeInvites) {
    try {
      const { revokePendingInvitesByInviter } = await import("./team-invites.js");
      await revokePendingInvitesByInviter(
        {
          orgId: org.key,
          invitedByTenantId: org.memberId,
          revokedByTenantId: org.actorUserId,
        },
        env
      );
    } catch {
      // Best-effort: role change already persisted.
    }
  }

  return org.org;
}

export function changeOrgMemberRoleEffect(
  input: ChangeOrgMemberRoleInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => changeOrgMemberRoleImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link changeOrgMemberRoleEffect} for Effect callers. */
export async function changeOrgMemberRole(
  input: ChangeOrgMemberRoleInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(changeOrgMemberRoleEffect(input, env));
}

/** @deprecated Prefer OrgCreditsService.reactivateMember — Promise façade retained for legacy callers. */
async function reactivateOrgMemberImpl(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  const org = await getOrg(input.orgId, env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  const member = org.members.find((m) => m.memberTenantId === input.memberTenantId.trim());
  if (member && member.status !== "active") {
    assertOrgSeatAvailable(org);
  }
  return setMemberStatus({ ...input, status: "active" }, env);
}

export function reactivateOrgMemberEffect(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgRecord, Error> {
  return Effect.tryPromise({
    try: () => reactivateOrgMemberImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link reactivateOrgMemberEffect} for Effect callers. */
export async function reactivateOrgMember(
  input: { orgId: string; memberTenantId: string; actorTenantId: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<OrgRecord> {
  return Effect.runPromise(reactivateOrgMemberEffect(input, env));
}

async function setMemberStatus(
  input: {
    orgId: string;
    memberTenantId: string;
    actorTenantId: string;
    status: OrgMembership["status"];
  },
  env: NodeJS.ProcessEnv
): Promise<OrgRecord> {
  const org = await mutateOneOrgFile(input.orgId, env, (file) => {
    const key = input.orgId.trim().toLowerCase();
    const org = file.orgs[key];
    if (!org) throw new Error(`Unknown org: ${input.orgId}`);
    const memberId = input.memberTenantId.trim();
    // Anyone may leave. Everything else about membership needs a billing admin.
    const leavingOnTheirOwn = input.status === "left" && input.actorTenantId.trim() === memberId;
    if (!leavingOnTheirOwn) assertBillingAdmin(org, input.actorTenantId);
    const member = org.members.find((m) => m.memberTenantId === memberId);
    if (!member) throw new Error(`Unknown member: ${memberId}`);
    if (
      (member.orgRole === "billing_admin" || org.billingAdminTenantIds.includes(memberId)) &&
      input.status !== "active"
    ) {
      const otherAdmins = org.billingAdminTenantIds.filter((id) => id !== memberId);
      if (otherAdmins.length === 0) {
        throw new Error("Cannot suspend/remove the last billing admin");
      }
      org.billingAdminTenantIds = otherAdmins;
      member.orgRole = "member";
    }
    member.status = input.status;
    org.updatedAt = new Date().toISOString();
    file.orgs[key] = org;
    return org;
  });

  const key = input.orgId.trim().toLowerCase();
  const memberId = input.memberTenantId.trim();

  // When a member leaves / is suspended, revoke any pending invites they created.
  if (input.status !== "active") {
    try {
      const { revokePendingInvitesByInviter } = await import("./team-invites.js");
      await revokePendingInvitesByInviter(
        {
          orgId: key,
          invitedByTenantId: memberId,
          revokedByTenantId: input.actorTenantId.trim(),
        },
        env
      );
    } catch {
      // Best-effort: org membership change already persisted.
    }
  }

  return org;
}

export function findMembership(org: OrgRecord, memberTenantId: string): OrgMembership | undefined {
  return org.members.find(
    (m) => m.memberTenantId === memberTenantId.trim() && m.status === "active"
  );
}

export function assertSameOrgMembers(org: OrgRecord, a: string, b: string): void {
  const ma = findMembership(org, a);
  const mb = findMembership(org, b);
  if (!ma || !mb) {
    throw new Error(
      `Both parties must be active members of org ${org.orgId} (closed-loop within company only)`
    );
  }
}

/**
 * @deprecated Prefer OrgCreditsService.allocateFromPool — Promise façade retained for legacy callers.
 * Does not require CLAWQL_CREDITS_P2P_ENABLED — closed-loop org allocate.
 */
async function allocateFromPoolToMemberImpl(
  input: {
    orgId: string;
    toMemberTenantId: string;
    amountCents: number;
    actorTenantId: string;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  assertCreditsOrgTransferEnabled(env);
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
  const org = await getOrg(input.orgId, env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  assertBillingAdmin(org, input.actorTenantId);
  const member = findMembership(org, input.toMemberTenantId);
  if (!member) throw new Error(`Not an active member: ${input.toMemberTenantId}`);

  const policy = org.rolePolicies.find((p) => p.roleId === member.allocationRoleId);
  const isRepeat = await hasKeyedTransfer(
    { fromTenantId: org.poolTenantId, toTenantId: member.memberTenantId, idempotencyKey },
    env
  );
  if (policy?.maxBalanceCents !== undefined && !isRepeat) {
    const acct = await getCreditAccount(member.memberTenantId, env);
    if (acct.balanceCents + input.amountCents > policy.maxBalanceCents) {
      throw new Error(
        `Allocate would exceed maxBalanceCents=${policy.maxBalanceCents} for role ${member.allocationRoleId}`
      );
    }
  }

  return transferCredits(
    {
      fromTenantId: org.poolTenantId,
      toTenantId: member.memberTenantId,
      amountCents: input.amountCents,
      idempotencyKey,
      note: input.note ?? `org ${org.orgId} allocate to ${member.memberTenantId}`,
      correlationId: `org-alloc:${org.orgId}`,
    },
    env
  );
}

export function allocateFromPoolToMemberEffect(
  input: {
    orgId: string;
    toMemberTenantId: string;
    amountCents: number;
    actorTenantId: string;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreditTransferResult, Error> {
  return Effect.tryPromise({
    try: () => allocateFromPoolToMemberImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link allocateFromPoolToMemberEffect} for Effect callers. */
export async function allocateFromPoolToMember(
  input: {
    orgId: string;
    toMemberTenantId: string;
    amountCents: number;
    actorTenantId: string;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  return Effect.runPromise(allocateFromPoolToMemberEffect(input, env));
}

/**
 * @deprecated Prefer OrgCreditsService.transferWithinOrg — Promise façade retained for legacy callers.
 * Peer transfer within the same company org only.
 */
async function transferWithinOrgImpl(
  input: {
    orgId: string;
    fromMemberTenantId: string;
    toMemberTenantId: string;
    amountCents: number;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  assertCreditsOrgTransferEnabled(env);
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
  const org = await getOrg(input.orgId, env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  assertSameOrgMembers(org, input.fromMemberTenantId, input.toMemberTenantId);
  if (input.fromMemberTenantId.trim() === org.poolTenantId) {
    throw new Error("Use allocateFromPoolToMember for pool → member moves");
  }

  return transferCredits(
    {
      fromTenantId: input.fromMemberTenantId,
      toTenantId: input.toMemberTenantId,
      amountCents: input.amountCents,
      idempotencyKey,
      note: input.note ?? `org ${org.orgId} peer transfer`,
      correlationId: `org-xfer:${org.orgId}`,
    },
    env
  );
}

export function transferWithinOrgEffect(
  input: {
    orgId: string;
    fromMemberTenantId: string;
    toMemberTenantId: string;
    amountCents: number;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreditTransferResult, Error> {
  return Effect.tryPromise({
    try: () => transferWithinOrgImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link transferWithinOrgEffect} for Effect callers. */
export async function transferWithinOrg(
  input: {
    orgId: string;
    fromMemberTenantId: string;
    toMemberTenantId: string;
    amountCents: number;
    note?: string;
    /** The same key again counts once. */
    idempotencyKey: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  return Effect.runPromise(transferWithinOrgEffect(input, env));
}

export type DistributePeriodResult = {
  orgId: string;
  distributed: Array<{ memberTenantId: string; amountCents: number; transferId: string }>;
  recalled: Array<{ memberTenantId: string; amountCents: number; transferId: string }>;
  skipped: Array<{ memberTenantId: string; reason: string }>;
};

/**
 * @deprecated Prefer OrgCreditsService.distributePeriod — Promise façade retained for legacy callers.
 * Start of billing period: optionally recall unused member credits to pool (expire_to_pool),
 * then grant each active member their role defaultGrantCents from the pool.
 */
async function distributeOrgPeriodImpl(
  input: { orgId: string; actorTenantId: string; idempotencyPrefix?: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<DistributePeriodResult> {
  assertCreditsOrgTransferEnabled(env);
  const org = await getOrg(input.orgId, env);
  if (!org) throw new Error(`Unknown org: ${input.orgId}`);
  assertBillingAdmin(org, input.actorTenantId);

  const prefix =
    input.idempotencyPrefix?.trim() || `period-${new Date().toISOString().slice(0, 10)}`;
  const distributed: DistributePeriodResult["distributed"] = [];
  const recalled: DistributePeriodResult["recalled"] = [];
  const skipped: DistributePeriodResult["skipped"] = [];

  // A member gets the grant only after the recall is settled, so no recall can take a new grant.
  const recallFailed = new Set<string>();
  if (org.periodEndPolicy === "expire_to_pool") {
    for (const m of org.members.filter((x) => x.status === "active")) {
      if (m.memberTenantId === org.poolTenantId) continue;
      try {
        const result = await transferAllCredits(
          {
            fromTenantId: m.memberTenantId,
            toTenantId: org.poolTenantId,
            idempotencyKey: `${prefix}:recall:${m.memberTenantId}`,
            note: `org ${org.orgId} period expire to pool`,
            correlationId: `org-period-recall:${org.orgId}`,
          },
          env
        );
        if (result.amountCents === 0) continue;
        recalled.push({
          memberTenantId: m.memberTenantId,
          amountCents: result.amountCents,
          transferId: result.transferId,
        });
      } catch (err) {
        recallFailed.add(m.memberTenantId);
        skipped.push({
          memberTenantId: m.memberTenantId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  for (const m of org.members.filter((x) => x.status === "active")) {
    if (m.memberTenantId === org.poolTenantId || recallFailed.has(m.memberTenantId)) continue;
    const policy = org.rolePolicies.find((p) => p.roleId === m.allocationRoleId);
    const grant = policy?.defaultGrantCents ?? 0;
    if (grant <= 0) {
      skipped.push({ memberTenantId: m.memberTenantId, reason: "zero defaultGrantCents" });
      continue;
    }
    try {
      const result = await allocateFromPoolToMember(
        {
          orgId: org.orgId,
          toMemberTenantId: m.memberTenantId,
          amountCents: grant,
          actorTenantId: input.actorTenantId,
          note: `org ${org.orgId} period grant role=${m.allocationRoleId}`,
          idempotencyKey: `${prefix}:grant:${m.memberTenantId}`,
        },
        env
      );
      distributed.push({
        memberTenantId: m.memberTenantId,
        amountCents: result.amountCents,
        transferId: result.transferId,
      });
    } catch (err) {
      skipped.push({
        memberTenantId: m.memberTenantId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { orgId: org.orgId, distributed, recalled, skipped };
}

export function distributeOrgPeriodEffect(
  input: { orgId: string; actorTenantId: string; idempotencyPrefix?: string },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<DistributePeriodResult, Error> {
  return Effect.tryPromise({
    try: () => distributeOrgPeriodImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link distributeOrgPeriodEffect} for Effect callers. */
export async function distributeOrgPeriod(
  input: { orgId: string; actorTenantId: string; idempotencyPrefix?: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<DistributePeriodResult> {
  return Effect.runPromise(distributeOrgPeriodEffect(input, env));
}

/** Compliance helper: managed hosting may use org credits; general P2P still blocked. */
export function orgCreditsAllowedOnManagedHosting(env: NodeJS.ProcessEnv = process.env): boolean {
  // Documented posture — org transfers are closed-loop even when isManagedHosting.
  return Effect.runSync(isCreditsOrgTransferEnabled(env)) || !Effect.runSync(isManagedHosting(env));
}

export class OrgCreditsError extends Data.TaggedError("OrgCreditsError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

type SetOrgSsoPolicyInput = Parameters<typeof setOrgSsoPolicy>[0];
type SetOrgSeatPolicyInput = Parameters<typeof setOrgSeatPolicy>[0];
type SetMemberReportsToInput = Parameters<typeof setMemberReportsTo>[0];
type TransferManagerToReportInput = Parameters<typeof transferManagerToReport>[0];
type MemberActorInput = { orgId: string; memberTenantId: string; actorTenantId: string };
type AllocateFromPoolInput = Parameters<typeof allocateFromPoolToMember>[0];
type TransferWithinOrgInput = Parameters<typeof transferWithinOrg>[0];
type DistributePeriodInput = Parameters<typeof distributeOrgPeriod>[0];
type ListOrgMembersOptions = Parameters<typeof listOrgMembers>[1];

/** Effect surface over closed-loop enterprise org credits (pool, members, allocate, period). */
export class OrgCreditsService extends Context.Service<
  OrgCreditsService,
  {
    readonly loadFile: () => Effect.Effect<OrgCreditsFile, OrgCreditsError>;
    readonly reset: () => Effect.Effect<void, OrgCreditsError>;
    readonly create: (input: CreateOrgInput) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly patchBilling: (
      input: PatchOrgBillingInput
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly get: (orgId: string) => Effect.Effect<OrgRecord | undefined, OrgCreditsError>;
    readonly findForTenant: (tenantId: string) => Effect.Effect<OrgRecord[], OrgCreditsError>;
    readonly findByCheckoutSessionId: (
      checkoutSessionId: string
    ) => Effect.Effect<OrgRecord | undefined, OrgCreditsError>;
    readonly deleteOrg: (orgId: string) => Effect.Effect<OrgRecord | undefined, OrgCreditsError>;
    readonly setRolePolicies: (
      orgId: string,
      policies: OrgRolePolicy[]
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly addMember: (input: AddOrgMemberInput) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly findByEmailDomain: (
      domain: string
    ) => Effect.Effect<OrgRecord | undefined, OrgCreditsError>;
    readonly setSsoPolicy: (
      input: SetOrgSsoPolicyInput
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly inviteMember: (
      input: InviteOrgMemberInput
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly listMembers: (
      orgId: string,
      options?: ListOrgMembersOptions
    ) => Effect.Effect<OrgMembership[], OrgCreditsError>;
    readonly setSeatPolicy: (
      input: SetOrgSeatPolicyInput
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly setMemberReportsTo: (
      input: SetMemberReportsToInput
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly transferManagerToReport: (
      input: TransferManagerToReportInput
    ) => Effect.Effect<CreditTransferResult, OrgCreditsError>;
    readonly suspendMember: (input: MemberActorInput) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly removeMember: (input: MemberActorInput) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly changeMemberRole: (
      input: ChangeOrgMemberRoleInput
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly reactivateMember: (
      input: MemberActorInput
    ) => Effect.Effect<OrgRecord, OrgCreditsError>;
    readonly allocateFromPool: (
      input: AllocateFromPoolInput
    ) => Effect.Effect<CreditTransferResult, OrgCreditsError>;
    readonly transferWithinOrg: (
      input: TransferWithinOrgInput
    ) => Effect.Effect<CreditTransferResult, OrgCreditsError>;
    readonly distributePeriod: (
      input: DistributePeriodInput
    ) => Effect.Effect<DistributePeriodResult, OrgCreditsError>;
  }
>()("clawql/OrgCreditsService") {}

export function orgCreditsLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<OrgCreditsService> {
  const run = <A>(reason: string, task: () => Promise<A>) =>
    Effect.tryPromise({
      try: task,
      catch: (cause) =>
        cause instanceof OrgCreditsError
          ? cause
          : new OrgCreditsError({
              reason: cause instanceof Error ? cause.message : reason,
              cause,
            }),
    });

  return Layer.succeed(
    OrgCreditsService,
    OrgCreditsService.of({
      loadFile: () => run("Failed to load org credits file", () => loadOrgCreditsFile(env)),
      reset: () => run("Failed to reset org credits", () => resetOrgCreditsForTests(env)),
      create: (input) => run("Failed to create org", () => createOrg(input, env)),
      patchBilling: (input) =>
        run("Failed to patch org billing", () => patchOrgBilling(input, env)),
      get: (orgId) => run("Failed to load org", () => getOrg(orgId, env)),
      findForTenant: (tenantId) =>
        run("Failed to find orgs for tenant", () => findOrgsForTenant(tenantId, env)),
      findByCheckoutSessionId: (checkoutSessionId) =>
        run("Failed to find org by checkout session", () =>
          findOrgByCheckoutSessionId(checkoutSessionId, env)
        ),
      deleteOrg: (orgId) => run("Failed to delete org", () => deleteOrg(orgId, env)),
      setRolePolicies: (orgId, policies) =>
        run("Failed to set role policies", () => setOrgRolePolicies(orgId, policies, env)),
      addMember: (input) => run("Failed to add org member", () => addOrgMember(input, env)),
      findByEmailDomain: (domain) =>
        run("Failed to find org by email domain", () => findOrgByEmailDomain(domain, env)),
      setSsoPolicy: (input) =>
        run("Failed to set org SSO policy", () => setOrgSsoPolicy(input, env)),
      inviteMember: (input) =>
        run("Failed to invite org member", () => inviteOrgMember(input, env)),
      listMembers: (orgId, options) =>
        run("Failed to list org members", () => listOrgMembers(orgId, options ?? {}, env)),
      setSeatPolicy: (input) =>
        run("Failed to set seat policy", () => setOrgSeatPolicy(input, env)),
      setMemberReportsTo: (input) =>
        run("Failed to set member reports-to", () => setMemberReportsTo(input, env)),
      transferManagerToReport: (input) =>
        run("Failed to transfer manager to report", () => transferManagerToReport(input, env)),
      suspendMember: (input) =>
        run("Failed to suspend org member", () => suspendOrgMember(input, env)),
      removeMember: (input) =>
        run("Failed to remove org member", () => removeOrgMember(input, env)),
      changeMemberRole: (input) =>
        run("Failed to change org member role", () => changeOrgMemberRole(input, env)),
      reactivateMember: (input) =>
        run("Failed to reactivate org member", () => reactivateOrgMember(input, env)),
      allocateFromPool: (input) =>
        run("Failed to allocate from pool", () => allocateFromPoolToMember(input, env)),
      transferWithinOrg: (input) =>
        run("Failed to transfer within org", () => transferWithinOrg(input, env)),
      distributePeriod: (input) =>
        run("Failed to distribute org period", () => distributeOrgPeriod(input, env)),
    })
  );
}
