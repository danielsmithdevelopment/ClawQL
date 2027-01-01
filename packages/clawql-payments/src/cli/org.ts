import {
  createOrg,
  getOrg,
  inviteOrgMember,
  listOrgMembers,
  setOrgSsoPolicy,
  suspendOrgMember,
  removeOrgMember,
  allocateFromPoolToMember,
  distributeOrgPeriod,
} from "../credits/org.js";
import { getOrgUnifiedSpendSummary } from "../credits/org-spend.js";
import { renderOrgSpendPrometheus } from "../credits/org-metrics.js";
import { isCreditsEnabled } from "../credits/config.js";
import { Effect } from "effect";

function requireCredits(): void {
  if (!isCreditsEnabled()) {
    throw new Error("Credits disabled — set CLAWQL_CREDITS_ENABLED=1");
  }
}

export type OrgCliOptions = {
  orgId?: string;
  actorTenantId?: string;
  displayName?: string;
  email?: string;
  memberTenantId?: string;
  allocationRoleId?: string;
  domains?: string;
  amountUsd?: number;
  json?: boolean;
  prometheus?: boolean;
  includeWorm?: boolean;
  /** CPC provision: plan id. */
  planId?: string;
  /** CPC: billing mode. */
  billingMode?: string;
  /** CPC: created via. */
  createdVia?: string;
  /** CPC: Stripe customer id. */
  stripeCustomerId?: string;
  /** CPC: Stripe subscription id. */
  stripeSubscriptionId?: string;
  /** CPC: additional member emails (comma-separated). */
  memberEmails?: string;
  /** CPC: report usage month YYYY-MM. */
  month?: string;
  /** CPC: explicit overage units for report-usage. */
  overageUnits?: number;
  /** The same key again counts once. For `distribute` it names the period. */
  idempotencyKey?: string;
};

async function runPaymentsOrgCreateImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  const admin = options.actorTenantId?.trim();
  if (!orgId || !admin) {
    console.error(
      "Usage: clawql payments org create --org-id acme --actor-tenant cfo [--domains acme.com]"
    );
    return 1;
  }
  const domains = options.domains
    ?.split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const org = await createOrg({
    orgId,
    billingAdminTenantId: admin,
    displayName: options.displayName,
    billingAdminEmail: options.email,
    allowedEmailDomains: domains,
  });
  if (options.json) console.log(JSON.stringify(org, null, 2));
  else console.log(`Created org ${org.orgId} pool=${org.poolTenantId}`);
  return 0;
}

export function runPaymentsOrgCreateEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgCreateImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgCreateEffect} for Effect callers. */
export async function runPaymentsOrgCreate(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgCreateEffect(options));
}

async function runPaymentsOrgShowImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  if (!orgId) {
    console.error("Usage: clawql payments org show --org-id acme");
    return 1;
  }
  const org = await getOrg(orgId);
  if (!org) {
    console.error(`Unknown org: ${orgId}`);
    return 1;
  }
  console.log(JSON.stringify(org, null, 2));
  return 0;
}

export function runPaymentsOrgShowEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgShowImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgShowEffect} for Effect callers. */
export async function runPaymentsOrgShow(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgShowEffect(options));
}

async function runPaymentsOrgSsoImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  const actor = options.actorTenantId?.trim();
  const domains = options.domains
    ?.split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!orgId || !actor || !domains?.length) {
    console.error(
      "Usage: clawql payments org sso --org-id acme --actor-tenant cfo --domains acme.com,acme.co.uk"
    );
    return 1;
  }
  const org = await setOrgSsoPolicy({
    orgId,
    actorTenantId: actor,
    allowedEmailDomains: domains,
  });
  if (options.json) console.log(JSON.stringify(org.sso, null, 2));
  else
    console.log(`SSO domains for ${org.orgId}: ${(org.sso?.allowedEmailDomains ?? []).join(", ")}`);
  return 0;
}

export function runPaymentsOrgSsoEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgSsoImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgSsoEffect} for Effect callers. */
export async function runPaymentsOrgSso(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgSsoEffect(options));
}

async function runPaymentsOrgInviteImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  const actor = options.actorTenantId?.trim();
  const email = options.email?.trim();
  const role = options.allocationRoleId?.trim() || "employee";
  if (!orgId || !actor || !email) {
    console.error(
      "Usage: clawql payments org invite --org-id acme --actor-tenant cfo --email intern@acme.com [--role intern]"
    );
    return 1;
  }
  const org = await inviteOrgMember({
    orgId,
    actorTenantId: actor,
    email,
    allocationRoleId: role,
    memberTenantId: options.memberTenantId,
    displayName: options.displayName,
  });
  const member = org.members.find((m) => m.email === email.toLowerCase());
  if (options.json) console.log(JSON.stringify(member ?? org, null, 2));
  else console.log(`Invited ${email} → ${member?.memberTenantId} (${role})`);
  return 0;
}

export function runPaymentsOrgInviteEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgInviteImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgInviteEffect} for Effect callers. */
export async function runPaymentsOrgInvite(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgInviteEffect(options));
}

async function runPaymentsOrgMembersImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  if (!orgId) {
    console.error("Usage: clawql payments org members --org-id acme [--actor-tenant cfo]");
    return 1;
  }
  const members = await listOrgMembers(orgId, {
    status: "any",
    actorTenantId: options.actorTenantId,
  });
  if (options.json) console.log(JSON.stringify(members, null, 2));
  else {
    for (const m of members) {
      console.log(
        `${m.status.padEnd(10)} ${m.orgRole.padEnd(14)} ${m.allocationRoleId.padEnd(10)} ${m.memberTenantId} ${m.email ?? ""}`
      );
    }
  }
  return 0;
}

export function runPaymentsOrgMembersEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgMembersImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgMembersEffect} for Effect callers. */
export async function runPaymentsOrgMembers(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgMembersEffect(options));
}

async function runPaymentsOrgSuspendImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  const actor = options.actorTenantId?.trim();
  const member = options.memberTenantId?.trim();
  if (!orgId || !actor || !member) {
    console.error(
      "Usage: clawql payments org suspend --org-id acme --actor-tenant cfo --member-tenant …"
    );
    return 1;
  }
  await suspendOrgMember({ orgId, actorTenantId: actor, memberTenantId: member });
  console.log(`Suspended ${member} in ${orgId}`);
  return 0;
}

export function runPaymentsOrgSuspendEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgSuspendImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgSuspendEffect} for Effect callers. */
export async function runPaymentsOrgSuspend(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgSuspendEffect(options));
}

async function runPaymentsOrgRemoveImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  const actor = options.actorTenantId?.trim();
  const member = options.memberTenantId?.trim();
  if (!orgId || !actor || !member) {
    console.error(
      "Usage: clawql payments org remove --org-id acme --actor-tenant cfo --member-tenant …"
    );
    return 1;
  }
  await removeOrgMember({ orgId, actorTenantId: actor, memberTenantId: member });
  console.log(`Removed ${member} from ${orgId}`);
  return 0;
}

export function runPaymentsOrgRemoveEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgRemoveImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgRemoveEffect} for Effect callers. */
export async function runPaymentsOrgRemove(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgRemoveEffect(options));
}

async function runPaymentsOrgAllocateImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  const actor = options.actorTenantId?.trim();
  const member = options.memberTenantId?.trim();
  const cents = Math.round((options.amountUsd ?? 0) * 100);
  const idempotencyKey = options.idempotencyKey?.trim();
  if (!orgId || !actor || !member || cents <= 0 || !idempotencyKey) {
    console.error(
      "Usage: clawql payments org allocate --org-id acme --actor-tenant cfo --member-tenant … --amount 10 --idempotency-key 2027-01-ann\n" +
        "Choose a new key for each allocation. If you are not sure that a command worked, run it again with the same key: it counts once."
    );
    return 1;
  }
  const result = await allocateFromPoolToMember({
    orgId,
    actorTenantId: actor,
    toMemberTenantId: member,
    amountCents: cents,
    idempotencyKey,
  });
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else if (result.alreadyExisted) {
    console.log(`Already allocated with this key: ${cents}c → ${member} (${result.transferId})`);
  } else console.log(`Allocated ${cents}c → ${member} (${result.transferId})`);
  return 0;
}

export function runPaymentsOrgAllocateEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgAllocateImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgAllocateEffect} for Effect callers. */
export async function runPaymentsOrgAllocate(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgAllocateEffect(options));
}

async function runPaymentsOrgDistributeImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  const actor = options.actorTenantId?.trim();
  if (!orgId || !actor) {
    console.error(
      "Usage: clawql payments org distribute --org-id acme --actor-tenant cfo [--idempotency-key 2027-01]\n" +
        "The key names the period, and one period counts once. Without it, the period is today (UTC)."
    );
    return 1;
  }
  const result = await distributeOrgPeriod({
    orgId,
    actorTenantId: actor,
    idempotencyPrefix: options.idempotencyKey,
  });
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

