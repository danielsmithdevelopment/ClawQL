import { estimateCostUsd } from "clawql-inference/keys";
import { getOrg, getOrgUnifiedSpendSummaryEffect, resolveStripeApiBase } from "clawql-payments";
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
import { readAgentChatUsage } from "@/lib/managed/live/agent-chat-usage";
import { MANAGED_LAUNCH_INCLUDED_SURFACES } from "@/lib/managed/nav";
import { isManagedMultiTenantModeEffect } from "@/lib/managed/org-home";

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
  /** Present when Stripe reports a failed renewal the billing admin must fix. */
  readonly billingAlert?: string | null;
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
  /** Model calls through the gateway this calendar month (UTC). */
  readonly modelCalls?: {
    readonly calls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  readonly daily: readonly {
    readonly label: string;
    readonly amount: number;
    readonly weekend?: boolean;
    readonly today?: boolean;
  }[];
  readonly plan: ManagedUsagePlan;
  /** Turn count only. Not a charge, and not reconciled to a provider bill. */
  readonly agentChatMeteringNote: string | null;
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
  agentChatMeteringNote: null,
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
    agentChatMeteringNote: null,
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
      const now = new Date();
      const inference = yield* Effect.tryPromise({
        try: () => inferenceUsageForOrg({ orgId, env, now }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.orDie);
      const agentChatUsage = yield* Effect.tryPromise({
        try: () => readAgentChatUsage(orgId, env),
        catch: () => ({ sessions: [] }),
      }).pipe(Effect.catch(() => Effect.succeed({ sessions: [] })));
      const agentChatTurns = agentChatUsage.sessions.reduce((sum, row) => sum + row.turns, 0);
      const agentChatTokens = agentChatUsage.sessions.reduce(
        (sum, row) => sum + row.promptTokens + row.completionTokens,
        0
      );
      const monthSpent = roundCents(Math.max(spentFromWorm, 0) + inference.month.usd);
      const forecast = forecastMonthUsd(monthSpent, now);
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
        forecast,
        forecastNote:
          monthSpent > 0
            ? "For the whole month, if spending continues at this month's rate."
            : "No spend recorded this month.",
        todaySpent: roundCents(inference.todayUsd),
        todayNote: "Model calls since 00:00 UTC.",
        modelCalls: {
          calls: inference.month.calls,
          inputTokens: inference.month.inputTokens,
          outputTokens: inference.month.outputTokens,
        },
        agentChatMeteringNote:
          agentChatTurns > 0
            ? `Agent Chat recorded ${agentChatTurns} turn${agentChatTurns === 1 ? "" : "s"}${
                agentChatTokens > 0 ? ` · ${agentChatTokens} tokens` : ""
              }. This count is not a charge and is not reconciled to a provider bill.`
            : null,
        planRenews:
          planName !== "—"
            ? `${summary.displayName ?? summary.orgId} · ${planName}`
            : `${summary.displayName ?? summary.orgId} · credits live`,
        // Never fall back to Acme fixture rows for empty orgs.
        teamRows,
        daily: inference.daily,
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
          forecast,
          forecastNote:
            monthSpent > 0
              ? `At this month's rate, about $${forecast.toLocaleString()} for the whole month.`
              : "The forecast appears after the first model calls this month.",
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
      const withLimits = !saved
        ? snapshot
        : {
            ...snapshot,
            monthBudget:
              typeof saved.monthBudget === "number" && Number.isFinite(saved.monthBudget)
                ? saved.monthBudget
                : snapshot.monthBudget,
            payment: {
              ...snapshot.payment,
              monthlyBudget:
                typeof saved.monthBudget === "number" && Number.isFinite(saved.monthBudget)
                  ? saved.monthBudget
                  : snapshot.monthBudget,
              // Hard stop is not enforced — budget is display/forecast comparison only.
              at100: "alert" as const,
              alerts:
                snapshot.payment.alerts === "Not configured"
                  ? "Shown against forecast (no notifications yet)"
                  : snapshot.payment.alerts,
            },
          };

      const billing = yield* Effect.tryPromise({
        try: () =>
          loadStripeBillingOverlay({
            env,
            customerId: org?.stripeCustomerId ?? null,
            subscriptionId: org?.stripeSubscriptionId ?? null,
          }),
        catch: () => null,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (!billing) return withLimits satisfies ManagedUsageSnapshot;
      return {
        ...withLimits,
        planRenews: billing.planRenews ?? withLimits.planRenews,
        plan: {
          ...withLimits.plan,
          renews: billing.planRenews ?? withLimits.plan.renews,
          ...(billing.seats === null
            ? {}
            : {
                members: `${memberCount} of ${billing.seats} seat${billing.seats === 1 ? "" : "s"} used`,
              }),
          invoices: billing.invoices,
        },
        payment: {
          ...withLimits.payment,
          card: billing.card ?? withLimits.payment.card,
          alerts: billing.billingAlert ?? withLimits.payment.alerts,
          billingAlert: billing.billingAlert,
        },
      } satisfies ManagedUsageSnapshot;
    }),
  }).pipe(Effect.map(({ data, source }) => ({ usage: data, source })));
};

