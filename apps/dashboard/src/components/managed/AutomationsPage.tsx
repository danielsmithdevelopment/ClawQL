"use client";

import { useEffect, useState } from "react";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import { StatusDot } from "@/components/managed/StatusDot";
import { TabBar } from "@/components/managed/TabBar";
import { fetchManagedAutomations } from "@/lib/managed/client";
import type { ManagedAutomationsBundle } from "@/lib/managed/live/automations";
import { cn } from "@/lib/utils";

type Tab = "subscriptions" | "watched" | "webhooks" | "schedules";

const CRUMB: Record<Tab, string | null> = {
  subscriptions: null,
  watched: "Watched sources",
  webhooks: "Inbound webhooks",
  schedules: "Schedules",
};

export function AutomationsPage() {
  const [tab, setTab] = useState<Tab>("subscriptions");
  const [bundle, setBundle] = useState<ManagedAutomationsBundle | null>(null);
  const [source, setSource] = useState<"live" | "fixture" | "loading">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedAutomations()
      .then((res) => {
        if (cancelled) return;
        const { source: src, ...data } = res;
        setBundle(data);
        setSource(src);
        setSelectedId(data.automations[0]?.id ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setBundle(null);
        setSource("live");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const automations = bundle?.automations ?? [];
  const watched = bundle?.watched ?? [];
  const webhooks = bundle?.webhooks ?? [];
  const schedules = bundle?.schedules ?? [];
  const selected = automations.find((a) => a.id === selectedId) ?? automations[0] ?? null;

  return (
    <PageChrome
      crumbs={CRUMB[tab] ? ["Automations", CRUMB[tab]!] : ["Automations"]}
      title="Automations"
      description="What runs on its own: events you send out, sources you watch, webhooks you receive, and schedules."
      actions={
        tab === "watched" ? (
          <DisabledAction
            reason="Watched-source setup UI is deferred — configure watches on the gateway"
            data-testid="automations-watch-source"
          >
            Watch a source
          </DisabledAction>
        ) : tab === "schedules" ? (
          <DisabledAction
            reason="Schedule authoring UI is deferred"
            data-testid="automations-new-schedule"
          >
            New schedule
          </DisabledAction>
        ) : tab === "webhooks" ? undefined : (
          <DisabledAction
            reason="Event subscription authoring UI is deferred"
            data-testid="automations-new-subscription"
          >
            New subscription
          </DisabledAction>
        )
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="automations-data-source">
        Automations source:{" "}
        {source === "loading" ? "…" : source === "live" ? "Org event store" : "Demo fixture"}
      </p>
      <TabBar
        testIdPrefix="automations-tab"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "subscriptions", label: "Subscriptions", count: automations.length },
          { id: "watched", label: "Watched sources", count: watched.length },
          { id: "webhooks", label: "Inbound webhooks", count: webhooks.length },
          { id: "schedules", label: "Schedules", count: schedules.length },
        ]}
      />

      {tab === "subscriptions" ? (
        automations.length === 0 ? (
          <Empty message="No event subscriptions yet." testId="automations-empty" />
        ) : (
          <div className="grid gap-4 lg:grid-cols-[minmax(14rem,22rem)_1fr]">
            <ul className="space-y-2">
              {automations.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(a.id)}
                    className={cn(
                      "w-full rounded-xl border px-3 py-3 text-left",
                      selected?.id === a.id
                        ? "border-amber-200 bg-amber-50/70"
                        : "border-slate-200 bg-white hover:border-slate-300"
                    )}
                  >
                    <p className="text-sm font-semibold text-slate-900">{a.name}</p>
                    <p className="text-xs text-slate-500">{a.target}</p>
                    <p className="mt-1.5 inline-flex items-center gap-1.5 text-[11px]">
                      <StatusDot tone={a.tone} />
                      {a.health}
                    </p>
                  </button>
                </li>
              ))}
            </ul>
            {selected ? (
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-lg font-semibold text-slate-900">{selected.name}</h2>
                <p className="mt-1 text-sm text-slate-600">
                  {selected.events} · via {selected.via} · last {selected.last}
                </p>
                <p className="mt-4 text-sm text-slate-500">Target: {selected.target}</p>
              </div>
            ) : null}
          </div>
        )
      ) : null}

      {tab === "watched" ? (
        watched.length === 0 ? (
          <Empty message="No watched sources yet." testId="automations-watched-empty" />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">Watch</th>
                  <th className="px-4 py-3 font-medium">Checks</th>
                  <th className="px-4 py-3 font-medium">Last change</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {watched.map((w) => (
                  <tr key={w.id}>
                    <td className="px-4 py-3">
                      <p className="font-medium text-slate-900">{w.watch}</p>
                      <p className="text-xs text-slate-500">{w.watchDetail}</p>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{w.checks}</td>
                    <td className="px-4 py-3 text-slate-600">{w.lastChange}</td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center gap-1.5 text-xs">
                        <StatusDot tone={w.tone} />
                        {w.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}

      {tab === "webhooks" ? (
        webhooks.length === 0 ? (
          <Empty message="No inbound webhooks configured." testId="automations-webhooks-empty" />
        ) : (
          <ul className="space-y-3">
            {webhooks.map((w) => (
              <li key={w.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold text-slate-900">{w.name}</p>
                    <p className="text-xs text-slate-500">{w.description}</p>
                  </div>
                  <span className="inline-flex items-center gap-1.5 text-xs">
                    <StatusDot tone={w.tone} />
                    {w.status}
                  </span>
                </div>
                <p className="mt-2 font-mono text-xs text-slate-600">{w.url}</p>
              </li>
            ))}
          </ul>
        )
      ) : null}

      {tab === "schedules" ? (
        schedules.length === 0 ? (
          <Empty message="No schedules yet." testId="automations-schedules-empty" />
        ) : (
          <ul className="space-y-3">
            {schedules.map((s) => (
              <li key={s.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <p className="font-semibold text-slate-900">{s.name}</p>
                <p className="text-sm text-slate-600">{s.runs}</p>
                <p className="mt-1 text-xs text-slate-500">
                  {s.lastRun} · next {s.nextRun}
                </p>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </PageChrome>
  );
}

function Empty({ message, testId }: { message: string; testId: string }) {
  return (
    <p
      className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
      data-testid={testId}
    >
      {message}
    </p>
  );
}
