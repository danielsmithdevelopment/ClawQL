import { getOrg, getOrgUnifiedSpendSummaryEffect } from "clawql-payments";
import { Effect } from "effect";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { DAILY_SPEND, TEAM_SPEND, USAGE_SUMMARY } from "@/lib/managed/fixtures";
import {
  managedOrgId,
  managedTenantId,
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import { loadManagedUsageLimitsEffect } from "@/lib/managed/live/usage-limits";
import { MANAGED_LAUNCH_INCLUDED_SURFACES } from "@/lib/managed/nav";

export type ManagedUsagePlan = {
  readonly planId: string;
  readonly planName: string;
  readonly renews: string;
  readonly members: string;
  readonly modelUsage: string;
  readonly included: string;
  readonly auditRetention: string;
  readonly creditBalance: string;
  readonly creditNote: string;
  readonly autoTopUp: boolean;
  readonly invoices: readonly {
    readonly period: string;
    readonly amount: string;
    readonly status: string;
    readonly statusTone: "ok" | "warn" | "danger" | "neutral";
    readonly extra: string;
  }[];
};

export type ManagedUsagePayment = {
  readonly card: string;
  readonly invoiceEmail: string;
  readonly taxId: string;
  readonly monthlyBudget: number;
  readonly forecast: number;
  readonly forecastNote: string;
  readonly alerts: string;
  readonly at100: "alert" | "hard-stop";
  readonly teamBudgets: readonly { readonly team: string; readonly amount: number }[];
  readonly stripeCustomerId: string | null;
  readonly billingMode: string | null;
};

export type ManagedUsageSnapshot = {
  readonly monthSpent: number;
  readonly monthBudget: number;
  readonly forecast: number;
  readonly forecastNote: string;
  readonly todaySpent: number;
  readonly todayNote: string;
  readonly planRenews: string;
  readonly teamRows: readonly {
    readonly team: string;
    readonly spent: number;
    readonly budget: number;
    readonly requests: number;
    readonly toolCalls: number;
    readonly alert?: string;
  }[];
  readonly daily: readonly {
    readonly label: string;
    readonly amount: number;
    readonly weekend?: boolean;
    readonly today?: boolean;
  }[];
  readonly plan: ManagedUsagePlan;
  readonly payment: ManagedUsagePayment;
  readonly meta: {
    readonly orgId: string;
    readonly totalCreditsCents: number;
    readonly poolSpendableCents: number;
    readonly memberCount: number;
    readonly generatedAt: string;
  };
};

function centsToDollars(cents: number): number {
  return Math.round(cents) / 100;
}

function formatUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(centsToDollars(cents));
}

function titleCasePlan(planId: string): string {
  if (!planId) return "—";
  return planId.charAt(0).toUpperCase() + planId.slice(1);
}

/**
 * Honesty for the Payment tab: the live payload does not load Stripe payment-method
 * digits. Never invent card last4. For billed/Stripe-linked orgs, say payments are
 * managed in Stripe (Customer Portal) instead of claiming "No payment method on file".
 */
export function managedPaymentMethodLabel(input: {
  readonly stripeCustomerId?: string | null;
  readonly planId?: string | null;
  readonly billingMode?: string | null;
}): string {
  const billed =
    Boolean(input.stripeCustomerId?.trim()) ||
    Boolean(input.planId?.trim()) ||
    Boolean(input.billingMode?.trim());
  return billed ? "Managed in Stripe" : "No payment method on file";
}

const EMPTY_PLAN: ManagedUsagePlan = {
  planId: "",
  planName: "—",
  renews: "No billing cycle yet",
  members: "No seats yet",
  modelUsage: "Usage appears after metering is connected",
  included: MANAGED_LAUNCH_INCLUDED_SURFACES,
  auditRetention: "1 year included",
  creditBalance: "$0.00",
  creditNote: "Prepaid credits appear after your first top-up or plan provision.",
  autoTopUp: false,
  invoices: [],
};

const EMPTY_PAYMENT: ManagedUsagePayment = {
  card: "No payment method on file",
  invoiceEmail: "",
  taxId: "Not added",
  monthlyBudget: 0,
  forecast: 0,
  forecastNote: "Forecasts appear once usage metering is connected.",
  alerts: "Not configured",
  at100: "alert",
  teamBudgets: [],
  stripeCustomerId: null,
  billingMode: null,
};

