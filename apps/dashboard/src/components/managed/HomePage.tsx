"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { FirstRunChecklist } from "@/components/managed/FirstRunChecklist";
import { PageChrome } from "@/components/managed/PageChrome";
import { PageErrorState, PageLoadingState } from "@/components/managed/PageState";
import { StatusDot } from "@/components/managed/StatusDot";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { type ManagedAuditApiChain } from "@/lib/managed/client";
import type { OnboardingChecklistState } from "@/lib/managed/live/onboarding-checklist";
import {
  loadManagedHome,
  readResolvedManagedHome,
  takeManagedHomePrefetch,
  type ManagedHomeBundle,
  type ManagedHomePart,
} from "@/lib/managed/home-prefetch";
import {
  auditChainStatusCopy,
  buildNeedsYouItems,
  NEEDS_YOU_EMPTY,
  spendVsForecastFromUsage,
  type NeedsYouItem,
  type SpendVsForecast,
} from "@/lib/managed/home-model";
import type { HomeActivityItem, HomeStatusCard } from "@/lib/managed/fixtures";
import { cn } from "@/lib/utils";

function copyText(value: string) {
  void navigator.clipboard?.writeText(value);
}

const UNVERIFIED_CHAIN: ManagedAuditApiChain = {
  status: "unverified",
  verifiedAt: null,
  entries: 0,
  latestRoot: null,
  detail: "Chain verification has not run yet.",
};

const NOT_LOADED = "Could not load";

function homeViewFromBundle(bundle: ManagedHomeBundle, orgName: string) {
  const usage = bundle.usage?.usage;
  const reviewItems = Array.isArray(bundle.review?.items) ? bundle.review.items : [];
  const auditEntries = Array.isArray(bundle.audit?.entries) ? bundle.audit.entries : [];
  const nextNeedsYou = [...buildNeedsYouItems(reviewItems)];
  const nextSpend = usage ? spendVsForecastFromUsage(usage) : null;
  const nextChain = bundle.audit?.chain ?? UNVERIFIED_CHAIN;
  const chainCopy = auditChainStatusCopy(nextChain);
  const failed = new Set(bundle.failed);
  const cards: HomeStatusCard[] = [
    {
      id: "review",
      label: "Needs you",
      value: failed.has("Review")
        ? NOT_LOADED
        : nextNeedsYou.length === 0
          ? "Nothing waiting"
          : `${nextNeedsYou.length} pending`,
      tone: failed.has("Review") || nextNeedsYou.length > 0 ? "warn" : "ok",
      href: "/review",
      linkLabel: nextNeedsYou.length > 0 ? "Open Review" : undefined,
    },
    {
      id: "budget",
      label: "Spend vs forecast",
      value: failed.has("Usage") ? NOT_LOADED : (nextSpend?.summaryLabel ?? "No spend yet"),
      tone:
        failed.has("Usage") ||
        (nextSpend &&
          nextSpend.monthBudget > 0 &&
          nextSpend.monthSpent / nextSpend.monthBudget > 0.8)
          ? "warn"
          : "ok",
      progress:
        nextSpend && nextSpend.monthBudget > 0
          ? { value: nextSpend.monthSpent, max: nextSpend.monthBudget }
          : undefined,
      href: "/usage",
      linkLabel: "Usage & billing",
    },
    {
      id: "audit",
      label: "Audit chain",
      value: failed.has("Activity")
        ? NOT_LOADED
        : chainCopy.showVerified
          ? "Verified"
          : nextChain.status === "failed"
            ? "Verification failed"
            : "Not verified",
      tone: failed.has("Activity") ? "warn" : chainCopy.tone === "neutral" ? "ok" : chainCopy.tone,
      href: "/audit",
      linkLabel: "Open audit log",
    },
    {
      id: "connections",
      label: "Org",
      value: orgName || "Your organization",
      tone: "ok",
      href: "/connections",
      linkLabel: "Connections & keys",
    },
  ];
  return {
    failed: bundle.failed,
    status: cards,
    needsYou: nextNeedsYou,
    spend: nextSpend,
    chain: nextChain,
    activity: auditEntries.slice(0, 8).map((e) => ({
      id: e.id,
      kind: e.action,
      summary: `${e.actor} · ${e.outcome}`,
    })),
    gatewayBase: bundle.gateway?.base?.trim() || null,
    endpoints: Array.isArray(bundle.gateway?.endpoints) ? bundle.gateway.endpoints : [],
  };
}

