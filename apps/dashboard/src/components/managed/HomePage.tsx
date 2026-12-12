'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { PageChrome } from '@/components/managed/PageChrome'
import { StatusDot } from '@/components/managed/StatusDot'
import { useManagedSession } from '@/components/managed/ManagedSessionProvider'
import {
  fetchManagedAudit,
  fetchManagedGateway,
  fetchManagedReview,
  fetchManagedUsage,
} from '@/lib/managed/client'
import type { HomeActionItem, HomeActivityItem, HomeStatusCard } from '@/lib/managed/fixtures'
import { cn } from '@/lib/utils'

function copyText(value: string) {
  void navigator.clipboard?.writeText(value)
}

export function HomePage() {
  const session = useManagedSession()
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<HomeStatusCard[]>([])
  const [actions, setActions] = useState<HomeActionItem[]>([])
  const [activity, setActivity] = useState<HomeActivityItem[]>([])
  const [gatewayBase, setGatewayBase] = useState('https://cloud.clawql.com')
  const [endpoints, setEndpoints] = useState<readonly { path: string; description: string }[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      fetchManagedReview().catch(() => ({ items: [], policies: [], source: 'live' as const })),
      fetchManagedUsage().catch(() => null),
      fetchManagedAudit().catch(() => ({ entries: [], incident: null, source: 'live' as const })),
      fetchManagedGateway().catch(() => null),
    ]).then(([review, usageRes, audit, gateway]) => {
      if (cancelled) return
      const usage = usageRes?.usage
      const reviewItems = Array.isArray(review?.items) ? review.items : []
      const auditEntries = Array.isArray(audit?.entries) ? audit.entries : []
      const cards: HomeStatusCard[] = [
        { id: 'inference', label: 'Inference', value: 'Healthy', tone: 'ok' },
        {
          id: 'review',
          label: 'Needs review',
          value:
            reviewItems.length === 0
              ? 'Nothing waiting'
              : `${reviewItems.length} pending`,
          tone: reviewItems.length === 0 ? 'ok' : 'warn',
          href: '/review',
          linkLabel: reviewItems.length > 0 ? 'Open Review' : undefined,
        },
        {
          id: 'budget',
          label: 'Budget',
          value:
            usage && usage.monthBudget > 0
              ? `$${Math.round(usage.monthSpent).toLocaleString()} of $${Math.round(usage.monthBudget).toLocaleString()}`
              : 'No spend yet',
          tone: usage && usage.monthBudget > 0 && usage.monthSpent / usage.monthBudget > 0.8 ? 'warn' : 'ok',
          progress:
            usage && usage.monthBudget > 0
              ? { value: usage.monthSpent, max: usage.monthBudget }
              : undefined,
          href: '/usage',
          linkLabel: 'Usage & billing',
        },
        {
          id: 'audit',
          label: 'Audit chain',
          value: audit?.incident ? 'Needs attention' : auditEntries.length > 0 ? 'Recording' : 'Ready',
          tone: audit?.incident ? 'danger' : 'ok',
          href: '/audit',
          linkLabel: 'Open audit log',
        },
        {
          id: 'connections',
          label: 'Org',
          value: session.orgName || 'Your organization',
          tone: 'ok',
          href: '/connections',
          linkLabel: 'Connections & keys',
        },
      ]
      setStatus(cards)
      setActions(
        reviewItems.slice(0, 5).map((item) => ({
          id: item.id,
          title: item.title,
          badge: item.badge,
          badgeTone: item.badgeTone === 'warn' ? ('warn' as const) : ('neutral' as const),
          body: item.listMeta,
          meta: item.statusLine,
          evidenceHref: '/review',
        })),
      )
      setActivity(
        auditEntries.slice(0, 8).map((e) => ({
          id: e.id,
          kind: e.action,
          summary: `${e.actor} · ${e.outcome}`,
        })),
      )
      if (gateway) {
        setGatewayBase(gateway.base?.trim() || 'https://cloud.clawql.com')
        // Live empty + anti-demo mocks must not leave endpoints undefined (`.map` crash).
        setEndpoints(Array.isArray(gateway.endpoints) ? gateway.endpoints : [])
      }
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [session.orgName])

  return (
    <PageChrome
      crumbs={['Home']}
      title={`Welcome back, ${session.displayName.split(' ')[0]}`}
      description={
        actions.length > 0
          ? `${actions.length} thing${actions.length === 1 ? '' : 's'} need you, and everything else is running.`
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
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="sr-only" htmlFor="cloud-search">
          Search
        </label>
        <input
          id="cloud-search"
          type="search"
          placeholder="Search sessions, events, memory"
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
                  style={{ width: `${Math.min(100, (card.progress.value / card.progress.max) * 100)}%` }}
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

      <section className="mt-6 rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5">
        <h2 className="text-sm font-semibold text-slate-900">Ask your memory, or add a document</h2>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Ask a question about your org memory"
            className="h-10 min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm outline-none ring-slate-300 focus:bg-white focus:ring-2"
            aria-label="Ask memory"
          />
          <div className="flex gap-2">
            <Link
              href={query.trim() ? `/memory?q=${encodeURIComponent(query.trim())}` : '/memory'}
              className="inline-flex h-8 items-center rounded-lg bg-slate-900 px-3 text-sm font-medium text-white hover:bg-slate-800"
            >
              Ask
            </Link>
            <Link
              href="/memory"
              className="inline-flex h-8 items-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-800 hover:bg-slate-50"
            >
              Upload
            </Link>
          </div>
        </div>
        <p className="mt-2 text-xs text-slate-500">
          PDFs, Office files, and email. Personal data is redacted before anything is stored.
        </p>
      </section>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Needs action</h2>
            <Link href="/review" className="text-xs font-medium text-sky-700 hover:underline">
              Open Review
            </Link>
          </div>
          {actions.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-6 text-center text-sm text-slate-500" data-testid="home-empty-actions">
              Nothing waiting on a person.
            </p>
          ) : (
            <ul className="space-y-3">
              {actions.map((item) => (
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
                      href="/review"
                      className="inline-flex h-7 items-center rounded-lg bg-slate-900 px-2.5 text-[0.8rem] font-medium text-white hover:bg-slate-800"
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
            <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              Activity
              <span className="inline-flex items-center gap-1 text-xs font-normal text-emerald-700">
                <StatusDot tone="ok" /> Live
              </span>
            </h2>
            <Link href="/audit" className="text-xs font-medium text-sky-700 hover:underline">
              Open audit log
            </Link>
          </div>
          {activity.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3 py-6 text-center text-sm text-slate-500" data-testid="home-empty-activity">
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