const FIXTURE_USAGE: ManagedUsageSnapshot = {
  monthSpent: USAGE_SUMMARY.monthSpent,
  monthBudget: USAGE_SUMMARY.monthBudget,
  forecast: USAGE_SUMMARY.forecast,
  forecastNote: USAGE_SUMMARY.forecastNote,
  todaySpent: USAGE_SUMMARY.todaySpent,
  todayNote: USAGE_SUMMARY.todayNote,
  planRenews: USAGE_SUMMARY.planRenews,
  teamRows: TEAM_SPEND,
  daily: DAILY_SPEND,
  plan: {
    planId: "team",
    planName: "Team",
    renews: "Billed monthly, renews Nov 1",
    members: "5 seats · billed per member",
    modelUsage: "Inference billed on usage after included credits",
    included: MANAGED_LAUNCH_INCLUDED_SURFACES,
    auditRetention: "1 year included · extendable in Data & privacy",
    creditBalance: "$250.00",
    creditNote: "Used before your card is charged. At October's pace this covers about one day.",
    autoTopUp: true,
    invoices: [
      {
        period: "October 2026",
        amount: "About $7,800, estimated",
        status: "Due Nov 1",
        statusTone: "neutral",
        extra: "Not issued",
      },
      {
        period: "September 2026",
        amount: "$2,912.40",
        status: "Paid",
        statusTone: "ok",
        extra: "PDF",
      },
    ],
  },
  payment: {
    card: "Visa ending 4242, expires 08/28",
    invoiceEmail: "billing@acme.example",
    taxId: "Not added",
    monthlyBudget: 3000,
    forecast: 7800,
    forecastNote:
      "October is forecast at about $7,800 against a $3,000 monthly budget. Spend continues past the budget; hard stop is not available yet.",
    alerts: "Shown against forecast (no notifications yet)",
    at100: "alert",
    teamBudgets: [
      { team: "documents", amount: 1200 },
      { team: "support", amount: 800 },
      { team: "operations", amount: 500 },
      { team: "experiments", amount: 150 },
    ],
    stripeCustomerId: null,
    billingMode: null,
  },
  meta: {
    orgId: "fixture",
    totalCreditsCents: 0,
    poolSpendableCents: 0,
    memberCount: TEAM_SPEND.length,
    generatedAt: new Date(0).toISOString(),
  },
};

