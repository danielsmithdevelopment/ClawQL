'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { PRODUCT_CLOUD_ORIGIN } from 'clawql-core/product-identity'
import { FirstRunChecklist } from '@/components/managed/FirstRunChecklist'
import { PageChrome } from '@/components/managed/PageChrome'
import { StatusDot } from '@/components/managed/StatusDot'
import { useManagedSession } from '@/components/managed/ManagedSessionProvider'
import { type ManagedAuditApiChain } from '@/lib/managed/client'
import type { OnboardingChecklistState } from '@/lib/managed/live/onboarding-checklist'
import {
  loadManagedHome,
  peekManagedHomePrefetch,
  readResolvedManagedHome,
  type ManagedHomeBundle,
} from '@/lib/managed/home-prefetch'
import {
  auditChainStatusCopy,
  buildNeedsYouItems,
  NEEDS_YOU_EMPTY,
  spendVsForecastFromUsage,
  type NeedsYouItem,
  type SpendVsForecast,
} from '@/lib/managed/home-model'
import type { HomeActivityItem, HomeStatusCard } from '@/lib/managed/fixtures'
import { cn } from '@/lib/utils'

function copyText(value: string) {
  void navigator.clipboard?.writeText(value)
}

const UNVERIFIED_CHAIN: ManagedAuditApiChain = {
  status: 'unverified',
  verifiedAt: null,
  entries: 0,
  latestRoot: null,
  detail: 'Chain verification has not run yet.',
}

function homeViewFromBundle(bundle: ManagedHomeBundle, orgName: string) {
  const usage = bundle.usage?.usage
  const reviewItems = Array.isArray(bundle.review?.items) ? bundle.review.items : []
  const auditEntries = Array.isArray(bundle.audit?.entries) ? bundle.audit.entries : []
  const nextNeedsYou = [...buildNeedsYouItems(reviewItems)]
  const nextSpend = usage ? spendVsForecastFromUsage(usage) : null
  const nextChain = bundle.audit?.chain ?? UNVERIFIED_CHAIN
  const chainCopy = auditChainStatusCopy(nextChain)
  const cards: HomeStatusCard[] = [
    { id: 'inference', label: 'Inference', value: 'Healthy', tone: 'ok' },
    {
      id: 'review',
      label: 'Needs you',
      value: nextNeedsYou.length === 0 ? 'Nothing waiting' : `${nextNeedsYou.length} pending`,
      tone: nextNeedsYou.length === 0 ? 'ok' : 'warn',
      href: '/review',
      linkLabel: nextNeedsYou.length > 0 ? 'Open Review' : undefined,
    },
    {
      id: 'budget',
      label: 'Spend vs forecast',
      value: nextSpend?.summaryLabel ?? 'No spend yet',
      tone:
        nextSpend && nextSpend.monthBudget > 0 && nextSpend.monthSpent / nextSpend.monthBudget > 0.8
          ? 'warn'
          : 'ok',
      progress:
        nextSpend && nextSpend.monthBudget > 0
          ? { value: nextSpend.monthSpent, max: nextSpend.monthBudget }
          : undefined,
      href: '/usage',
      linkLabel: 'Usage & billing',
    },
    {
      id: 'audit',
      label: 'Audit chain',
      value: chainCopy.showVerified
        ? 'Verified'
        : nextChain.status === 'failed'
          ? 'Verification failed'
          : 'Not verified',
      tone: chainCopy.tone === 'neutral' ? 'ok' : chainCopy.tone,
      href: '/audit',
      linkLabel: 'Open audit log',
    },
    {
      id: 'connections',
      label: 'Org',
      value: orgName || 'Your organization',
      tone: 'ok',
      href: '/connections',
      linkLabel: 'Connections & keys',
    },
  ]
  return {
    status: cards,
    needsYou: nextNeedsYou,
    spend: nextSpend,
    chain: nextChain,
    activity: auditEntries.slice(0, 8).map((e) => ({
      id: e.id,
      kind: e.action,
      summary: `${e.actor} · ${e.outcome}`,
    })),
    gatewayBase: bundle.gateway?.base?.trim() || PRODUCT_CLOUD_ORIGIN,
    endpoints: Array.isArray(bundle.gateway?.endpoints) ? bundle.gateway.endpoints : [],
  }
}

