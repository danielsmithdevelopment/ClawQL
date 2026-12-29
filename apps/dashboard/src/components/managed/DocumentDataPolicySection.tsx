"use client";

import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  managedDocumentPolicyChangedLine,
  managedDocumentPolicySummary,
  MANAGED_DOCUMENT_POLICY_PROVIDER_OPTIONS,
} from "@/lib/managed/document-policy-copy";
import {
  fetchManagedDocumentDataPolicy,
  saveManagedDocumentDataPolicy,
} from "@/lib/managed/client";
import type { DocumentDataPolicy } from "clawql-core/data-policy";
import { cn } from "@/lib/utils";

type DocumentsChoice = DocumentDataPolicy["documents"];

export function DocumentDataPolicySection(input: {
  readonly readOnly: boolean;
  readonly compact?: boolean;
  readonly onSaved?: () => void;
  readonly className?: string;
}) {
  const [policy, setPolicy] = useState<DocumentDataPolicy | null>(null);
  const [needsAdminChoice, setNeedsAdminChoice] = useState(false);
  const [documents, setDocuments] = useState<DocumentsChoice>("not_chosen");
  const [providers, setProviders] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const reload = useCallback(() => {
    void fetchManagedDocumentDataPolicy()
      .then((bundle) => {
        if (bundle.policyLoadFailed) {
          setPolicy(null);
          setError("Could not load the document policy. Check your connection and try again.");
          return;
        }
        setError(null);
        setPolicy(bundle.policy);
        setNeedsAdminChoice(bundle.needsAdminChoice);
        setDocuments(bundle.policy.documents);
        setProviders(bundle.policy.allowedProviders);
      })
      .catch(() =>
        setError("Could not load the document policy. Check your connection and try again.")
      );
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const summaryPolicy: DocumentDataPolicy = policy ?? {
    version: 1,
    documents,
    allowedProviders: [...providers],
    changedBy: "",
    changedAt: "",
  };

  return (
    <section
      className={cn("rounded-xl border border-slate-200 bg-white p-5 shadow-sm", input.className)}
      data-testid="document-data-policy"
    >
      <h2 className="text-sm font-semibold text-slate-900">Where documents may go</h2>
      <p className="mt-2 text-sm text-slate-600">
        {policy
          ? managedDocumentPolicySummary(summaryPolicy)
          : !error
            ? "Loading…"
            : input.readOnly
              ? error
              : null}
      </p>
      {managedDocumentPolicyChangedLine(summaryPolicy) ? (
        <p className="mt-1 text-xs text-slate-500">
          {managedDocumentPolicyChangedLine(summaryPolicy)}
        </p>
      ) : needsAdminChoice ? (
        <p className="mt-1 text-xs text-amber-800" data-testid="document-data-policy-admin-needed">
          An admin must choose before cloud AI models can read uploaded documents.
        </p>
      ) : null}

      {input.readOnly ? null : (
        <div className="mt-4 space-y-4">
          {/* A choice made before the saved policy arrives would be overwritten by it. */}
          <fieldset className="space-y-2" disabled={!policy}>
            <legend className="text-sm font-medium text-slate-900">
              Can cloud AI models read your documents?
            </legend>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="document-data-choice"
                checked={documents === "local_only"}
                onChange={() => setDocuments("local_only")}
                data-testid="document-data-policy-local"
              />
              <span>Keep them on our computers</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="document-data-choice"
                checked={documents === "cloud_allowed"}
                onChange={() => setDocuments("cloud_allowed")}
                data-testid="document-data-policy-cloud"
              />
              <span>Allow these providers</span>
            </label>
          </fieldset>

          {documents === "cloud_allowed" ? (
            <ul className="grid gap-2 sm:grid-cols-2" data-testid="document-data-policy-providers">
              {MANAGED_DOCUMENT_POLICY_PROVIDER_OPTIONS.map((row) => {
                const checked = providers.includes(row.id);
                return (
                  <li key={row.id}>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setProviders((current) =>
                            checked ? current.filter((id) => id !== row.id) : [...current, row.id]
                          );
                        }}
                      />
                      {row.label}
                    </label>
                  </li>
                );
              })}
            </ul>
          ) : null}

          {error ? (
            <p className="text-sm text-destructive" data-testid="document-data-policy-error">
              {error}
            </p>
          ) : null}
          {error && !policy ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setError(null);
                reload();
              }}
            >
              Try again
            </Button>
          ) : null}
          {message ? (
            <p className="text-sm text-muted-foreground" data-testid="document-data-policy-saved">
              {message}
            </p>
          ) : null}

          <Button
            type="button"
            size="sm"
            disabled={busy || !policy || documents === "not_chosen"}
            data-testid="document-data-policy-save"
            onClick={() => {
              setBusy(true);
              setError(null);
              setMessage(null);
              void saveManagedDocumentDataPolicy({
                documents: documents === "cloud_allowed" ? "cloud_allowed" : "local_only",
                allowedProviders: documents === "cloud_allowed" ? [...providers] : [],
              })
                .then((saved) => {
                  setPolicy(saved);
                  setNeedsAdminChoice(false);
                  setDocuments(saved.documents);
                  setProviders(saved.allowedProviders);
                  setMessage("Document data policy saved.");
                  input.onSaved?.();
                })
                .catch((cause: unknown) => {
                  setError(cause instanceof Error ? cause.message : String(cause));
                })
                .finally(() => setBusy(false));
            }}
          >
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      )}

      {input.compact ? null : (
        <p className="mt-4 text-xs text-slate-500" data-testid="document-data-policy-storage">
          Uploaded files are stored on Ontologiql&apos;s servers. &quot;Keep them on our
          computers&quot; means Ontologiql does not send document text to cloud AI providers.
        </p>
      )}
    </section>
  );
}
