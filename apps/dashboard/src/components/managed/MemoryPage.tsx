"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";

import { DocumentDataPolicySection } from "@/components/managed/DocumentDataPolicySection";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
  type PageSource,
} from "@/components/managed/PageState";
import { PdfSourceViewer } from "@/components/managed/PdfSourceViewer";
import { TabBar } from "@/components/managed/TabBar";
import { useDialogA11y } from "@/components/managed/use-dialog-a11y";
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
import { parsePassageFromHash } from "@/lib/managed/agent-chat-sources-view";
import { SUPPORTED_DOCUMENT_ACCEPT_ATTR } from "@/lib/managed/document-upload-types";
import {
  MEMORY_NOTE_UNAVAILABLE_MESSAGE,
  resolveSelectedMemoryNote,
} from "@/lib/managed/memory-note-select";
import { cn } from "@/lib/utils";
import { managedFetch } from "@/lib/managed/managed-fetch";

type Tab = "explorer" | "uploads";

type AdminPrivateItem = {
  id: string;
  sizeBytes: number;
  ownerUserId: string | null;
  ownerEmail: string | null;
};

function isLiveMemoryUploadRecord(
  upload: ManagedMemoryUpload
): upload is ManagedMemoryUploadRecord {
  return "notePath" in upload && typeof upload.notePath === "string";
}

/** Also re-read after mount: a click on a link sets the address only once the page has rendered. */
function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