export function HomePage() {
  const session = useManagedSession()
  const prefetched = readResolvedManagedHome()
  const initial = prefetched ? homeViewFromBundle(prefetched, session.orgName) : null
  const [status, setStatus] = useState<HomeStatusCard[]>(initial?.status ?? [])
  const [needsYou, setNeedsYou] = useState<NeedsYouItem[]>(initial?.needsYou ?? [])
  const [spend, setSpend] = useState<SpendVsForecast | null>(initial?.spend ?? null)
  const [activity, setActivity] = useState<HomeActivityItem[]>(initial?.activity ?? [])
  const [chain, setChain] = useState<ManagedAuditApiChain>(initial?.chain ?? UNVERIFIED_CHAIN)
  const [gatewayBase, setGatewayBase] = useState(initial?.gatewayBase ?? PRODUCT_CLOUD_ORIGIN)
  const [endpoints, setEndpoints] = useState<readonly { path: string; description: string }[]>(
    initial?.endpoints ?? [],
  )
  const [checklist, setChecklist] = useState<OnboardingChecklistState | null>(
    prefetched?.onboarding ?? null,
  )
  const [loading, setLoading] = useState(!initial)

  useEffect(() => {
    if (readResolvedManagedHome()) return
    let cancelled = false
    void (peekManagedHomePrefetch() ?? loadManagedHome()).then((bundle) => {
      if (cancelled) return
      const view = homeViewFromBundle(bundle, session.orgName)
      setStatus(view.status)
      setNeedsYou(view.needsYou)
      setSpend(view.spend)
      setChain(view.chain)
      setActivity(view.activity)
      if (bundle.onboarding !== undefined) {
        setChecklist(bundle.onboarding ?? null)
      }
      if (bundle.gateway) {
        setGatewayBase(view.gatewayBase)
        // Live empty + anti-demo mocks must not leave endpoints undefined (`.map` crash).
        setEndpoints(view.endpoints)
      }
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [session.orgName])

  const chainCopy = auditChainStatusCopy(chain)

  return (
    <PageChrome
      crumbs={['Home']}
      title={`Welcome back, ${session.displayName.split(' ')[0]}`}
      description={
        needsYou.length > 0
          ? `${needsYou.length} thing${needsYou.length === 1 ? '' : 's'} need you, and everything else is running.`
          : 'Nothing waiting on you — everything else is ready when you are.'
      }
      actions={
        <Link
          href="/connections"
          className="inline-flex h-8 items-center rounded-lg bg-slate-900 px-3 text-sm font-medium text-white transition-colors hover:bg-slate-800"
        >
          Add connection
        </Link>
      }
    >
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
          placeholder="Search review, audit, keys…"
          className="h-9 w-full max-w-sm rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none ring-slate-300 placeholder:text-slate-400 focus:ring-2"
        />
      </div>

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="Status">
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
              <Link href={card.href} className="mt-2 inline-block text-xs text-sky-700 hover:underline">
                {card.linkLabel}
              </Link>
            ) : null}
          </div>
        ))}
        {loading ? (
          <p className="col-span-full text-sm text-slate-500" data-testid="home-loading">
            Loading org status…
          </p>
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
            <p className="mt-1.5 text-lg font-semibold text-slate-900" data-testid="home-month-spent">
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
          {needsYou.length === 0 ? (
            <p
              className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-6 text-center text-sm text-slate-500"
              data-testid="home-empty-needs-you"
            >
              {NEEDS_YOU_EMPTY}
            </p>
          ) : (
            <ul className="space-y-3">
              {needsYou.map((item) => (
                <li key={item.id} className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
                    <span
                      className={cn(
                        'rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
                        item.badgeTone === 'warn'
                          ? 'bg-amber-100 text-amber-800'
                          : 'bg-slate-200 text-slate-700',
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
                      className="inline-flex h-7 items-center rounded-lg bg-slate-900 px-2.5 text-[0.8rem] font-medium text-white hover:bg-slate-800"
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
                  'inline-flex items-center gap-1 text-xs font-normal',
                  chainCopy.tone === 'ok'
                    ? 'text-emerald-700'
                    : chainCopy.tone === 'danger'
                      ? 'text-rose-700'
                      : 'text-amber-800',
                )}
                data-testid="home-audit-chain-status"
              >
                <StatusDot tone={chainCopy.tone === 'neutral' ? 'ok' : chainCopy.tone} />
                {chainCopy.label}
              </span>
            </h2>
            <Link href="/audit" className="text-xs font-medium text-sky-700 hover:underline">
              Open audit log
            </Link>
          </div>
          {activity.length === 0 ? (
            <p
              className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-6 text-center text-sm text-slate-500"
              data-testid="home-empty-activity"
            >
              No audit activity yet for this org.
            </p>
          ) : (
            <ol className="space-y-3 border-l border-slate-200 pl-3">
              {activity.map((item) => (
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
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Local inference</h2>
            <p className="mt-1 text-sm text-slate-600">
              Register the organization HTTPS endpoint for on-machine models. A joined
              browser or phone verifies the node; this hosted console does not poll the
              tailnet.
            </p>
          </div>
          <Link
            href="/local-inference"
            className="text-sm text-sky-700 hover:underline"
            data-testid="home-local-inference-link"
          >
            Open onboarding
          </Link>
          <Link
            href="/devices"
            className="text-sm text-sky-700 hover:underline"
            data-testid="home-devices-link"
          >
            Devices
          </Link>
        </div>
      </section>

      <section className="mt-6 rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-900">Your gateway</h2>
          <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-700">
            {gatewayBase}
            <button
              type="button"
              className="text-sky-700 hover:underline"
              onClick={() => copyText(gatewayBase)}
            >
              Copy
            </button>
          </div>
        </div>
        <ul className="mt-4 divide-y divide-slate-100">
          {endpoints.map((ep) => (
            <li key={ep.path} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div>
                <p className="font-mono text-sm font-medium text-slate-900">{ep.path}</p>
                <p className="text-xs text-slate-500">{ep.description}</p>
              </div>
              <button
                type="button"
                className="text-xs text-sky-700 hover:underline"
                onClick={() => copyText(`${gatewayBase}${ep.path}`)}
              >
                Copy
              </button>
            </li>
          ))}
        </ul>
      </section>
    </PageChrome>
  )
}