export function HomePage() {
  const session = useManagedSession();
  const prefetched = readResolvedManagedHome();
  const initial = prefetched ? homeViewFromBundle(prefetched, session.orgName) : null;
  const [status, setStatus] = useState<HomeStatusCard[]>(initial?.status ?? []);
  const [needsYou, setNeedsYou] = useState<NeedsYouItem[]>(initial?.needsYou ?? []);
  const [spend, setSpend] = useState<SpendVsForecast | null>(initial?.spend ?? null);
  const [activity, setActivity] = useState<HomeActivityItem[]>(initial?.activity ?? []);
  const [chain, setChain] = useState<ManagedAuditApiChain>(initial?.chain ?? UNVERIFIED_CHAIN);
  const [gatewayBase, setGatewayBase] = useState(initial?.gatewayBase ?? null);
  const [endpoints, setEndpoints] = useState<readonly { path: string; description: string }[]>(
    initial?.endpoints ?? []
  );
  const [checklist, setChecklist] = useState<OnboardingChecklistState | null>(
    prefetched?.onboarding ?? null
  );
  const [failed, setFailed] = useState<readonly ManagedHomePart[]>(initial?.failed ?? []);
  const [loading, setLoading] = useState(!initial);
  const [paintedFromSignIn] = useState(Boolean(initial));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);

  const reloadHome = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    void loadManagedHome()
      .then((bundle) => {
        const view = homeViewFromBundle(bundle, session.orgName);
        setFailed(view.failed);
        setStatus(view.status);
        setNeedsYou(view.needsYou);
        setSpend(view.spend);
        setChain(view.chain);
        setActivity(view.activity);
        if (bundle.onboarding !== undefined) {
          setChecklist(bundle.onboarding ?? null);
        }
        if (bundle.gateway) {
          setGatewayBase(view.gatewayBase);
          setEndpoints(view.endpoints);
        }
        setLoading(false);
      })
      .catch((err: unknown) => {
        setLoadError(
          err instanceof Error ? err.message : "Could not load organization status from the server."
        );
        setLoading(false);
      });
  }, [session.orgName]);

  useEffect(() => {
    const fromSignIn = takeManagedHomePrefetch();
    if (paintedFromSignIn || readResolvedManagedHome()) return;
    let cancelled = false;
    void (fromSignIn ?? loadManagedHome())
      .then((bundle) => {
        if (cancelled) return;
        const view = homeViewFromBundle(bundle, session.orgName);
        setFailed(view.failed);
        setStatus(view.status);
        setNeedsYou(view.needsYou);
        setSpend(view.spend);
        setChain(view.chain);
        setActivity(view.activity);
        if (bundle.onboarding !== undefined) {
          setChecklist(bundle.onboarding ?? null);
        }
        if (bundle.gateway) {
          setGatewayBase(view.gatewayBase);
          // Live empty + anti-demo mocks must not leave endpoints undefined (`.map` crash).
          setEndpoints(view.endpoints);
        }
        setLoadError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(
          err instanceof Error ? err.message : "Could not load organization status from the server."
        );
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session.orgName, paintedFromSignIn]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleNeedsYou = useMemo(() => {
    if (!normalizedQuery) return needsYou;
    return needsYou.filter((item) =>
      `${item.title} ${item.body} ${item.meta} ${item.badge}`
        .toLowerCase()
        .includes(normalizedQuery)
    );
  }, [needsYou, normalizedQuery]);
  const visibleActivity = useMemo(() => {
    if (!normalizedQuery) return activity;
    return activity.filter((item) =>
      `${item.kind} ${item.summary}`.toLowerCase().includes(normalizedQuery)
    );
  }, [activity, normalizedQuery]);
  const visibleEndpoints = useMemo(() => {
    if (!normalizedQuery) return endpoints;
    return endpoints.filter((ep) =>
      `${ep.path} ${ep.description}`.toLowerCase().includes(normalizedQuery)
    );
  }, [endpoints, normalizedQuery]);

  const handleCopy = (target: string, value: string) => {
    copyText(value);
    setCopiedTarget(target);
    window.setTimeout(() => {
      setCopiedTarget((current) => (current === target ? null : current));
    }, 2000);
  };

  const chainCopy = auditChainStatusCopy(chain);

  return (
    <PageChrome
      crumbs={["Home"]}
      title={`Welcome back, ${session.displayName.split(" ")[0]}`}
      description={
        needsYou.length > 0
          ? `${needsYou.length} thing${needsYou.length === 1 ? "" : "s"} need you, and everything else is running.`
          : loading || loadError || failed.length > 0
            ? "Your organization at a glance."
            : "Nothing waiting on you — everything else is ready when you are."
      }
      actions={
        <Link
          href="/connections"
          className="inline-flex min-h-11 items-center rounded-lg bg-slate-900 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-800"
        >
          Add connection
        </Link>
      }
    >
      {loadError || failed.length > 0 ? (
        <PageErrorState
          title="Could not load Home"
          detail={loadError ?? `These parts did not load: ${failed.join(", ")}.`}
          nextStep="Check your connection and try again, or sign in again if your session expired."
          onRetry={reloadHome}
          testId="home-load-error"
        />
      ) : null}

      {!loading && checklist ? (
        <FirstRunChecklist checklist={checklist} onChange={setChecklist} />
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="sr-only" htmlFor="cloud-search">
          Search
        </label>
        <input
          id="cloud-search"
          type="search"
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder="Search review, audit, keys…"
          className="min-h-11 w-full max-w-sm rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none ring-slate-300 placeholder:text-slate-400 focus:ring-2"
        />
      </div>

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Status">
        {(loading ? [] : status).map((card) => (
          <div
            key={card.id}
            className="rounded-xl border border-slate-200/80 bg-white px-3.5 py-3 shadow-sm shadow-slate-900/5"
          >
            <p className="text-xs font-medium text-slate-500">{card.label}</p>
            <p className="mt-1.5 flex items-center gap-2 text-sm font-semibold text-slate-900">
              <StatusDot tone={card.tone} />
              {card.value}
            </p>
            {card.progress ? (
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100">
                <div
                  className="h-full rounded-full bg-amber-500"
                  style={{
                    width: `${Math.min(100, (card.progress.value / card.progress.max) * 100)}%`,
                  }}
                />
              </div>
            ) : null}
            {card.href && card.linkLabel ? (
              <Link
                href={card.href}
                className="mt-2 inline-flex min-h-11 items-center text-xs text-sky-700 hover:underline"
              >
                {card.linkLabel}
              </Link>
            ) : null}
          </div>
        ))}
        {loading ? (
          <PageLoadingState
            label="Loading org status…"
            testId="home-loading"
            className="col-span-full"
          />
        ) : null}
      </section>

      {!loading && spend ? (
        <section
          className="mt-4 grid gap-3 sm:grid-cols-2"
          aria-label="Spend vs forecast"
          data-testid="home-spend-forecast"
        >
          <div className="rounded-xl border border-slate-200/80 bg-white px-3.5 py-3 shadow-sm shadow-slate-900/5">
            <p className="text-xs font-medium text-slate-500">Spent this period</p>
            <p
              className="mt-1.5 text-lg font-semibold text-slate-900"
              data-testid="home-month-spent"
            >
              {spend.spentLabel}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {spend.budgetPct}% of the {spend.budgetLabel} budget
            </p>
          </div>
          <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-3 shadow-sm shadow-slate-900/5">
            <p className="text-xs font-medium text-amber-800">Forecast</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-900" data-testid="home-forecast">
              {spend.forecastLabel}
            </p>
            <p className="mt-1 text-xs text-amber-900">{spend.forecastNote}</p>
          </div>
        </section>
      ) : null}

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Needs you</h2>
            <Link href="/review" className="text-xs font-medium text-sky-700 hover:underline">
              Open Review
            </Link>
          </div>
          {visibleNeedsYou.length === 0 ? (
            <p
              className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-6 text-center text-sm text-slate-500"
              data-testid="home-empty-needs-you"
            >
              {failed.includes("Review")
                ? NOT_LOADED
                : normalizedQuery
                  ? "No waiting items match your search."
                  : NEEDS_YOU_EMPTY}
            </p>
          ) : (
            <ul className="space-y-3">
              {visibleNeedsYou.map((item) => (
                <li key={item.id} className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
                    <span
                      className={cn(
                        "rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                        item.badgeTone === "warn"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-slate-200 text-slate-700"
                      )}
                    >
                      {item.badge}
                    </span>
                  </div>
                  <p className="mt-1.5 text-sm text-slate-600">{item.body}</p>
                  <p className="mt-1 font-mono text-[11px] text-slate-500">{item.meta}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Link
                      href={item.href}
                      className="inline-flex min-h-11 items-center rounded-lg bg-slate-900 px-3.5 text-sm font-medium text-white hover:bg-slate-800"
                      data-testid={`home-needs-you-${item.id}`}
                    >
                      Open in Review
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-900">
              Activity
              <span
                className={cn(
                  "inline-flex items-center gap-1 text-xs font-normal",
                  chainCopy.tone === "ok"
                    ? "text-emerald-700"
                    : chainCopy.tone === "danger"
                      ? "text-rose-700"
                      : "text-amber-800"
                )}
                data-testid="home-audit-chain-status"
              >
                <StatusDot tone={chainCopy.tone === "neutral" ? "ok" : chainCopy.tone} />
                {failed.includes("Activity") ? NOT_LOADED : chainCopy.label}
              </span>
            </h2>
            <Link
              href="/audit"
              className="inline-flex min-h-11 items-center text-xs font-medium text-sky-700 hover:underline"
            >
              Open audit log
            </Link>
          </div>
          {visibleActivity.length === 0 ? (
            <p
              className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-6 text-center text-sm text-slate-500"
              data-testid="home-empty-activity"
            >
              {failed.includes("Activity")
                ? NOT_LOADED
                : normalizedQuery
                  ? "No audit activity matches your search."
                  : "No audit activity yet for this org."}
            </p>
          ) : (
            <ol className="space-y-3 border-l border-slate-200 pl-3">
              {visibleActivity.map((item) => (
                <li key={item.id}>
                  <p className="font-mono text-[11px] text-slate-500">{item.kind}</p>
                  <p className="text-sm text-slate-700">{item.summary}</p>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      <section
        className="mt-6 rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5"
        data-testid="home-local-inference"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900">Local inference</h2>
            <p className="mt-1 text-sm text-slate-600">
              Register the organization HTTPS endpoint for on-machine models. A joined browser or
              phone verifies the computer; this hosted console does not poll the tailnet.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/local-inference"
              className="inline-flex min-h-11 items-center text-sm text-sky-700 hover:underline"
              data-testid="home-local-inference-link"
            >
              Open onboarding
            </Link>
            <Link
              href="/devices"
              className="inline-flex min-h-11 items-center text-sm text-sky-700 hover:underline"
              data-testid="home-devices-link"
            >
              Devices
            </Link>
          </div>
        </div>
      </section>

      <section className="mt-6 rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-900">Your gateway</h2>
          <div className="flex max-w-full flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1 font-mono text-xs text-slate-700">
            <span className="break-all">{gatewayBase ?? NOT_LOADED}</span>
            {gatewayBase ? (
              <button
                type="button"
                className="inline-flex min-h-11 items-center px-2 font-sans text-xs font-medium text-sky-700 hover:underline"
                onClick={() => handleCopy("gateway", gatewayBase)}
              >
                {copiedTarget === "gateway" ? "Copied" : "Copy"}
              </button>
            ) : null}
          </div>
        </div>
        <ul className="mt-4 divide-y divide-slate-100">
          {visibleEndpoints.map((ep) => (
            <li key={ep.path} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <p className="break-all font-mono text-sm font-medium text-slate-900">{ep.path}</p>
                <p className="text-xs text-slate-500">{ep.description}</p>
              </div>
              {gatewayBase ? (
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center px-2 text-xs font-medium text-sky-700 hover:underline"
                  onClick={() => handleCopy(ep.path, `${gatewayBase}${ep.path}`)}
                >
                  {copiedTarget === ep.path ? "Copied" : "Copy"}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </PageChrome>
  );
}
