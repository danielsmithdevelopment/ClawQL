"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { DocumentDataPolicySection } from "@/components/managed/DocumentDataPolicySection";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
} from "@/components/managed/PageState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchManagedDocumentDataPolicy } from "@/lib/managed/client";
import {
  DOCUMENT_UPLOAD_MAX_BYTES,
  SUPPORTED_DOCUMENT_ACCEPT_ATTR,
  SUPPORTED_DOCUMENT_LABELS_TEXT,
} from "@/lib/managed/document-upload-types";
import type {
  ManagedDocumentListItem,
  ManagedDocumentsListResponse,
} from "@/lib/managed/live/documents";
import { cn } from "@/lib/utils";
import { managedFetch } from "@/lib/managed/managed-fetch";

const PAGE_SIZE = 50;
const MAX_MB = Math.round(DOCUMENT_UPLOAD_MAX_BYTES / (1024 * 1024));

function formatDate(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function toneBadgeClass(tone: ManagedDocumentListItem["tone"]): string {
  if (tone === "danger") return "border-rose-200 bg-rose-50 text-rose-900";
  if (tone === "warn") return "border-amber-200 bg-amber-50 text-amber-900";
  if (tone === "ok") return "border-emerald-200 bg-emerald-50 text-emerald-900";
  return "border-slate-200 bg-slate-100 text-slate-700";
}

export function DocumentsPage() {
  const filesInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const isAdmin = /admin|owner/i.test(useManagedSession().role);
  const [needsPolicyChoice, setNeedsPolicyChoice] = useState(false);

  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [offset, setOffset] = useState(0);

  const [data, setData] = useState<ManagedDocumentsListResponse>({
    documents: [],
    total: 0,
    offset: 0,
    limit: PAGE_SIZE,
    hasMore: false,
    activeJobsCount: 0,
    failedJobsCount: 0,
    source: "live",
  });
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [visibility, setVisibility] = useState<"org" | "private">("org");
  const [localOnly, setLocalOnly] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [rejectedFiles, setRejectedFiles] = useState<
    ReadonlyArray<{ readonly filename: string; readonly error: string }>
  >([]);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const fetchDocuments = useCallback(
    async (opts: { readonly q: string; readonly status: string; readonly off: number }) => {
      const qs = new URLSearchParams();
      if (opts.q) qs.set("q", opts.q);
      if (opts.status && opts.status !== "all") qs.set("status", opts.status);
      qs.set("offset", String(opts.off));
      qs.set("limit", String(PAGE_SIZE));
      const res = await managedFetch(`/api/managed/documents?${qs.toString()}`, {
        credentials: "same-origin",
        cache: "no-store",
      }).catch(() => {
        throw new Error("Could not load documents. The server did not answer.");
      });
      if (!res.ok) {
        throw new Error(`Could not load documents (${res.status}).`);
      }
      return (await res.json()) as ManagedDocumentsListResponse;
    },
    []
  );

  useEffect(() => {
    let cancelled = false;
    void fetchDocuments({ q: appliedQuery, status: statusFilter, off: offset })
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setListFailed(false);
          setErrorMessage(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setListFailed(true);
          setErrorMessage(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [appliedQuery, statusFilter, offset, fetchDocuments]);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedDocumentDataPolicy()
      .then((bundle) => {
        if (!cancelled) setNeedsPolicyChoice(bundle.needsAdminChoice);
      })
      .catch(() => {
        if (!cancelled) {
          setErrorMessage("Could not load the document policy. Reload the page to try again.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Poll while background jobs are waiting or reading.
  useEffect(() => {
    if (data.activeJobsCount <= 0) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchDocuments({ q: appliedQuery, status: statusFilter, off: offset })
        .then((res) => {
          if (!cancelled) setData(res);
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [data.activeJobsCount, appliedQuery, statusFilter, offset, fetchDocuments]);

  const reloadNow = async () => {
    try {
      const next = await fetchDocuments({ q: appliedQuery, status: statusFilter, off: offset });
      setData(next);
      setListFailed(false);
      setErrorMessage(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    setErrorMessage(null);
    setRejectedFiles([]);

    try {
      // Upload in batches of 10 so large folder picks stay responsive and show progress.
      const files = Array.from(fileList);
      const batchSize = 10;
      const allRejected: Array<{ readonly filename: string; readonly error: string }> = [];

      for (let i = 0; i < files.length; i += batchSize) {
        const chunk = files.slice(i, i + batchSize);
        const form = new FormData();
        form.set("visibility", visibility);
        form.set("localOnly", localOnly ? "1" : "0");
        for (const f of chunk) {
          form.append("files", f, f.name);
        }
        const res = await managedFetch("/api/managed/documents", {
          method: "POST",
          credentials: "same-origin",
          body: form,
        });
        const body = (await res.json().catch(() => ({}))) as {
          rejected?: Array<{ readonly filename: string; readonly error: string }>;
          error?: string;
        };
        if (Array.isArray(body.rejected)) {
          allRejected.push(...body.rejected);
        } else if (!res.ok) {
          setErrorMessage(body.error ?? `Upload failed (${res.status}).`);
        }
        await reloadNow();
      }

      setRejectedFiles(allRejected);
      setOffset(0);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (filesInputRef.current) filesInputRef.current.value = "";
      if (folderInputRef.current) folderInputRef.current.value = "";
    }
  };

  const handleJobAction = async (action: "cancel" | "retry" | "retry_all", jobId?: string) => {
    setErrorMessage(null);
    try {
      const res = await managedFetch("/api/managed/documents/jobs", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...(jobId ? { jobId } : {}) }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMessage(body.error ?? `Could not ${action} job.`);
      }
      await reloadNow();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (doc: ManagedDocumentListItem) => {
    setDeletingId(doc.id);
    setErrorMessage(null);
    try {
      const res = await managedFetch("/api/managed/documents", {
        method: "DELETE",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: doc.id,
          ...(doc.notePath ? { notePath: doc.notePath } : {}),
          ...(doc.jobId ? { jobId: doc.jobId } : {}),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMessage(body.error ?? "Could not delete document.");
      }
      setConfirmDeleteId(null);
      await reloadNow();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingId(null);
    }
  };

  const failedRows = data.documents.filter((d) => d.status === "failed");
  const startRow = data.total === 0 ? 0 : data.offset + 1;
  const endRow = Math.min(data.total, data.offset + data.documents.length);

  return (
    <PageChrome
      crumbs={["Documents"]}
      title="Documents"
      description={`Upload ${SUPPORTED_DOCUMENT_LABELS_TEXT} files up to ${MAX_MB} MB each. All reading runs on our own servers (or yours in Ontologiql Local).`}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={filesInputRef}
            type="file"
            multiple
            accept={SUPPORTED_DOCUMENT_ACCEPT_ATTR}
            className="sr-only"
            aria-label="Choose document files"
            data-testid="documents-files-input"
            onChange={(e) => void handleFilesSelected(e.target.files)}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            className="sr-only"
            aria-label="Choose a folder of documents"
            data-testid="documents-folder-input"
            onChange={(e) => void handleFilesSelected(e.target.files)}
          />
          <Button
            type="button"
            size="sm"
            disabled={uploading}
            data-testid="documents-upload-files-btn"
            onClick={() => filesInputRef.current?.click()}
          >
            {uploading ? "Uploading…" : "Upload files"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={uploading}
            data-testid="documents-upload-folder-btn"
            onClick={() => folderInputRef.current?.click()}
          >
            Upload folder
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Upload privacy & local-only controls */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-700">
          <fieldset className="flex flex-wrap items-center gap-3">
            <legend className="sr-only">Who can see uploaded documents</legend>
            <span className="font-medium text-slate-800">Who can see new uploads:</span>
            <label className="flex items-center gap-1.5">
              <input
                type="radio"
                name="doc-visibility"
                checked={visibility === "org"}
                onChange={() => setVisibility("org")}
              />
              Everyone in the company
            </label>
            <label className="flex items-center gap-1.5">
              <input
                type="radio"
                name="doc-visibility"
                checked={visibility === "private"}
                onChange={() => setVisibility("private")}
              />
              Only me
            </label>
          </fieldset>
          <label className="flex items-center gap-2 font-medium text-slate-800">
            <input
              type="checkbox"
              checked={localOnly}
              onChange={(e) => setLocalOnly(e.target.checked)}
              data-testid="documents-local-only-checkbox"
            />
            Keep local only (never send to cloud models)
          </label>
        </div>

        {needsPolicyChoice && data.total > 0 ? (
          isAdmin ? (
            <DocumentDataPolicySection
              readOnly={false}
              onSaved={() => {
                setNeedsPolicyChoice(false);
                void reloadNow();
              }}
            />
          ) : (
            <p
              className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950"
              data-testid="documents-policy-admin-needed"
            >
              An admin must choose before cloud AI models can read uploaded documents.
            </p>
          )
        ) : null}

        {/* Active job progress banner */}
        {data.activeJobsCount > 0 ? (
          <div
            className="rounded-xl border border-sky-200 bg-sky-50/70 px-4 py-3 text-xs text-sky-950"
            data-testid="documents-active-jobs-banner"
          >
            Reading {data.activeJobsCount} {data.activeJobsCount === 1 ? "file" : "files"} in the
            background. You can keep chatting or leave this page — reading resumes automatically.
          </div>
        ) : null}

        {/* Failed files retry panel */}
        {failedRows.length > 0 || data.failedJobsCount > 0 || rejectedFiles.length > 0 ? (
          <div
            className="space-y-2 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs text-rose-950"
            data-testid="documents-failures-panel"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="font-semibold">
                  Some files could not be read ({failedRows.length + rejectedFiles.length})
                </p>
                <p
                  className="mt-0.5 text-[11px] text-rose-800"
                  data-testid="documents-failed-retention-notice"
                >
                  Failed files are kept for 7 days for retry, then removed.
                </p>
              </div>
              {failedRows.some((r) => r.canRetry) ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="documents-retry-all-btn"
                  onClick={() => void handleJobAction("retry_all")}
                >
                  Retry failed files
                </Button>
              ) : null}
            </div>
            <ul className="space-y-1">
              {rejectedFiles.map((rej, idx) => (
                <li key={`rej-${idx}`}>
                  <span className="font-medium">{rej.filename}</span> — {rej.error}
                </li>
              ))}
              {failedRows.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <span className="font-medium">{row.name}</span> —{" "}
                    {row.error || "Could not read file."}
                  </span>
                  {row.canRetry && row.jobId ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void handleJobAction("retry", row.jobId)}
                    >
                      Retry
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {errorMessage ? (
          <PageErrorState
            title="Could not complete document request"
            detail={formatActionableError(errorMessage)}
            nextStep="Check your connection and file format, then try again."
            onRetry={() => void reloadNow()}
            testId="documents-error"
          />
        ) : null}

        {/* Search & filter controls */}
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setOffset(0);
            setAppliedQuery(query.trim());
          }}
        >
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search documents by name, type, or status…"
            aria-label="Search documents"
            className="min-h-11 max-w-md bg-white"
            data-testid="documents-search-input"
          />
          <select
            value={statusFilter}
            onChange={(e) => {
              setOffset(0);
              setStatusFilter(e.target.value);
            }}
            aria-label="Filter by status"
            className="min-h-11 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800"
            data-testid="documents-status-filter"
          >
            <option value="all">All statuses</option>
            <option value="ready">Ready</option>
            <option value="waiting">Waiting</option>
            <option value="reading">Reading</option>
            <option value="needs_ocr">Needs text recognition</option>
            <option value="failed">Failed</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <Button type="submit" size="sm" variant="outline">
            Search
          </Button>
          <span className="ml-auto text-xs text-slate-500" data-testid="documents-total-count">
            {listFailed
              ? "Not loaded"
              : data.total === 0
                ? "0 documents"
                : `Showing ${startRow}–${endRow} of ${data.total.toLocaleString()}`}
          </span>
        </form>

        {/* Table / Empty state */}
        {loading ? (
          <PageLoadingState label="Loading documents…" testId="documents-loading" />
        ) : listFailed ? null : data.documents.length === 0 ? (
          <div
            className="rounded-xl border border-slate-200 bg-white p-8 text-center"
            data-testid="documents-empty-state"
          >
            <p className="text-sm font-medium text-slate-800">
              {appliedQuery || statusFilter !== "all"
                ? "No documents match this search."
                : "No documents uploaded yet."}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Upload {SUPPORTED_DOCUMENT_LABELS_TEXT} files (up to {MAX_MB} MB each) to search them
              and cite exact pages, slides, sheets, or headings in Agent Chat.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-xs">
            <table className="w-full text-left text-xs" data-testid="documents-table">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-3 py-2.5">Type</th>
                  <th className="px-3 py-2.5">Who can see it</th>
                  <th className="px-3 py-2.5">Cloud models</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Pages</th>
                  <th className="px-3 py-2.5">Date</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.documents.map((doc) => (
                  <tr key={doc.id} className="hover:bg-slate-50/70" data-testid="documents-row">
                    <td className="max-w-xs px-4 py-3">
                      <p className="truncate font-medium text-slate-900" title={doc.name}>
                        {doc.name}
                      </p>
                      {doc.fromScan ? (
                        <p className="mt-0.5 text-[11px] text-amber-800">
                          Read from a scan. Check the original.
                        </p>
                      ) : null}
                      {doc.unreadablePages.length > 0 ? (
                        <p className="mt-0.5 text-[11px] text-amber-800">
                          Could not read page(s): {doc.unreadablePages.join(", ")}
                        </p>
                      ) : null}
                      {doc.error ? (
                        <p className="mt-0.5 text-[11px] text-rose-800">{doc.error}</p>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-slate-700">{doc.typeLabel}</td>
                    <td className="whitespace-nowrap px-3 py-3 text-slate-700">
                      {doc.visibilityLabel}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3">
                      <span
                        className={cn(
                          "inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium",
                          doc.cloudModelsAllowed
                            ? "border-slate-200 bg-slate-50 text-slate-700"
                            : "border-amber-200 bg-amber-50 text-amber-900"
                        )}
                      >
                        {doc.cloudModelsLabel}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3">
                      <span
                        className={cn(
                          "inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium",
                          toneBadgeClass(doc.tone)
                        )}
                      >
                        {doc.statusLabel}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-slate-600">{doc.pagesLabel}</td>
                    <td className="whitespace-nowrap px-3 py-3 text-slate-600">
                      {formatDate(doc.addedAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {doc.notePath ? (
                          <>
                            <Link
                              href={`/memory?note=${encodeURIComponent(doc.notePath)}&page=1`}
                              className="inline-flex min-h-11 items-center rounded border border-slate-200 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                              data-testid="documents-open-link"
                            >
                              Open
                            </Link>
                            <Link
                              href={`/agent-chat?attachNote=${encodeURIComponent(doc.notePath)}&attachName=${encodeURIComponent(doc.name)}`}
                              className="inline-flex min-h-11 items-center rounded border border-sky-200 bg-sky-50 px-3 text-xs font-medium text-sky-900 hover:bg-sky-100"
                              data-testid="documents-ask-link"
                            >
                              Ask about this
                            </Link>
                          </>
                        ) : null}
                        {doc.canCancel && doc.jobId ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => void handleJobAction("cancel", doc.jobId)}
                          >
                            Cancel
                          </Button>
                        ) : null}
                        {doc.canRetry && doc.jobId ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => void handleJobAction("retry", doc.jobId)}
                          >
                            Retry
                          </Button>
                        ) : null}
                        {confirmDeleteId === doc.id ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="destructive"
                            disabled={deletingId === doc.id}
                            data-testid="documents-confirm-delete-btn"
                            onClick={() => void handleDelete(doc)}
                          >
                            {deletingId === doc.id ? "Deleting…" : "Confirm delete"}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="text-rose-700 hover:bg-rose-50 hover:text-rose-900"
                            data-testid="documents-delete-btn"
                            onClick={() => setConfirmDeleteId(doc.id)}
                          >
                            Delete
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination bar (handles 10,000+ documents cleanly) */}
        {data.total > PAGE_SIZE ? (
          <div
            className="flex items-center justify-between text-xs text-slate-600"
            data-testid="documents-pagination"
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
            >
              Previous page
            </Button>
            <span>
              Page {Math.floor(offset / PAGE_SIZE) + 1} of {Math.ceil(data.total / PAGE_SIZE)}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!data.hasMore}
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              Next page
            </Button>
          </div>
        ) : null}
      </div>
    </PageChrome>
  );
}
