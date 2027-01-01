"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageEmptyState,
  PageErrorState,
  PageLoadingState,
  formatActionableError,
  type PageSource,
} from "@/components/managed/PageState";
import { StatusDot } from "@/components/managed/StatusDot";
import { TabBar } from "@/components/managed/TabBar";
import { buttonVariants } from "@/components/ui/button";
import { fetchManagedSessions } from "@/lib/managed/client";
import type { ManagedSessionRow } from "@/lib/managed/live/sessions";
import { cn } from "@/lib/utils";

type Filter = "all" | "active" | "waiting" | "blocked";

export function SessionsPage() {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [sessions, setSessions] = useState<ManagedSessionRow[]>([]);
  const [source, setSource] = useState<PageSource>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const load = useCallback(() => {
    setSource("loading");
    setLoadError(null);
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedSessions()
      .then((res) => {
        if (cancelled) return;
        setSessions([...(res.sessions ?? [])]);
        setSource(res.source ?? "live");
        setSelectedId(res.sessions?.[0]?.id ?? null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSessions([]);
        setSource("failed");
        setSelectedId(null);
        setLoadError(formatActionableError("Could not load sessions.", err));
      });
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (filter === "active" && !s.active) return false;
      if (filter === "waiting" && s.status !== "Waiting on a person") return false;
      if (filter === "blocked" && s.status !== "Blocked call") return false;
      if (q) {
        return `${s.name} ${s.id} ${s.meta} ${s.stats} ${s.status}`.toLowerCase().includes(q);
      }
      return true;
    });
  }, [filter, query, sessions]);

  const selected = filtered.find((s) => s.id === selectedId) ?? filtered[0] ?? null;

  const counts = {
    all: sessions.length,
    active: sessions.filter((s) => s.active).length,
    waiting: sessions.filter((s) => s.status === "Waiting on a person").length,
    blocked: sessions.filter((s) => s.status === "Blocked call").length,
  };

  return (
    <PageChrome
      crumbs={["Sessions"]}
      title="Sessions"
      description="Agent Chat sessions for this organization: status, approval waits, and the messages stored in the session journal."
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="sessions-data-source">
        Sessions source:{" "}
        {source === "loading"
          ? "…"
          : source === "failed"
            ? "not loaded"
            : source === "live"
              ? "Org session store"
              : "Sample data"}
      </p>
      {loadError ? (
        <PageErrorState
          title="Could not load sessions"
          detail={loadError}
          nextStep="Check your connection and try again, or sign in again if your session expired."
          onRetry={load}
          testId="sessions-load-error"
        />
      ) : null}
      <TabBar
        testIdPrefix="sessions-tab"
        ariaLabel="Filter sessions"
        value={filter}
        onChange={setFilter}
        tabs={[
          { id: "all", label: "All", count: source === "failed" ? undefined : counts.all },
          { id: "active", label: "Active", count: source === "failed" ? undefined : counts.active },
          {
            id: "waiting",
            label: "Waiting on a person",
            count: source === "failed" ? undefined : counts.waiting,
          },
          {
            id: "blocked",
            label: "Blocked calls",
            count: source === "failed" ? undefined : counts.blocked,
          },
        ]}
      />

      <div className="mb-4 flex flex-wrap gap-2">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Search sessions"
          placeholder="Search agents, people, tools"
          className="min-h-11 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm sm:min-w-[16rem]"
        />
        <select
          aria-label="Filter sessions by time range"
          className="min-h-11 rounded-lg border border-slate-200 bg-white px-3 text-sm"
        >
          <option>Last 24 hours</option>
        </select>
      </div>

      {source === "loading" ? (
        <PageLoadingState label="Loading sessions…" testId="sessions-loading" />
      ) : source === "failed" ? null : filtered.length === 0 ? (
        <PageEmptyState
          testId="sessions-empty"
          title={sessions.length > 0 ? "No sessions match this filter." : "No sessions yet"}
          description={
            sessions.length > 0
              ? undefined
              : "A session appears here when someone in your organization starts a chat."
          }
          action={
            sessions.length > 0 ? undefined : (
              <Link
                href="/agent-chat"
                className={cn(buttonVariants({ variant: "outline" }), "min-h-11")}
              >
                Start a chat
              </Link>
            )
          }
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(16rem,22rem)_1fr]">
          <ul className="space-y-2">
            {filtered.map((session) => (
              <li key={session.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(session.id)}
                  data-testid={`session-${session.id}`}
                  aria-current={selected?.id === session.id ? "true" : undefined}
                  className={cn(
                    "min-h-11 w-full rounded-xl border px-3 py-3 text-left transition-colors",
                    selected?.id === session.id
                      ? "border-amber-200 bg-amber-50/70"
                      : "border-slate-200 bg-white hover:border-slate-300"
                  )}
                >
                  <p className="text-sm font-semibold text-slate-900">{session.name}</p>
                  <p className="mt-0.5 text-xs text-slate-500">{session.meta}</p>
                  <p className="mt-1 text-xs text-slate-600">{session.stats}</p>
                  <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-slate-700">
                    <StatusDot tone={session.tone} />
                    {session.status}
                  </p>
                </button>
              </li>
            ))}
          </ul>

          {selected ? (
            <div className="min-w-0 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-lg font-semibold text-slate-900">{selected.name}</h2>
                  <p className="break-all font-mono text-xs text-slate-500">{selected.id}</p>
                  <p className="mt-1 text-sm text-slate-600">{selected.meta}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Link
                    href="/agent-chat"
                    className="inline-flex min-h-11 items-center rounded-lg bg-slate-900 px-3.5 text-sm font-medium text-white hover:bg-slate-800"
                  >
                    Open in Agent Chat
                  </Link>
                  <Link
                    href="/review"
                    className="inline-flex min-h-11 items-center rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-800 hover:bg-slate-50"
                  >
                    Open in Review
                  </Link>
                </div>
              </div>

              <p className="mt-4 text-sm text-slate-700">
                <span className="font-medium">Status:</span> {selected.status}
              </p>
              <p className="mt-2 text-sm text-slate-600">{selected.stats}</p>

              <section className="mt-5">
                <h3 className="text-sm font-semibold text-slate-900">Timeline</h3>
                <p className="mt-2 text-sm text-slate-500">
                  {source === "fixture"
                    ? "Sample timeline for preview sessions. Live orgs show tool steps from the audit trail."
                    : "Open Agent Chat to read the stored messages for this session."}
                </p>
              </section>
              <p className="mt-4 text-xs text-slate-500">
                Every step is in the audit log, and the chain verifies.{" "}
                <Link href="/audit" className="text-sky-700 hover:underline">
                  Open in Audit
                </Link>
              </p>
            </div>
          ) : null}
        </div>
      )}
    </PageChrome>
  );
}
