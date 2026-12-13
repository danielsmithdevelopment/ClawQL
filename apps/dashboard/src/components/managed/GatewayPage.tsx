"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import { StatusDot } from "@/components/managed/StatusDot";
import { TabBar } from "@/components/managed/TabBar";
import { Button } from "@/components/ui/button";
import { fetchManagedGateway } from "@/lib/managed/client";
import type { ManagedGatewayBundle } from "@/lib/managed/live/gateway";
import { cn } from "@/lib/utils";

type Tab = "inference" | "mcp" | "sites";

function copyText(value: string) {
  void navigator.clipboard?.writeText(value);
}

export function GatewayPage() {
  const [tab, setTab] = useState<Tab>("inference");
  const [bundle, setBundle] = useState<ManagedGatewayBundle | null>(null);
  const [source, setSource] = useState<"live" | "fixture" | "loading">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedGateway()
      .then((res) => {
        if (cancelled) return;
        const { source: src, ...data } = res;
        setBundle(data);
        setSource(src);
        setSelectedId(data.sites[0]?.id ?? null);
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

  const base = bundle?.base ?? "https://cloud.clawql.com";
  const sites = bundle?.sites ?? [];
  const routes = bundle?.routes ?? [];
  const mcpClients = bundle?.mcpClients ?? [];
  const selected = sites.find((s) => s.id === selectedId) ?? sites[0] ?? null;

  return (
    <PageChrome
      crumbs={
        tab === "sites"
          ? ["Gateway", "Decision sites"]
          : tab === "mcp"
            ? ["Gateway", "MCP"]
            : ["Gateway"]
      }
      title="Gateway"
      description="One endpoint for your agents: models, tools and decisions, with the same identity, policy and audit everywhere."
      actions={
        tab === "sites" ? (
          <DisabledAction
            reason="Decision site authoring is deferred — configure sites on the gateway"
            data-testid="gateway-new-site"
          >
            New decision site
          </DisabledAction>
        ) : (
          <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-700">
            {base}
          </div>
        )
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="gateway-data-source">
        Gateway source:{" "}
        {source === "loading" ? "…" : source === "live" ? "Org gateway config" : "Demo fixture"}
      </p>
      <TabBar
        testIdPrefix="gateway-tab"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "inference", label: "Inference" },
          { id: "mcp", label: "MCP" },
          { id: "sites", label: "Decision sites", count: sites.length },
        ]}
      />

      {tab === "inference" ? (
        <div className="space-y-4">
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">OpenAI-compatible endpoint</h2>
                <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-900 p-3 font-mono text-[11px] text-slate-100">
                  {`OPENAI_BASE_URL=${base}/v1`}
                </pre>
              </div>
              <Button type="button" onClick={() => copyText(`${base}/v1`)}>
                Copy
              </Button>
            </div>
          </section>
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Routes</h2>
            {routes.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500" data-testid="gateway-routes-empty">
                No custom inference routes yet. The default gateway path is ready at {base}/v1.
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-slate-100">
                {routes.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-2 py-2 text-sm">
                    <div>
                      <p className="font-mono font-medium text-slate-900">{r.label}</p>
                      <p className="text-xs text-slate-500">{r.chain}</p>
                    </div>
                    <span className="inline-flex items-center gap-1.5 text-xs">
                      <StatusDot tone={r.tone} />
                      {r.status}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : null}

      {tab === "mcp" ? (
        <div className="space-y-4">
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">MCP endpoint</h2>
            <p className="mt-2 font-mono text-sm text-slate-700">{base}/mcp</p>
            <p className="mt-2 text-sm text-slate-500">
              One command writes the config. The client then sees every connection its key group
              allows.
            </p>
          </section>
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-semibold text-slate-900">Connected clients</h2>
            {mcpClients.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500" data-testid="gateway-mcp-empty">
                No MCP clients have connected with this org&apos;s keys yet.
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-slate-100">
                {mcpClients.map((c) => (
                  <li key={c.client} className="flex justify-between gap-2 py-2 text-sm">
                    <span className="font-medium text-slate-900">{c.client}</span>
                    <span className="text-slate-500">
                      {c.keys} · {c.sessions} sessions
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : null}

      {tab === "sites" ? (
        sites.length === 0 ? (
          <p
            className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
            data-testid="gateway-sites-empty"
          >
            No decision sites yet. Create one when you want calibrated tool routing or risk checks.
          </p>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[minmax(14rem,20rem)_1fr]">
            <ul className="space-y-2">
              {sites.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(s.id)}
                    className={cn(
                      "w-full rounded-xl border px-3 py-3 text-left",
                      selected?.id === s.id
                        ? "border-amber-200 bg-amber-50/70"
                        : "border-slate-200 bg-white hover:border-slate-300"
                    )}
                  >
                    <p className="font-mono text-sm font-semibold text-slate-900">{s.name}</p>
                    <p className="text-xs text-slate-500">{s.stageLabel}</p>
                  </button>
                </li>
              ))}
            </ul>
            {selected ? (
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="font-mono text-lg font-semibold text-slate-900">{selected.name}</h2>
                <p className="mt-1 text-sm text-slate-600">{selected.description}</p>
                <p className="mt-3 text-sm text-slate-500">
                  Model: {selected.model} · {selected.answers} · {selected.calls7d} calls / 7d
                </p>
                <p className="mt-4 text-xs text-slate-500">
                  Configure tool access in{" "}
                  <Link href="/connections" className="text-sky-700 hover:underline">
                    Connections & keys
                  </Link>
                  .
                </p>
              </div>
            ) : null}
          </div>
        )
      ) : null}
    </PageChrome>
  );
}
