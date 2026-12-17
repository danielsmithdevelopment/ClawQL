'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'

import { notifyManagedReviewChanged } from '@/components/managed/ManagedSidebar'
import { PageChrome } from '@/components/managed/PageChrome'
import { Button } from '@/components/ui/button'
import {
  decideManagedAgentPermission,
  fetchManagedAgentChat,
  sendManagedAgentChat,
  type ManagedAgentChatProvider,
  type ManagedAgentChatSession,
} from '@/lib/managed/client'
import { cn } from '@/lib/utils'

export function AgentChatPage() {
  const [sessions, setSessions] = useState<ManagedAgentChatSession[]>([])
  const [providers, setProviders] = useState<ManagedAgentChatProvider[]>([])
  const [providerId, setProviderId] = useState('')
  const [modelId, setModelId] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [composingNew, setComposingNew] = useState(false)

  const selected = composingNew
    ? null
    : (sessions.find((session) => session.id === selectedId) ?? null)

  const reload = useCallback(async (sessionId?: string | null) => {
    const res = await fetchManagedAgentChat(sessionId ?? undefined)
    setProviders(res.providers ?? [])
    if (res.session) {
      setSessions((prev) => {
        const rest = prev.filter((session) => session.id !== res.session?.id)
        return res.session ? [res.session, ...rest] : rest
      })
      setSelectedId(res.session.id)
      return
    }
    const next = res.sessions ?? []
    setSessions(next)
    setSelectedId((current) => current ?? next[0]?.id ?? null)
  }, [])

  useEffect(() => {
    let cancelled = false
    void fetchManagedAgentChat()
      .then((res) => {
        if (cancelled) return
        setSessions(res.sessions ?? [])
        setProviders(res.providers ?? [])
        const ready = (res.providers ?? []).find((provider) => provider.available && provider.models[0])
        setProviderId(ready?.id ?? '')
        setModelId(ready?.models[0] ?? '')
        setSelectedId(res.sessions?.[0]?.id ?? null)
        setComposingNew((res.sessions?.length ?? 0) === 0)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setSessions([])
        setLoading(false)
        setError('Could not load Agent Chat.')
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!busy || !selectedId) return
    const timer = window.setInterval(() => {
      void reload(selectedId).catch(() => undefined)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [busy, reload, selectedId])

  const selectedProvider = providers.find((provider) => provider.id === providerId) ?? null
  const canSend = Boolean(providerId && modelId && selectedProvider?.available)

  async function onSend() {
    const prompt = draft.trim()
    if (!prompt || busy || !canSend) return
    setBusy(true)
    setError(null)
    try {
      const res = await sendManagedAgentChat({
        prompt,
        sessionId: composingNew ? undefined : selected?.id,
        providerId,
        modelId,
      })
      setDraft('')
      setComposingNew(false)
      setSessions((prev) => [res.session, ...prev.filter((session) => session.id !== res.session.id)])
      setSelectedId(res.session.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send message')
    } finally {
      setBusy(false)
    }
  }

  async function onDecide(decision: 'allow-once' | 'reject-once') {
    const permissionId = selected?.pendingPermission?.id
    if (!permissionId || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await decideManagedAgentPermission({ permissionId, decision })
      setSessions((prev) => [res.session, ...prev.filter((session) => session.id !== res.session.id)])
      setSelectedId(res.session.id)
      notifyManagedReviewChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the decision')
    } finally {
      setBusy(false)
    }
  }

  return (
    <PageChrome
      crumbs={['Agent Chat']}
      title="Agent Chat"
      description="Pick the provider and model before you send. Every coding-agent session asks before a tool runs. Cloud use does not require the desktop app."
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="agent-chat-source">
        Agent Chat source: Org session journal
      </p>
      <div className="mb-4 flex flex-wrap items-end gap-3" data-testid="agent-chat-target">
        <label className="text-sm text-slate-700">
          Talking to
          <select
            data-testid="agent-chat-provider"
            className="mt-1 block h-9 min-w-[12rem] rounded-lg border border-slate-200 bg-white px-2 text-sm"
            value={providerId}
            onChange={(event) => {
              const next = providers.find((provider) => provider.id === event.target.value)
              setProviderId(event.target.value)
              setModelId(next?.models[0] ?? '')
            }}
          >
            <option value="">Choose a provider</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id} disabled={!provider.available}>
                {provider.available ? provider.label : `${provider.label} — unavailable`}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm text-slate-700">
          Model
          <select
            data-testid="agent-chat-model"
            className="mt-1 block h-9 min-w-[12rem] rounded-lg border border-slate-200 bg-white px-2 text-sm"
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            disabled={!selectedProvider?.available}
          >
            <option value="">Choose a model</option>
            {(selectedProvider?.models ?? []).map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
        </label>
        <p className="pb-2 text-sm font-medium text-slate-900" data-testid="agent-chat-talking-to">
          {canSend
            ? `Talking to ${selectedProvider?.label} · ${modelId}`
            : 'Choose a provider and model before sending.'}
        </p>
      </div>
      {selectedProvider && !selectedProvider.available && selectedProvider.reason ? (
        <p className="mb-4 text-sm text-slate-600">{selectedProvider.reason}</p>
      ) : null}

      <div className="grid min-h-[28rem] gap-4 lg:grid-cols-[minmax(14rem,18rem)_1fr]">
        <aside className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Sessions</h2>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="agent-chat-new"
              onClick={() => {
                setComposingNew(true)
                setSelectedId(null)
                setDraft('')
              }}
            >
              New
            </Button>
          </div>
          {loading ? (
            <p className="px-1 py-6 text-sm text-slate-500">Loading…</p>
          ) : sessions.length === 0 ? (
            <p className="px-1 py-6 text-sm text-slate-600" data-testid="agent-chat-empty">
              No sessions yet for this org.
            </p>
          ) : (
            <ul className="space-y-2">
              {sessions.map((session) => (
                <li key={session.id}>
                  <button
                    type="button"
                    data-testid={`agent-chat-session-${session.id}`}
                    onClick={() => {
                      setComposingNew(false)
                      setSelectedId(session.id)
                    }}
                    className={cn(
                      'w-full rounded-lg border px-3 py-2 text-left',
                      selected?.id === session.id
                        ? 'border-amber-200 bg-amber-50/70'
                        : 'border-slate-200 hover:border-slate-300',
                    )}
                  >
                    <p className="text-sm font-medium text-slate-900">{session.title}</p>
                    <p className="mt-0.5 text-xs font-medium text-slate-800" data-testid={`agent-chat-session-label-${session.id}`}>
                      {sessionLabel(session)}
                    </p>
                    <p className="mt-0.5 text-xs font-medium text-slate-700">{statusLabel(session.status)}</p>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        <section className="flex min-h-[28rem] flex-col rounded-xl border border-slate-200 bg-white p-4">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto" data-testid="agent-chat-transcript">
            {!selected ? (
              <p className="text-sm text-slate-500">
                Choose a provider and model, then send a message. The thread stays labeled with that
                choice.
              </p>
            ) : (
              <>
              <p className="text-sm font-semibold text-slate-900" data-testid="agent-chat-thread-label">
                {sessionLabel(selected)}
              </p>
              {selected.messages.map((message) => (
                <article
                  key={message.id}
                  className={cn(
                    'rounded-lg px-3 py-2 text-sm',
                    message.role === 'operator' && 'bg-slate-900 text-white',
                    message.role === 'agent' && 'bg-slate-100 text-slate-900',
                    message.role === 'system' && 'border border-amber-200 bg-amber-50 text-slate-800',
                  )}
                >
                  <p className="text-[10px] font-semibold uppercase tracking-wide opacity-70">
                    {message.role === 'operator'
                      ? 'You'
                      : message.role === 'agent'
                        ? sessionLabel(selected)
                        : 'Status'}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap">{message.text}</p>
                </article>
              ))}
              </>
            )}
          </div>

          {selected?.pendingPermission ? (
            <div
              className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-3"
              data-testid="agent-chat-permission"
            >
              <p className="text-sm font-medium text-slate-900">Permission requested</p>
              <p className="mt-1 text-sm text-slate-700">{selected.pendingPermission.prompt}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button
                  type="button"
                  disabled={busy}
                  data-testid="agent-chat-allow-once"
                  onClick={() => void onDecide('allow-once')}
                >
                  Allow once
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  data-testid="agent-chat-reject"
                  onClick={() => void onDecide('reject-once')}
                >
                  Reject
                </Button>
                <Link href="/review" className="inline-flex items-center text-sm text-sky-700 hover:underline">
                  Open Review
                </Link>
              </div>
            </div>
          ) : null}

          {error ? (
            <p className="mt-3 text-sm text-rose-700" data-testid="agent-chat-error">
              {error}
            </p>
          ) : null}

          <form
            className="mt-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void onSend()
            }}
          >
            <label className="sr-only" htmlFor="agent-chat-composer">
              Message
            </label>
            <textarea
              id="agent-chat-composer"
              data-testid="agent-chat-composer"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={3}
              placeholder="Describe the change you want"
              className="min-h-[4.5rem] flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm"
            />
            <Button
              type="submit"
              disabled={busy || draft.trim().length === 0 || !canSend}
              data-testid="agent-chat-send"
            >
              {busy ? 'Sending…' : canSend ? `Send to ${selectedProvider?.label} · ${modelId}` : 'Choose a model'}
            </Button>
          </form>
        </section>
      </div>
    </PageChrome>
  )
}

function sessionLabel(session: ManagedAgentChatSession): string {
  const provider = session.providerLabel ?? session.codingAgent
  const model = session.modelId
  if (provider && model) return `${provider} · ${model}`
  if (provider) return provider
  return 'Provider not recorded'
}

function statusLabel(status: ManagedAgentChatSession['status']): string {
  if (status === 'waiting_approval') return 'Waiting on a person'
  if (status === 'blocked') return 'Blocked'
  if (status === 'running') return 'Running'
  if (status === 'ended') return 'Ended'
  return 'Idle'
}