const DAILY_WINDOW_DAYS = 14;

export type InferenceUsageRollup = {
  /** This calendar month (UTC). */
  readonly month: {
    readonly calls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly usd: number;
  };
  /** Dollars per UTC day for the last 14 days, oldest first. */
  readonly daily: ManagedUsageSnapshot["daily"];
  readonly todayUsd: number;
};

/** One org's model calls, priced from the published token card. */
export async function inferenceUsageForOrg(input: {
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Promise<InferenceUsageRollup> {
  const now = input.now ?? new Date();
  const month = { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 };
  const usdByDay = new Map<string, number>();
  const home = input.env.CLAWQL_HOME?.trim();
  let raw = "";
  if (home) {
    try {
      raw = await readFile(join(home, "Inference", "calls.jsonl"), "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  }
  const monthPrefix = now.toISOString().slice(0, 7);
  const sharedHome = Effect.runSync(isManagedMultiTenantModeEffect(input.env));
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let row: {
      orgId?: string;
      timestamp?: string;
      modelId?: string;
      usage?: { inputTokens?: number; outputTokens?: number };
    };
    try {
      row = JSON.parse(line);
    } catch {
      continue; // A line cut short by a crash is not a call we can count.
    }
    // The file is shared by every org on this deployment.
    if (row.orgId ? row.orgId !== input.orgId : sharedHome) continue;
    const day = String(row.timestamp ?? "").slice(0, 10);
    const inputTokens = row.usage?.inputTokens ?? 0;
    const outputTokens = row.usage?.outputTokens ?? 0;
    const usd = estimateCostUsd({ inputTokens, outputTokens }, row.modelId);
    usdByDay.set(day, (usdByDay.get(day) ?? 0) + usd);
    if (!day.startsWith(monthPrefix)) continue;
    month.calls += 1;
    month.inputTokens += inputTokens;
    month.outputTokens += outputTokens;
    month.usd += usd;
  }
  const today = now.toISOString().slice(0, 10);
  const daily = Array.from({ length: DAILY_WINDOW_DAYS }, (_, index) => {
    const date = new Date(now.getTime() - (DAILY_WINDOW_DAYS - 1 - index) * 86_400_000);
    const day = date.toISOString().slice(0, 10);
    return {
      label: date.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
      amount: roundCents(usdByDay.get(day) ?? 0),
      ...([0, 6].includes(date.getUTCDay()) ? { weekend: true } : {}),
      ...(day === today ? { today: true } : {}),
    };
  });
  return {
    month,
    daily: daily.some((entry) => entry.amount > 0) ? daily : [],
    todayUsd: usdByDay.get(today) ?? 0,
  };
}

function roundCents(usd: number): number {
  return Math.round(usd * 100) / 100;
}

/** Month-end spend if the rest of the month goes like the part so far (UTC). */
export function forecastMonthUsd(monthSpent: number, now: Date): number {
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  // A first day that has just begun would multiply one call by a whole month.
  const elapsedMs = Math.max(now.getTime() - monthStart, 86_400_000);
  return roundCents((monthSpent * (nextMonth - monthStart)) / elapsedMs);
}

type StripeInvoiceRow = {
  readonly id?: string;
  readonly status?: string;
  readonly amount_due?: number;
  readonly amount_paid?: number;
  readonly currency?: string;
  readonly period_start?: number;
  readonly period_end?: number;
  readonly hosted_invoice_url?: string | null;
  readonly billing_reason?: string | null;
  readonly lines?: {
    readonly data?: readonly {
      readonly description?: string | null;
      readonly quantity?: number | null;
      readonly amount?: number | null;
    }[];
  };
};

type StripePaymentMethodRow = {
  readonly card?: { readonly brand?: string; readonly last4?: string };
};

type StripeSubscriptionRow = {
  readonly id?: string;
  readonly status?: string;
  readonly current_period_end?: number;
  readonly cancel_at_period_end?: boolean;
  readonly default_payment_method?: StripePaymentMethodRow | string | null;
  readonly items?: {
    readonly data?: readonly {
      readonly quantity?: number;
      readonly current_period_end?: number;
      readonly price?: { readonly recurring?: { readonly interval?: string } | null };
    }[];
  };
};

type StripeCustomerRow = {
  readonly invoice_settings?: {
    readonly default_payment_method?: StripePaymentMethodRow | string | null;
  };
};

export type StripeBillingOverlay = {
  readonly invoices: ManagedUsagePlan["invoices"];
  readonly planRenews: string | null;
  readonly billingAlert: string | null;
  /** Brand and last four digits, when Stripe has a default card. */
  readonly card: string | null;
  /** Seats on the subscription. */
  readonly seats: number | null;
};

function stripeApiBase(env: NodeJS.ProcessEnv): string | null {
  try {
    const url = resolveStripeApiBase(env, env.STRIPE_SECRET_KEY ?? "");
    return url ? url.origin : null;
  } catch {
    return null;
  }
}

async function stripeGetJson(env: NodeJS.ProcessEnv, path: string): Promise<unknown> {
  const base = stripeApiBase(env);
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!base || !key) return null;
  const res = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  if (!res.ok) return null;
  return res.json();
}

function money(cents: number, currency = "usd"): string {
  const amount = (Number.isFinite(cents) ? cents : 0) / 100;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency.toUpperCase(),
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

function periodLabel(start?: number, end?: number): string {
  const stamp = end || start;
  if (!stamp) return "Billing period";
  return new Date(stamp * 1000).toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** Map Stripe invoice rows onto the Usage invoices table. Exported for tests. */
export function mapStripeInvoices(rows: readonly StripeInvoiceRow[]): ManagedUsagePlan["invoices"] {
  return rows.map((row) => {
    const status = String(row.status || "open");
    const failed = status === "open" || status === "uncollectible" || status === "past_due";
    const paid = status === "paid";
    const usageLine = row.lines?.data?.find((line) =>
      /inference|usage|meter/i.test(String(line.description || ""))
    );
    const usageNote =
      usageLine && typeof usageLine.quantity === "number"
        ? `${usageLine.quantity} metered calls`
        : row.billing_reason === "subscription_cycle"
          ? "Cycle invoice"
          : "";
    return {
      period: periodLabel(row.period_start, row.period_end),
      amount: money(
        paid ? (row.amount_paid ?? row.amount_due ?? 0) : (row.amount_due ?? 0),
        row.currency
      ),
      status: paid ? "Paid" : failed ? "Payment failed" : status,
      statusTone: paid ? ("ok" as const) : failed ? ("danger" as const) : ("neutral" as const),
      extra: row.hosted_invoice_url?.trim() || usageNote || row.id || "",
    };
  });
}

const usDate = (seconds: number): string =>
  new Date(seconds * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

function cardLabel(...candidates: readonly unknown[]): string | null {
  for (const candidate of candidates) {
    const card = (candidate as StripePaymentMethodRow | null | undefined)?.card;
    if (!card?.last4) continue;
    const brand = card.brand ? card.brand.charAt(0).toUpperCase() + card.brand.slice(1) : "Card";
    return `${brand} ending in ${card.last4}`;
  }
  return null;
}

/**
 * What Stripe says about one org's subscription. An org that Stripe does not know has
 * no billing to show: never ask Stripe for a list without this org's customer id.
 */
async function loadStripeBillingOverlay(input: {
  env: NodeJS.ProcessEnv;
  customerId: string | null;
  subscriptionId: string | null;
}): Promise<StripeBillingOverlay | null> {
  if (!stripeApiBase(input.env) || !input.env.STRIPE_SECRET_KEY?.trim()) return null;
  const customerId = input.customerId?.trim();
  if (!customerId) return null;
  const customerParam = encodeURIComponent(customerId);
  const invoiceBody = (await stripeGetJson(
    input.env,
    `/v1/invoices?customer=${customerParam}&limit=20`
  )) as { data?: StripeInvoiceRow[] } | null;
  const invoices = mapStripeInvoices(Array.isArray(invoiceBody?.data) ? invoiceBody.data : []);

  let subscription: StripeSubscriptionRow | null = null;
  if (input.subscriptionId?.trim()) {
    subscription = (await stripeGetJson(
      input.env,
      `/v1/subscriptions/${encodeURIComponent(input.subscriptionId.trim())}?expand[]=default_payment_method`
    )) as StripeSubscriptionRow | null;
  } else {
    const listed = (await stripeGetJson(
      input.env,
      `/v1/subscriptions?customer=${customerParam}&status=all&limit=5&expand[]=data.default_payment_method`
    )) as { data?: StripeSubscriptionRow[] } | null;
    subscription = listed?.data?.[0] ?? null;
  }
  const customer = (await stripeGetJson(
    input.env,
    `/v1/customers/${customerParam}?expand[]=invoice_settings.default_payment_method`
  )) as StripeCustomerRow | null;

  const status = String(subscription?.status || "");
  const failed = status === "past_due" || status === "unpaid";
  const item = subscription?.items?.data?.[0];
  // Newer Stripe API versions report the period on the item instead of the subscription.
  const periodEnd = subscription?.current_period_end ?? item?.current_period_end;
  const interval = item?.price?.recurring?.interval === "year" ? "yearly" : "monthly";
  const billingAlert =
    status === "unpaid"
      ? "Payment is unpaid. The organization is read-only until payment is recovered. Data is kept and export remains available."
      : failed
        ? "Payment failed at renewal. Stripe is retrying. Update the card in the billing portal."
        : null;
  const planRenews = failed
    ? billingAlert
    : !periodEnd
      ? null
      : status === "canceled"
        ? "Cancelled"
        : subscription?.cancel_at_period_end
          ? `Cancelled. Access lasts until ${usDate(periodEnd)}`
          : `Billed ${interval}, renews ${usDate(periodEnd)}`;
  return {
    invoices,
    planRenews,
    billingAlert,
    card: cardLabel(
      subscription?.default_payment_method,
      customer?.invoice_settings?.default_payment_method
    ),
    seats: typeof item?.quantity === "number" ? item.quantity : null,
  };
}
