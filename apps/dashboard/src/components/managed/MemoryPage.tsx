"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";

import { DocumentDataPolicySection } from "@/components/managed/DocumentDataPolicySection";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { PageChrome } from "@/components/managed/PageChrome";
import { TabBar } from "@/components/managed/TabBar";
import { Button } from "@/components/ui/button";
import {
  eraseManagedMemoryNote,
  fetchManagedDocumentDataPolicy,
  fetchManagedMemory,
  setManagedMemoryUploadLocalOnly,
  uploadManagedMemoryFile,
} from "@/lib/managed/client";
import type { ManagedMemoryResult, ManagedMemoryUpload } from "@/lib/managed/live/memory";
import type { ManagedMemoryUploadRecord } from "@/lib/managed/live/memory-upload";
import { cn } from "@/lib/utils";

type Tab = "explorer" | "uploads";

function isLiveMemoryUploadRecord(
  upload: ManagedMemoryUpload
): upload is ManagedMemoryUploadRecord {
  return "notePath" in upload && typeof upload.notePath === "string";
}

export function MemoryPage() {
  const session = useManagedSession();
  const isAdmin = /admin|owner/i.test(session.role);
  const searchParams = useSearchParams();
  const initialQ = searchParams.get("q")?.trim() ?? "";
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<Tab>("explorer");
  const [query, setQuery] = useState(initialQ);
  const [results, setResults] = useState<ManagedMemoryResult[]>([]);
  const [uploads, setUploads] = useState<ManagedMemoryUpload[]>([]);
  const [source, setSource] = useState<"live" | "fixture" | "loading">("loading");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [eraseBusy, setEraseBusy] = useState(false);
  const [capMessage, setCapMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [certificate, setCertificate] = useState<{
    pathId: string;
    contentHash: string;
    jobId: string;
    issuedAt: string;
  } | null>(null);
  const [acceptIrreversible, setAcceptIrreversible] = useState(false);
  const [acceptAuditKept, setAcceptAuditKept] = useState(false);
  const [needsAdminChoice, setNeedsAdminChoice] = useState(false);
  const [showFirstUploadPolicy, setShowFirstUploadPolicy] = useState(false);
  const [localOnlyBusyId, setLocalOnlyBusyId] = useState<string | null>(null);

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

  const loadUploads = () => {
    void fetchManagedMemory({ view: "uploads" })
      .then((res) => {
        setUploads([...(res.uploads ?? [])]);
        if (res.source) setSource(res.source);
      })
      .catch(() => {
        setUploads([]);
      });
  };

  useEffect(() => {
    loadExplorer(initialQ);
    loadUploads();
    void fetchManagedDocumentDataPolicy()
      .then((bundle) => setNeedsAdminChoice(bundle.needsAdminChoice))
      .catch(() => setNeedsAdminChoice(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial load only
  }, []);

  const selected = useMemo(
    () => results.find((r) => r.id === selectedId) ?? results[0] ?? null,
    [results, selectedId]
  );

  const onUploadPicked = (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;
    setActionError(null);
    setCertificate(null);
    setUploadBusy(true);
    void uploadManagedMemoryFile(file)
      .then((res) => {
        setUploads((prev) => [res.upload, ...prev]);
        setTab("explorer");
        loadExplorer(query || res.upload.file.replace(/\.[^.]+$/, ""));
        loadUploads();
        if (isAdmin && needsAdminChoice) {
          setShowFirstUploadPolicy(true);
        }
      })
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        setUploadBusy(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      });
  };

  const onErase = () => {
    if (!selected) return;
    setActionError(null);
    setCertificate(null);
    setEraseBusy(true);
    void eraseManagedMemoryNote({
      subject: selected.id,
      acceptIrreversible,
      acceptAuditKept,
    })
      .then((res) => {
        setCertificate({
          pathId: res.certificate.pathId,
          contentHash: res.certificate.contentHash,
          jobId: res.certificate.jobId,
          issuedAt: res.certificate.issuedAt,
        });
        setAcceptIrreversible(false);
        setAcceptAuditKept(false);
        loadExplorer(query);
        loadUploads();
      })
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setEraseBusy(false));
  };

  return (
    <PageChrome
      crumbs={["Memory & documents"]}
      title="Memory & documents"
      description="What your agents can recall: notes, extracted fields, and uploaded documents — scoped to this org."
      actions={
        <>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.md,.markdown,.txt,application/pdf,text/plain,text/markdown"
            className="sr-only"
            data-testid="memory-upload-input"
            aria-label="Upload a memory document"
            onChange={(e) => onUploadPicked(e.target.files)}
          />
          <Button
            type="button"
            variant="outline"
            disabled={uploadBusy}
            data-testid="memory-upload"
            onClick={() => fileInputRef.current?.click()}
          >
            {uploadBusy ? "Uploading…" : "Upload"}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="memory-data-source">
        Memory source:{" "}
        {source === "loading" ? "…" : source === "live" ? "Org vault notes" : "Sample data"}
      </p>
      {!isAdmin && needsAdminChoice ? (
        <p
          className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950"
          data-testid="memory-upload-admin-needed"
        >
          Your organization has not chosen whether cloud AI models may read uploaded documents yet.
          An admin must choose in Settings before cloud models can use them.
        </p>
      ) : null}
      {actionError ? (
        <p
          className="mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-900"
          data-testid="memory-action-error"
        >
          {actionError}
        </p>
      ) : null}
      {certificate ? (
        <div
          className="mb-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-950"
          data-testid="memory-erase-certificate"
        >
          <p className="font-semibold">Erasure certificate</p>
          <p className="mt-1 font-mono text-xs">job {certificate.jobId}</p>
          <p className="font-mono text-xs">pathId {certificate.pathId}</p>
          <p className="font-mono text-xs">contentHash {certificate.contentHash}</p>
          <p className="text-xs text-emerald-800">{certificate.issuedAt}</p>
        </div>
      ) : null}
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
              No vault notes for this org yet. Upload a PDF, Markdown, or text file, or ingest via
              MCP memory_ingest.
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
                    <ul className="mt-3 flex flex-wrap gap-1.5" data-testid="memory-detail-labels">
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

                  <div
                    className="mt-6 space-y-3 border-t border-slate-100 pt-4"
                    data-testid="memory-erase-panel"
                  >
                    <p className="text-sm font-semibold text-slate-900">Erase this note</p>
                    <p className="text-xs text-slate-500">
                      Crypto-shreds the vault note and derived indexes. Audit keeps an opaque
                      certificate (pathId + content hash), not the readable body.
                    </p>
                    <label className="flex items-start gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={acceptIrreversible}
                        onChange={(e) => setAcceptIrreversible(e.target.checked)}
                        data-testid="memory-erase-accept-irreversible"
                      />
                      <span>I understand erasure is irreversible for this note.</span>
                    </label>
                    <label className="flex items-start gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={acceptAuditKept}
                        onChange={(e) => setAcceptAuditKept(e.target.checked)}
                        data-testid="memory-erase-accept-audit"
                      />
                      <span>I understand the audit trail keeps an opaque certificate.</span>
                    </label>
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={eraseBusy || !acceptIrreversible || !acceptAuditKept}
                      onClick={onErase}
                      data-testid="memory-erase"
                    >
                      {eraseBusy ? "Erasing…" : "Erase note"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {showFirstUploadPolicy ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 p-4 sm:items-center"
          data-testid="memory-first-upload-policy"
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-4 shadow-lg">
            <h2 className="text-base font-semibold text-slate-900">
              Can cloud AI models read your documents?
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              Your upload succeeded. Choose where document text may go for this organization.
            </p>
            <div className="mt-4">
              <DocumentDataPolicySection
                readOnly={false}
                compact
                onSaved={() => {
                  setNeedsAdminChoice(false);
                  setShowFirstUploadPolicy(false);
                }}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              className="mt-4 w-full"
              onClick={() => setShowFirstUploadPolicy(false)}
            >
              Decide later
            </Button>
          </div>
        </div>
      ) : null}

      {tab === "uploads" ? (
        uploads.length === 0 ? (
          <p
            className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
            data-testid="memory-uploads-empty"
          >
            No uploads yet for this org. Use Upload to add a PDF, Markdown, or text file.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">File</th>
                  <th className="px-4 py-3 font-medium">By</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Cloud AI</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {uploads.map((u) => (
                  <tr key={u.id} data-testid={`memory-upload-row-${u.id}`}>
                    <td className="px-4 py-3 font-medium text-slate-900">{u.file}</td>
                    <td className="px-4 py-3 text-slate-600">{u.addedBy}</td>
                    <td className="px-4 py-3 text-slate-600">{u.status}</td>
                    <td className="px-4 py-3 text-slate-600">
                      {isLiveMemoryUploadRecord(u) ? (
                        <label className="flex items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={u.labels.includes("data:local-only")}
                            disabled={localOnlyBusyId === u.id || source !== "live"}
                            data-testid={`memory-upload-local-only-${u.id}`}
                            onChange={(event) => {
                              const localOnly = event.target.checked;
                              setLocalOnlyBusyId(u.id);
                              void setManagedMemoryUploadLocalOnly({
                                notePath: u.notePath,
                                localOnly,
                              })
                                .then((res) => {
                                  setUploads((rows) =>
                                    rows.map((row) =>
                                      row.id === u.id && isLiveMemoryUploadRecord(row)
                                        ? { ...row, labels: [...res.labels] }
                                        : row
                                    )
                                  );
                                })
                                .catch((err: unknown) => {
                                  setActionError(
                                    err instanceof Error ? err.message : String(err)
                                  );
                                })
                                .finally(() => setLocalOnlyBusyId(null));
                            }}
                          />
                          <span>Keep on our computers only</span>
                        </label>
                      ) : (
                        <span className="text-xs text-slate-400">Not available in demo data</span>
                      )}
                    </td>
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
