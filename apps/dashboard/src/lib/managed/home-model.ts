/**
 * Home page view-model helpers over existing managed console data sources.
 * Spend/forecast math stays aligned with Usage (`spendVsForecastFromUsage`).
 */
import type { ReviewItem } from "@/lib/managed/fixtures-ops";
import type { ManagedAuditChainStatus } from "@/lib/managed/live/audit-chain";
import type { ManagedUsageSnapshot } from "@/lib/managed/live/usage";

export const NEEDS_YOU_EMPTY = "Nothing waiting on you.";

export type NeedsYouItem = {
  readonly id: string;
  readonly title: string;
  readonly badge: string;
  readonly badgeTone: "warn" | "neutral";
  readonly body: string;
  readonly meta: string;
  /** Deep link into Review for this item. */
  readonly href: string;
};

export function reviewItemHref(id: string): string {
  return `/review?item=${encodeURIComponent(id)}`;
}

export function buildNeedsYouItems(
  reviewItems: readonly ReviewItem[],
  limit = 5
): readonly NeedsYouItem[] {
  return reviewItems.slice(0, limit).map((item) => ({
    id: item.id,
    title: item.title,
    badge: item.badge,
    badgeTone: item.badgeTone === "warn" ? ("warn" as const) : ("neutral" as const),
    body: item.listMeta,
    meta: item.statusLine,
    href: reviewItemHref(item.id),
  }));
}

export type SpendVsForecast = {
  readonly monthSpent: number;
  readonly monthBudget: number;
  readonly forecast: number;
  readonly forecastNote: string;
  /** Same percentage math as UsageBillingPage. */
  readonly budgetPct: number;
  readonly spentLabel: string;
  readonly forecastLabel: string;
  readonly budgetLabel: string;
  readonly summaryLabel: string;
};

/**
 * Shared spend vs forecast numbers for Home and Usage — no divergent math.
 */
export function spendVsForecastFromUsage(
  usage: Pick<ManagedUsageSnapshot, "monthSpent" | "monthBudget" | "forecast" | "forecastNote">
): SpendVsForecast {
  const monthSpent = usage.monthSpent;
  const monthBudget = usage.monthBudget;
  const forecast = usage.forecast;
  const budgetPct = Math.round((monthSpent / Math.max(monthBudget, 1)) * 100);
  const spentLabel = `$${monthSpent.toLocaleString()}`;
  const forecastLabel = forecast > 0 ? `About $${forecast.toLocaleString()}` : "No forecast yet";
  const budgetLabel = `$${monthBudget.toLocaleString()}`;
  const summaryLabel =
    monthBudget > 0 || monthSpent > 0 ? `${spentLabel} spent · ${forecastLabel}` : "No spend yet";
  return {
    monthSpent,
    monthBudget,
    forecast,
    forecastNote: usage.forecastNote,
    budgetPct,
    spentLabel,
    forecastLabel,
    budgetLabel,
    summaryLabel,
  };
}

export type AuditChainCopy = {
  readonly label: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly showVerified: boolean;
};

function formatVerifiedAt(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, " UTC");
}

/** Honest chain status copy — never a static green label. */
export function auditChainStatusCopy(chain: ManagedAuditChainStatus): AuditChainCopy {
  if (chain.status === "verified" && chain.verifiedAt) {
    const when = formatVerifiedAt(chain.verifiedAt);
    const entries = chain.entries === 1 ? "1 entry" : `${chain.entries.toLocaleString()} entries`;
    return {
      label: `Integrity verified · ${when} · ${entries}`,
      tone: "ok",
      showVerified: true,
    };
  }
  if (chain.status === "failed") {
    const when = chain.verifiedAt ? formatVerifiedAt(chain.verifiedAt) : "just now";
    return {
      label: `Chain verification failed · checked ${when}${
        chain.detail ? ` — ${chain.detail}` : ""
      }`,
      tone: "danger",
      showVerified: false,
    };
  }
  return {
    label: chain.detail?.trim() || "Chain not verified yet",
    tone: "warn",
    showVerified: false,
  };
}
