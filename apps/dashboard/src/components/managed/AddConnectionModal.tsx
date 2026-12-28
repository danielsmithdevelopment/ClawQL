"use client";

import { useEffect, useRef, useState } from "react";

import { useDialogA11y } from "@/components/managed/use-dialog-a11y";
import { Button } from "@/components/ui/button";
import {
  enableManagedConnection,
  fetchConnectionCatalog,
  type ConnectionCatalogEntry,
} from "@/lib/managed/client";
import { cn } from "@/lib/utils";

export function AddConnectionModal({
  open,
  onClose,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  onAdded?: (providerId: string) => void;
}) {
  const [catalog, setCatalog] = useState<ConnectionCatalogEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogA11y({ open, onClose, containerRef: dialogRef });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetchConnectionCatalog()
      .then((entries) => {
        if (cancelled) return;
        setError(null);
        setCatalog(entries);
        if (entries[0]) setSelected(entries[0].id);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : "Could not load providers");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  const selectedEntry = catalog.find((c) => c.id === selected) ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-connection-title"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white shadow-xl outline-none"
      >
        <div className="p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id="add-connection-title" className="text-xl font-semibold text-slate-900">
                Add connection
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Choose a bundled provider. You can add an API key or finish OAuth next.
                Sign in again if prompted — changes need a fresh sign-in within 5 minutes.
              </p>
            </div>
            <button
              type="button"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              onClick={onClose}
              aria-label="Close"
            >
              ✕
            </button>
          </div>

          {loading ? (
            <p className="mt-6 text-sm text-slate-500">Loading providers…</p>
          ) : (
            <ul className="mt-5 max-h-72 space-y-2 overflow-y-auto" data-testid="add-connection-catalog">
              {catalog.map((entry) => {
                const active = selected === entry.id;
                return (
                  <li key={entry.id}>
                    <button
                      type="button"
                      onClick={() => setSelected(entry.id)}
                      className={cn(
                        "w-full rounded-xl border px-3 py-3 text-left transition-colors",
                        active
                          ? "border-slate-900 bg-slate-50"
                          : "border-slate-200 hover:border-slate-300",
                      )}
                      data-testid={`add-connection-provider-${entry.id}`}
                    >
                      <p className="text-sm font-semibold text-slate-900">{entry.name}</p>
                      <p className="text-xs text-slate-500">{entry.summary}</p>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {error ? (
            <p className="mt-4 text-sm text-rose-700" role="alert" data-testid="add-connection-error">
              {error}
            </p>
          ) : null}

          <div className="mt-6 flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={!selectedEntry || submitting}
              data-testid="add-connection-submit"
              onClick={() => {
                if (!selectedEntry) return;
                setSubmitting(true);
                setError(null);
                void enableManagedConnection({ providerId: selectedEntry.id })
                  .then(() => {
                    onAdded?.(selectedEntry.id);
                    onClose();
                  })
                  .catch((e: unknown) => {
                    setError(e instanceof Error ? e.message : "Could not add connection");
                  })
                  .finally(() => setSubmitting(false));
              }}
            >
              {submitting ? "Adding…" : "Add connection"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
