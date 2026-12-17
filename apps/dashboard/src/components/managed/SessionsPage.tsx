"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import { StatusDot } from "@/components/managed/StatusDot";
import { TabBar } from "@/components/managed/TabBar";
import { fetchManagedSessions } from "@/lib/managed/client";
import type { ManagedSessionRow } from "@/lib/managed/live/sessions";
import { cn } from "@/lib/utils";

type Filter = "all" | "active" | "waiting" | "blocked";

export function SessionsPage() {
  const [filter, setFilter] = useState<Filter>("all");
  const [sessions, setSessions] = useState<ManagedSessionRow[]>([]);
  const [source, setSource] = useState<"live" | "fixture" | "loading">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedSessions()
      .then((res) => {
        if (cancelled) return;
        setSessions([...(res.sessions ?? [])]);
        setSource(res.source ?? "live");
        setSelectedId(res.sessions?.[0]?.id ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setSessions([]);
        setSource("live");
        setSelectedId(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = useMemo(() => {
    return sessions.filter((s) => {
      if (filter === "active") return s.active;
      if (filter === "waiting") return s.status === "Waiting on a person";
      if (filter === "blocked") return s.status === "Blocked call";
      return true;
    });
  }, [filter, sessions]);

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
        {source === "loading" ? "…" : source === "live" ? "Org session store" : "Demo fixture"}
      </p>
      <TabBar
        testIdPrefix="sessions-tab"
        value={filter}
        onChange={setFilter}
        tabs={[
          { id: "all", label: "All", count: counts.all },
          { id: "active", label: "Active", count: counts.active },
          { id: "waiting", label: "Waiting on a person", count: counts.waiting },
          { id: "blocked", label: "Blocked calls", count: counts.blocked },
        ]}
      />

      <div className="mb-4 flex flex-wrap gap-2">
        <input
          placeholder="Search agents, people, tools"
          className="h-9 min-w-[16rem] flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm"
        />
        <select className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm">
          <option>Last 24 hours</option>
        </select>
      </div>

      {sessions.length === 0 && source !== "loading" ? (
        <p
          className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
          data-testid="sessions-empty"
        >
          No sessions yet for this org. Sessions appear when someone starts Agent Chat.
        </p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(16rem,22rem)_1fr]">
          <ul className="space-y-2">
            {filtered.map((session) => (
              <li key={session.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(session.id)}
                  data-testid={`session-${session.id}`}
                  className={cn(
                    "w-full rounded-xl border px-3 py-3 text-left",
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
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-slate-900">{selected.name}</h2>
                  <p className="font-mono text-xs text-slate-500">{selected.id}</p>
                  <p className="mt-1 text-sm text-slate-600">{selected.meta}</p>
                </div>
                <div className="flex gap-2">
                  <DisabledAction
                    variant="outline"
                    size="sm"
                    reason="Coming soon"
                    data-testid="sessions-end"
                  >
                    End session
                  </DisabledAction>
                  <Link
                    href="/agent-chat"
                    className="inline-flex h-7 items-center rounded-lg bg-slate-900 px-2.5 text-[0.8rem] font-medium text-white hover:bg-slate-800"
                  >
                    Open in Agent Chat
                  </Link>
                  <Link
                    href="/review"
                    className="inline-flex h-7 items-center rounded-lg border border-slate-200 bg-white px-2.5 text-[0.8rem] font-medium text-slate-800 hover:bg-slate-50"
                  >
                    Open in Review
                  </Link>
                </div>
              </div>

              <p className="mt-4 text-sm text-slate-700">
                <span className="font-medium">Status:</span> {selected.status}
              </p>
              <p className="mt-2 text-sm text-slate-600">{selected.stats}</p>

              {source === "fixture" ? (
                <section className="mt-5">
                  <h3 className="text-sm font-semibold text-slate-900">Timeline</h3>
                  <p className="mt-2 text-sm text-slate-500">
                    Demo timeline for fixture sessions. Live orgs show tool steps from the audit
                    trail.
                  </p>
                </section>
              ) : (
                <section className="mt-5">
                  <h3 className="text-sm font-semibold text-slate-900">Timeline</h3>
                  <p className="mt-2 text-sm text-slate-500">
                    Open Agent Chat to read the stored messages for this session.
                  </p>
                </section>
              )}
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
