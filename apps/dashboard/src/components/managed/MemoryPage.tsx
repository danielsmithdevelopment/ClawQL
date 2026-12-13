"use client";

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import { TabBar } from "@/components/managed/TabBar";
import { Button } from "@/components/ui/button";
import { fetchManagedMemory } from "@/lib/managed/client";
import type { ManagedMemoryResult, ManagedMemoryUpload } from "@/lib/managed/live/memory";
import { cn } from "@/lib/utils";

type Tab = "explorer" | "uploads";

export function MemoryPage() {
  const searchParams = useSearchParams();
  const initialQ = searchParams.get("q")?.trim() ?? "";
  const [tab, setTab] = useState<Tab>("explorer");
  const [query, setQuery] = useState(initialQ);
  const [results, setResults] = useState<ManagedMemoryResult[]>([]);
  const [uploads, setUploads] = useState<ManagedMemoryUpload[]>([]);
  const [source, setSource] = useState<"live" | "fixture" | "loading">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [capMessage, setCapMessage] = useState<string | null>(null);

  const loadExplorer = (q?: string) => {
    setBusy(true);
    void fetchManagedMemory({ query: q ?? query })
      .then((res) => {
        setResults([...(res.results ?? [])]);
        setSource(res.source);
        setSelectedId(res.results?.[0]?.id ?? null);
        setCapMessage(res.capMessage ?? (res.capped ? "Showing first 500 notes" : null));
      })
      .catch(() => {
        setResults([]);
        setSource("live");
        setSelectedId(null);
        setCapMessage(null);
      })
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    loadExplorer(initialQ);
    void fetchManagedMemory({ view: "uploads" })
      .then((res) => {
        setUploads([...(res.uploads ?? [])]);
        if (res.source) setSource(res.source);
      })
      .catch(() => {
        setUploads([]);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial load only
  }, []);

  const selected = useMemo(
    () => results.find((r) => r.id === selectedId) ?? results[0] ?? null,
    [results, selectedId]
  );

  return (
    <PageChrome
      crumbs={["Memory & documents"]}
      title="Memory & documents"
      description="What your agents can recall: notes, extracted fields, and uploaded documents — scoped to this org."
      actions={
        <DisabledAction
          reason="Console document upload BFF is deferred — ingest via gateway /memory"
          data-testid="memory-upload"
        >
          Upload
        </DisabledAction>
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="memory-data-source">
        Memory source:{" "}
        {source === "loading" ? "…" : source === "live" ? "Org vault notes" : "Demo fixture"}
      </p>
      <TabBar
        testIdPrefix="memory-tab"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "explorer", label: "Explorer", count: results.length },
          { id: "uploads", label: "Uploads", count: uploads.length },
        ]}
      />

      {tab === "explorer" ? (
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search memory"
              className="h-10 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm"
              aria-label="Search memory"
            />
            <Button type="button" disabled={busy} onClick={() => loadExplorer()}>
              {busy ? "Searching…" : "Search"}
            </Button>
          </div>

          {capMessage ? (
            <p
              className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
              data-testid="memory-cap-message"
            >
              {capMessage}
            </p>
          ) : null}

          {results.length === 0 ? (
            <p
              className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
              data-testid="memory-empty"
            >
              No vault notes for this org yet. Ingest via MCP memory_ingest (or gateway); console
              upload stays deferred.
            </p>
          ) : (
            <div className="grid gap-4 lg:grid-cols-[minmax(14rem,22rem)_1fr]">
              <ul className="space-y-2">
                {results.map((r) => (
                  <li key={r.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(r.id)}
                      className={cn(
                        "w-full rounded-xl border px-3 py-3 text-left",
                        selected?.id === r.id
                          ? "border-amber-200 bg-amber-50/70"
                          : "border-slate-200 bg-white hover:border-slate-300"
                      )}
                      data-testid={`memory-result-${r.id}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                          {r.kind}
                        </p>
                        <span
                          className={cn(
                            "text-[10px] font-semibold uppercase tracking-wide",
                            r.badgeTone === "warn" ? "text-amber-800" : "text-slate-500"
                          )}
                          data-testid={`memory-badge-${r.id}`}
                        >
                          {r.badge}
                        </span>
                      </div>
                      <p className="text-sm font-semibold text-slate-900">{r.title}</p>
                      {(r.labels ?? []).length > 0 ? (
                        <ul
                          className="mt-1.5 flex flex-wrap gap-1"
                          data-testid={`memory-labels-${r.id}`}
                        >
                          {(r.labels ?? []).map((label) => (
                            <li
                              key={label}
                              className="border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-900"
                            >
                              {label}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <p className="mt-1 text-xs text-slate-500 line-clamp-2">{r.summary}</p>
                    </button>
                  </li>
                ))}
              </ul>
              {selected ? (
                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold text-slate-900">{selected.title}</h2>
                    <span
                      className={cn(
                        "text-xs font-semibold uppercase tracking-wide",
                        selected.badgeTone === "warn" ? "text-amber-800" : "text-slate-500"
                      )}
                      data-testid="memory-detail-badge"
                    >
                      {selected.badge}
                    </span>
                  </div>
                  <p className="mt-1 font-mono text-xs text-slate-500">{selected.id}</p>
                  {(selected.labels ?? []).length > 0 ? (
                    <ul
                      className="mt-3 flex flex-wrap gap-1.5"
                      data-testid="memory-detail-labels"
                    >
                      {(selected.labels ?? []).map((label) => (
                        <li
                          key={label}
                          className="border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900"
                        >
                          {label}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <p className="mt-3 text-sm text-slate-700">{selected.summary}</p>
                </div>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {tab === "uploads" ? (
        uploads.length === 0 ? (
          <p
            className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
            data-testid="memory-uploads-empty"
          >
            No uploads yet for this org.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">File</th>
                  <th className="px-4 py-3 font-medium">By</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {uploads.map((u) => (
                  <tr key={u.id}>
                    <td className="px-4 py-3 font-medium text-slate-900">{u.file}</td>
                    <td className="px-4 py-3 text-slate-600">{u.addedBy}</td>
                    <td className="px-4 py-3 text-slate-600">{u.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}
    </PageChrome>
  );
}