export function runPaymentsOrgDistributeEffect(
  options: OrgCliOptions
): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgDistributeImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgDistributeEffect} for Effect callers. */
export async function runPaymentsOrgDistribute(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgDistributeEffect(options));
}

async function runPaymentsOrgSpendImpl(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  if (!orgId) {
    console.error("Usage: clawql payments org spend --org-id acme [--prometheus] [--include-worm]");
    return 1;
  }
  const summary = await getOrgUnifiedSpendSummary({
    orgId,
    actorTenantId: options.actorTenantId,
    includeWormSpend: options.includeWorm,
  });
  if (options.prometheus) {
    const { renderOrgWaterfallPrometheus } = await import("../credits/org-waterfall-metrics.js");
    process.stdout.write(renderOrgSpendPrometheus(summary));
    process.stdout.write(renderOrgWaterfallPrometheus());
    return 0;
  }
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}

export function runPaymentsOrgSpendEffect(options: OrgCliOptions): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsOrgSpendImpl(options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsOrgSpendEffect} for Effect callers. */
export async function runPaymentsOrgSpend(options: OrgCliOptions): Promise<number> {
  return Effect.runPromise(runPaymentsOrgSpendEffect(options));
}

export async function runPaymentsOrgProvision(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const email = options.email?.trim();
  const orgName = options.displayName?.trim() || options.orgId?.trim();
  const planId = options.planId?.trim() || "";
  if (!email || !orgName) {
    console.error(
      "Usage: clawql payments org provision --email owner@acme.com --name Acme [--org-id acme] [--plan team] [--billing-mode stripe_invoice]"
    );
    return 1;
  }
  const billingMode = (options.billingMode?.trim() ||
    (options.createdVia === "self_serve" ? "stripe_checkout" : "stripe_invoice")) as
    "stripe_checkout" | "stripe_invoice" | "hybrid" | "credits_only" | "store_iap" | "dual";
  const createdVia =
    options.createdVia?.trim() === "self_serve" ? "self_serve" : "enterprise_sales";
  const memberEmails = options.memberEmails
    ?.split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const domains = options.domains
    ?.split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const { Effect } = await import("effect");
  const { ProvisionOrgService } = await import("../provisioning/index.js");
  const { runPaymentsEffect } = await import("../runtime/payments-effect-runtime.js");

  const result = await runPaymentsEffect(
    Effect.gen(function* () {
      const svc = yield* ProvisionOrgService;
      return yield* svc.provisionOrg({
        orgName,
        orgId: options.orgId?.trim(),
        ownerEmail: email,
        planId,
        createdVia,
        billingMode,
        stripeCustomerId: options.stripeCustomerId,
        stripeSubscriptionId: options.stripeSubscriptionId,
        additionalMemberEmails: memberEmails,
        allowedEmailDomains: domains,
        ownerMemberTenantId: options.actorTenantId?.trim(),
      });
    })
  );

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ...result,
          apiKey: result.apiKey,
        },
        null,
        2
      )
    );
  } else {
    console.log(
      `Provisioned org ${result.orgId} owner=${result.ownerMemberTenantId} plan=${result.planId} mode=${result.billingMode}`
    );
    if (result.apiKey) {
      console.log(`API key (shown once): ${result.apiKey}`);
    }
  }
  return 0;
}

export async function runPaymentsOrgReportUsage(options: OrgCliOptions): Promise<number> {
  requireCredits();
  const orgId = options.orgId?.trim();
  if (!orgId) {
    console.error(
      "Usage: clawql payments org report-usage --org-id acme [--month YYYY-MM] [--overage N]"
    );
    return 1;
  }
  const { Effect } = await import("effect");
  const { ReportUsageService } = await import("../provisioning/index.js");
  const { runPaymentsEffect } = await import("../runtime/payments-effect-runtime.js");

  const result = await runPaymentsEffect(
    Effect.gen(function* () {
      const svc = yield* ReportUsageService;
      return yield* svc.reportUsageToStripe({
        orgId,
        month: options.month,
        overageUnits: options.overageUnits,
      });
    })
  );
  console.log(JSON.stringify(result, null, 2));
  return result.reported ? 0 : 0;
}