export const loadManagedUsageEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Effect.Effect<{ readonly usage: ManagedUsageSnapshot; readonly source: "live" | "fixture" }> => {
  const env = input.env ?? process.env;
  const orgId = (input.orgId ?? managedOrgId(env) ?? "").trim() || undefined;
  const actorTenantId = managedTenantId(env);

  const EMPTY_USAGE: ManagedUsageSnapshot = {
    monthSpent: 0,
    monthBudget: 0,
    forecast: 0,
    forecastNote: "No usage data yet.",
    todaySpent: 0,
    todayNote: "Daily spend series will appear when usage metering is connected.",
    planRenews: "—",
    teamRows: [],
    daily: [],
    plan: EMPTY_PLAN,
    payment: EMPTY_PAYMENT,
    meta: {
      orgId: orgId ?? "",
      totalCreditsCents: 0,
      poolSpendableCents: 0,
      memberCount: 0,
      generatedAt: new Date(0).toISOString(),
    },
  };

  return resolveWithFallbackEffect<ManagedUsageSnapshot>({
    source: readManagedDataSource(env),
    fixture: FIXTURE_USAGE,
    empty: EMPTY_USAGE,
    env,
    isLiveUseful: (u) => u.meta.orgId !== "fixture" && u.meta.orgId !== "",
    live: Effect.gen(function* () {
      if (!orgId) {
        return EMPTY_USAGE;
      }
      const summary = yield* getOrgUnifiedSpendSummaryEffect({
        orgId,
        actorTenantId,
        includeWormSpend: true,
      });
      const org = yield* Effect.tryPromise({
        try: () => getOrg(orgId, env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.catch(() => Effect.succeed(null)));

      const spentFromWorm = summary.wormSpend?.totalUsd ?? 0;
      const creditsDollars = centsToDollars(summary.totalCreditsCents);
      const teamRows = summary.members.map((m) => {
        const spent = centsToDollars(Math.max(0, -Math.min(0, m.balanceCents)));
        const budget = Math.max(centsToDollars(m.spendableCents) + spent, 1);
        return {
          team: m.displayName || m.email || m.memberTenantId,
          spent: centsToDollars(m.balanceCents),
          budget,
          requests: 0,
          toolCalls: 0,
        };
      });
      const inferenceSpent = yield* Effect.tryPromise({
        try: () => inferenceSpendUsd(env),
        catch: () => 0,
      }).pipe(Effect.catch(() => Effect.succeed(0)));
      const monthSpent = (spentFromWorm > 0 ? spentFromWorm : 0) + inferenceSpent;
      const planId = org?.planId ?? "";
      const planName = titleCasePlan(planId);
      const memberCount = summary.members.length;
      const creditBalance = formatUsd(summary.totalCreditsCents);
      const invoiceEmail =
        summary.members.find((m) => m.orgRole === "billing_admin")?.email?.trim() ||
        summary.members[0]?.email?.trim() ||
        "";

      const snapshot = {
        monthSpent,
        monthBudget: Math.max(creditsDollars, monthSpent, 0),
        forecast: monthSpent > 0 ? Math.round(monthSpent * 2.5) : 0,
        forecastNote:
          spentFromWorm > 0
            ? "Forecast is a rough projection from WORM spend until daily metering lands."
            : "No WORM spend rows yet — showing credit balances by member.",
        todaySpent: 0,
        todayNote: "Daily spend series will appear when usage metering is connected.",
        planRenews:
          planName !== "—"
            ? `${summary.displayName ?? summary.orgId} · ${planName}`
            : `${summary.displayName ?? summary.orgId} · credits live`,
        // Never fall back to Acme fixture rows for empty orgs.
        teamRows,
        daily: [],
        plan: {
          planId,
          planName: planName || "—",
          renews: org?.billingMode
            ? `Billing mode: ${org.billingMode.replace(/_/g, " ")}`
            : "No billing cycle linked yet",
          members:
            memberCount > 0 ? `${memberCount} seat${memberCount === 1 ? "" : "s"}` : "No seats yet",
          modelUsage: "Inference billed on usage after included credits",
          included: MANAGED_LAUNCH_INCLUDED_SURFACES,
          auditRetention: "1 year included · extendable in Data & privacy",
          creditBalance,
          creditNote:
            summary.totalCreditsCents > 0
              ? "Prepaid credits are used before your card is charged."
              : "Prepaid credits appear after your first top-up or plan provision.",
          autoTopUp: false,
          invoices: [],
        },
        payment: {
          card: managedPaymentMethodLabel({
            stripeCustomerId: org?.stripeCustomerId,
            planId: org?.planId,
            billingMode: org?.billingMode,
          }),
          invoiceEmail,
          taxId: "Not added",
          monthlyBudget: Math.max(creditsDollars, 0),
          forecast: monthSpent > 0 ? Math.round(monthSpent * 2.5) : 0,
          forecastNote:
            monthSpent > 0
              ? `Projected from recent WORM spend (~$${Math.round(monthSpent * 2.5).toLocaleString()}).`
              : "Forecasts appear once usage metering is connected.",
          alerts: "Not configured",
          at100: "alert" as const,
          teamBudgets: teamRows.map((row) => ({
            team: row.team,
            amount: Math.round(row.budget),
          })),
          stripeCustomerId: org?.stripeCustomerId ?? null,
          billingMode: org?.billingMode ?? null,
        },
        meta: {
          orgId: summary.orgId,
          totalCreditsCents: summary.totalCreditsCents,
          poolSpendableCents: summary.poolSpendableCents,
          memberCount: summary.members.length,
          generatedAt: summary.generatedAt,
        },
      } satisfies ManagedUsageSnapshot;

      // Fail closed on corrupt usage-limits.json (do not catch → empty overlay).
      const saved = yield* loadManagedUsageLimitsEffect({ orgId, env });
      if (!saved) return snapshot;

      const monthBudget =
        typeof saved.monthBudget === "number" && Number.isFinite(saved.monthBudget)
          ? saved.monthBudget
          : snapshot.monthBudget;

      return {
        ...snapshot,
        monthBudget,
        payment: {
          ...snapshot.payment,
          monthlyBudget: monthBudget,
          // Hard stop is not enforced — budget is display/forecast comparison only.
          at100: "alert" as const,
          alerts:
            snapshot.payment.alerts === "Not configured"
              ? "Shown against forecast (no notifications yet)"
              : snapshot.payment.alerts,
        },
      } satisfies ManagedUsageSnapshot;
    }),
  }).pipe(Effect.map(({ data, source }) => ({ usage: data, source })));
};

/** USD per 1M tokens — same published card as clawql-inference pricing. */
const INFERENCE_RATES_PER_1M: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "openai/gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10 },
  "openai/gpt-4o": { input: 2.5, output: 10 },
};

async function inferenceSpendUsd(env: NodeJS.ProcessEnv): Promise<number> {
  const home = env.CLAWQL_HOME?.trim();
  if (!home) return 0;
  let raw = "";
  try {
    raw = await readFile(join(home, "Inference", "calls.jsonl"), "utf8");
  } catch {
    return 0;
  }
  let total = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as {
        modelId?: string;
        usage?: { inputTokens?: number; outputTokens?: number };
      };
      const rates = INFERENCE_RATES_PER_1M[String(row.modelId || "").toLowerCase()];
      if (!rates) continue;
      const input = row.usage?.inputTokens ?? 0;
      const output = row.usage?.outputTokens ?? 0;
      total += (input * rates.input + output * rates.output) / 1_000_000;
    } catch {
      /* skip damaged rows */
    }
  }
  return total;
}