export function MemoryPage() {
  const session = useManagedSession();
  const isAdmin = /admin|owner/i.test(session.role);
  const searchParams = useSearchParams();
  const initialQ = searchParams.get("q")?.trim() ?? "";
  const initialNote = searchParams.get("note")?.trim() ?? "";
  const initialLocation = searchParams.get("loc")?.trim() ?? "";
  const initialPageRaw = Number.parseInt(searchParams.get("page")?.trim() ?? "", 10);
  const initialPage =
    Number.isFinite(initialPageRaw) && initialPageRaw >= 1 ? initialPageRaw : null;
  const hashPassage = parsePassageFromHash(
    useSyncExternalStore(
      subscribeToHash,
      () => window.location.hash,
      () => ""
    )
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const firstUploadModalRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<Tab>("explorer");
  const [query, setQuery] = useState(initialQ);
  const [results, setResults] = useState<ManagedMemoryResult[]>([]);
  const [uploads, setUploads] = useState<ManagedMemoryUpload[]>([]);
  const [source, setSource] = useState<PageSource>("loading");
  const [selectedId, setSelectedId] = useState<string | null>(initialNote || null);
  const [requestedNoteId, setRequestedNoteId] = useState<string | null>(initialNote || null);
  const [directNote, setDirectNote] = useState<ManagedMemoryResult | null>(null);
  const [noteUnavailable, setNoteUnavailable] = useState(false);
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
  useDialogA11y({
    open: showFirstUploadPolicy,
    onClose: () => setShowFirstUploadPolicy(false),
    containerRef: firstUploadModalRef,
  });
  const [uploadsFailed, setUploadsFailed] = useState(false);
  const [localOnlyBusyId, setLocalOnlyBusyId] = useState<string | null>(null);
  const [uploadVisibility, setUploadVisibility] = useState<"org" | "private">("org");
  const [adminPrivate, setAdminPrivate] = useState<{
    count: number;
    items: AdminPrivateItem[];
  } | null>(null);

  const loadExplorer = (q?: string, preferredId?: string | null) => {
    setBusy(true);
    void fetchManagedMemory({ query: q ?? query })
      .then((res) => {
        const rows = [...(res.results ?? [])];
        setResults(rows);
        setSource(res.source);
        if (preferredId) {
          const match = rows.some((row) => row.id === preferredId) ? preferredId : null;
          if (match) {
            setSelectedId(match);
            setNoteUnavailable(false);
          }
        } else {
          setSelectedId(rows[0]?.id ?? null);
        }
        setCapMessage(res.capMessage ?? (res.capped ? "Showing first 500 notes" : null));
      })
      .catch((err: unknown) => {
        setResults([]);
        setSource("failed");
        if (!preferredId) setSelectedId(null);
        setCapMessage(null);
        setActionError(
          formatActionableError(
            "Could not load memory notes.",
            err,
            "Check your connection and try again."
          )
        );
      })
      .finally(() => setBusy(false));
  };

  const loadUploads = () => {
    void fetchManagedMemory({ view: "uploads" })
      .then((res) => {
        setUploads([...(res.uploads ?? [])]);
        setUploadsFailed(false);
      })
      .catch(() => {
        setUploads([]);
        setUploadsFailed(true);
      });
  };

  const loadAdminPrivate = () => {
    void managedFetch("/api/managed/memory?view=admin-private")
      .then(async (res) => {
        if (!res.ok) {
          setAdminPrivate(null);
          return;
        }
        const body = (await res.json()) as {
          count?: number;
          items?: AdminPrivateItem[];
        };
        setAdminPrivate({
          count: body.count ?? 0,
          items: body.items ?? [],
        });
      })
      .catch(() => setAdminPrivate(null));
  };

  useEffect(() => {
    let cancelled = false;
    void fetchManagedMemory({ query: initialQ })
      .then((res) => {
        if (cancelled) return;
        const rows = [...(res.results ?? [])];
        setResults(rows);
        setSource(res.source);
        if (initialNote) {
          const match = rows.some((row) => row.id === initialNote) ? initialNote : null;
          if (match) {
            setSelectedId(match);
            setNoteUnavailable(false);
          }
        } else {
          setSelectedId(rows[0]?.id ?? null);
        }
        setCapMessage(res.capMessage ?? (res.capped ? "Showing first 500 notes" : null));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setResults([]);
        setSource("failed");
        if (!initialNote) setSelectedId(null);
        setCapMessage(null);
        setActionError(
          formatActionableError(
            "Could not load memory notes.",
            err,
            "Check your connection and try again."
          )
        );
      });
    if (initialNote) {
      const noteId = initialNote;
      void fetchManagedMemory({ id: noteId })
        .then((res) => {
          if (cancelled) return;
          if (res.result) {
            setDirectNote(res.result);
            setSelectedId(res.result.id);
            setNoteUnavailable(false);
            setSource(res.source);
          } else {
            setDirectNote(null);
            setSelectedId(null);
            setNoteUnavailable(true);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setDirectNote(null);
          setSelectedId(null);
          setNoteUnavailable(true);
        });
    }
    loadUploads();
    void fetchManagedDocumentDataPolicy()
      .then((bundle) => {
        if (cancelled) return;
        if (bundle.policyLoadFailed) {
          setActionError(
            "Could not load the document policy. Check your connection and reload the page to try again."
          );
          setNeedsAdminChoice(false);
          return;
        }
        setNeedsAdminChoice(bundle.needsAdminChoice);
      })
      .catch(() => {
        if (!cancelled) {
          setActionError(
            "Could not load the document policy. Check your connection and reload the page to try again."
          );
        }
      });
    loadAdminPrivate();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial load only
  }, []);

  const selected = useMemo(
    () =>
      resolveSelectedMemoryNote({
        results,
        selectedId,
        directNote,
        requestedNoteId,
        noteUnavailable,
      }),
    [results, selectedId, directNote, requestedNoteId, noteUnavailable]
  );

  const onUploadPicked = (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;
    setActionError(null);
    setCertificate(null);
    setUploadBusy(true);
    void uploadManagedMemoryFile(file, uploadVisibility)
      .then((res) => {
        setUploads((prev) => [res.upload, ...prev]);
        setTab("explorer");
        loadExplorer(query || res.upload.file.replace(/\.[^.]+$/, ""));
        loadUploads();
        if (!isAdmin) return;
        // Ask now, not from page state: a quick upload can finish before that has loaded.
        return fetchManagedDocumentDataPolicy().then((bundle) => {
          setNeedsAdminChoice(bundle.needsAdminChoice);
          if (bundle.needsAdminChoice) setShowFirstUploadPolicy(true);
        });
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
            accept={SUPPORTED_DOCUMENT_ACCEPT_ATTR}
            className="sr-only"
            data-testid="memory-upload-input"
            aria-label="Upload a memory document"
            onChange={(e) => onUploadPicked(e.target.files)}
          />
          <fieldset
            className="flex items-center gap-3 text-xs text-slate-600"
            data-testid="memory-upload-visibility"
          >
            <legend className="sr-only">Who can see this upload</legend>
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="upload-visibility"
                checked={uploadVisibility === "org"}
                onChange={() => setUploadVisibility("org")}
              />
              Everyone in the company
            </label>
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="upload-visibility"
                checked={uploadVisibility === "private"}
                onChange={() => setUploadVisibility("private")}
              />
              Only me
            </label>
          </fieldset>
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
        {source === "loading"
          ? "…"
          : source === "failed"
            ? "not loaded"
            : source === "live"
              ? "Org vault notes"
              : "Sample data"}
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
        <PageErrorState
          title="Memory request failed"
          detail={formatActionableError(actionError)}
          nextStep="Check your connection and try again."
          onRetry={() => {
            setActionError(null);
            loadExplorer(query);
            loadUploads();
          }}
          testId="memory-action-error"
        />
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
          {
            id: "explorer",
            label: "Explorer",
            count: source === "failed" ? undefined : results.length,
          },
          { id: "uploads", label: "Uploads", count: uploadsFailed ? undefined : uploads.length },
        ]}
      />

      {tab === "explorer" ? (
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search memory"
              className="min-h-11 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm"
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

          {source === "loading" && results.length === 0 ? (
            <PageLoadingState label="Loading memory notes…" testId="memory-loading" />
          ) : source === "failed" && results.length === 0 ? null : results.length === 0 &&
            !selected &&
            !noteUnavailable ? (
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
                      onClick={() => {
                        setRequestedNoteId(null);
                        setNoteUnavailable(false);
                        setSelectedId(r.id);
                      }}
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
                      {r.updatedAt ? (
                        <time
                          dateTime={r.updatedAt}
                          className="mt-1 block text-xs text-slate-500"
                          data-testid={`memory-date-${r.id}`}
                        >
                          {new Date(r.updatedAt).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })}
                        </time>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
              {noteUnavailable ? (
                <div
                  className="rounded-xl border border-amber-200 bg-amber-50/60 p-5 text-sm text-amber-950 shadow-sm"
                  data-testid="memory-note-unavailable"
                >
                  {MEMORY_NOTE_UNAVAILABLE_MESSAGE}
                </div>
              ) : selected ? (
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
                  {initialLocation && selected.id === initialNote ? (
                    <p
                      className="mt-2 inline-block rounded border border-sky-200 bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-900"
                      data-testid="memory-source-location"
                    >
                      Source location: {initialLocation}
                    </p>
                  ) : null}
                  {selected.fromScan ? (
                    <p
                      className="mt-2 rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-900"
                      data-testid="memory-scan-notice"
                    >
                      Read from a scan. Check the original.
                    </p>
                  ) : null}
                  <p className="mt-3 text-sm text-slate-700">{selected.summary}</p>
                  {selected.fromScan && (selected.pageImageCount ?? 0) > 0 ? (
                    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-2">
                      <p className="mb-1 text-xs font-medium text-slate-600">
                        Scan page picture (Page {initialPage ?? 1})
                      </p>
                      <img
                        src={`/api/managed/documents/original?notePath=${encodeURIComponent(selected.id)}&pageImage=${initialPage ?? 1}`}
                        alt={`Scanned source page ${initialPage ?? 1}`}
                        className="max-h-96 rounded border border-slate-200 bg-white"
                        data-testid="memory-scan-page-image"
                      />
                    </div>
                  ) : null}
                  {selected.originalAvailable && selected.originalExt === ".pdf" ? (
                    <PdfSourceViewer
                      notePath={selected.id}
                      initialPage={initialPage}
                      passage={hashPassage || null}
                      filename={selected.originalFilename ?? null}
                    />
                  ) : selected.originalAvailable ? (
                    <div className="mt-3">
                      <a
                        href={`/api/managed/documents/original?notePath=${encodeURIComponent(selected.id)}&download=1`}
                        className="text-xs text-sky-700 hover:underline"
                        data-testid="memory-original-download"
                      >
                        Download original source
                      </a>
                    </div>
                  ) : null}
                  <div
                    className="mt-4 flex flex-wrap gap-2"
                    data-testid="memory-visibility-actions"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        void managedFetch("/api/managed/memory", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            action: "set_visibility",
                            path: selected.id,
                            visibility: "org",
                          }),
                        }).then(() => loadExplorer(query));
                      }}
                    >
                      Everyone in the company
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        void managedFetch("/api/managed/memory", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            action: "set_visibility",
                            path: selected.id,
                            visibility: "private",
                          }),
                        }).then(() => loadExplorer(query));
                      }}
                    >
                      Only me
                    </Button>
                  </div>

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
          role="dialog"
          aria-modal="true"
          aria-labelledby="memory-first-upload-title"
          data-testid="memory-first-upload-policy"
        >
          <div
            ref={firstUploadModalRef}
            tabIndex={-1}
            className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-4 shadow-lg outline-none"
          >
            <h2 id="memory-first-upload-title" className="text-base font-semibold text-slate-900">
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
        uploadsFailed ? (
          <p className="text-sm text-slate-500">Could not load uploads. Try again.</p>
        ) : uploads.length === 0 ? (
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
                                  setActionError(err instanceof Error ? err.message : String(err));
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

      {adminPrivate && adminPrivate.count > 0 ? (
        <div
          className="mt-6 rounded-xl border border-slate-200 bg-white p-4"
          data-testid="memory-admin-private"
        >
          <p className="text-sm font-semibold text-slate-900">
            Private items ({adminPrivate.count})
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Admins can see that private items exist and can delete them. The product does not show
            the content. This is a product rule, not encryption.
          </p>
          <ul className="mt-3 space-y-2 text-sm">
            {adminPrivate.items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs text-slate-600">
                  {item.id} · {item.ownerEmail ?? item.ownerUserId ?? "unknown owner"} ·{" "}
                  {item.sizeBytes} bytes
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void managedFetch("/api/managed/memory", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "erase_private", id: item.id }),
                    }).then(() => loadAdminPrivate());
                  }}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </PageChrome>
  );
}
