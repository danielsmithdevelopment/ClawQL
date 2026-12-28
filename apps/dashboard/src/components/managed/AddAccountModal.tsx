"use client";

import { useRef, useState } from "react";

import { useDialogA11y } from "@/components/managed/use-dialog-a11y";
import { Button } from "@/components/ui/button";
import {
  addManagedConnectionAccount,
  startManagedConnectionOAuth,
} from "@/lib/managed/client";
import { cn } from "@/lib/utils";

export function AddAccountModal({
  open,
  onClose,
  onSaved,
  providerId,
  providerName,
  supportsOAuth,
  accountId,
  mode = "add",
}: {
  open: boolean;
  onClose: () => void;
  onSaved?: () => void;
  providerId: string;
  providerName: string;
  supportsOAuth?: boolean;
  accountId?: string;
  mode?: "add" | "rotate";
}) {
  const [secret, setSecret] = useState("");
  const [handle, setHandle] = useState("");
  const [ownership, setOwnership] = useState<"org" | "personal">("org");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFour, setLastFour] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const resetAndClose = () => {
    setSecret("");
    setHandle("");
    setOwnership("org");
    setError(null);
    setLastFour(null);
    setSubmitting(false);
    onClose();
  };

  useDialogA11y({ open, onClose: resetAndClose, containerRef: dialogRef });

  if (!open) return null;

  const title = mode === "rotate" ? "Rotate credential" : "Add account";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-account-title"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white shadow-xl outline-none"
      >
        <div className="p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id="add-account-title" className="text-xl font-semibold text-slate-900">
                {title}
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                {providerName}. The secret is encrypted for this org and never shown again —
                only the last four characters appear in the console. Sign in again if asked
                (5-minute window).
              </p>
            </div>
            <button
              type="button"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              onClick={resetAndClose}
              aria-label="Close"
            >
              ✕
            </button>
          </div>

          {lastFour ? (
            <div className="mt-6 rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-3 text-sm text-emerald-950">
              Saved. Credential ends in …{lastFour}. Agents use it through the gateway —
              they never see the secret.
              <div className="mt-4 flex justify-end">
                <Button
                  type="button"
                  onClick={() => {
                    onSaved?.();
                    resetAndClose();
                  }}
                  data-testid="add-account-done"
                >
                  Done
                </Button>
              </div>
            </div>
          ) : (
            <>
              <label className="mt-5 block text-sm font-medium text-slate-800">
                Label
                <input
                  value={handle}
                  onChange={(e) => setHandle(e.target.value)}
                  placeholder="work-bot"
                  className="mt-1.5 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:ring-2 focus:ring-slate-300"
                  data-testid="add-account-handle"
                />
              </label>

              <fieldset className="mt-4">
                <legend className="text-sm font-medium text-slate-800">Ownership</legend>
                <div className="mt-2 flex gap-2">
                  {(
                    [
                      ["org", "Organization"],
                      ["personal", "Personal"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setOwnership(id)}
                      className={cn(
                        "min-h-11 rounded-lg border px-3 py-1.5 text-sm",
                        ownership === id
                          ? "border-slate-900 bg-slate-50 font-medium"
                          : "border-slate-200 text-slate-600",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Personal account results stay with you — they never enter org memory.
                </p>
              </fieldset>

              <label className="mt-4 block text-sm font-medium text-slate-800">
                API key or token
                <input
                  type="password"
                  autoComplete="off"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  className="mt-1.5 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm outline-none focus:ring-2 focus:ring-slate-300"
                  data-testid="add-account-secret"
                />
              </label>

              {error ? (
                <p className="mt-4 text-sm text-rose-700" role="alert" data-testid="add-account-error">
                  {error}
                </p>
              ) : null}

              <div className="mt-6 flex flex-wrap justify-end gap-2">
                <Button type="button" variant="outline" onClick={resetAndClose}>
                  Cancel
                </Button>
                {supportsOAuth ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={submitting}
                    data-testid="add-account-oauth"
                    onClick={() => {
                      setSubmitting(true);
                      setError(null);
                      void startManagedConnectionOAuth({
                        providerId,
                        ownership,
                        handle: handle.trim() || undefined,
                        accountId,
                      })
                        .then((res) => {
                          window.location.href = res.authorizationUrl;
                        })
                        .catch((e: unknown) => {
                          setError(e instanceof Error ? e.message : "Could not start OAuth");
                          setSubmitting(false);
                        });
                    }}
                  >
                    Sign in with OAuth
                  </Button>
                ) : null}
                <Button
                  type="button"
                  disabled={submitting || secret.trim().length < 8}
                  data-testid="add-account-submit"
                  onClick={() => {
                    setSubmitting(true);
                    setError(null);
                    void addManagedConnectionAccount({
                      providerId,
                      secret,
                      handle: handle.trim() || undefined,
                      ownership,
                      accountId: mode === "rotate" ? accountId : undefined,
                      action: mode === "rotate" ? "rotate" : "add_account",
                    })
                      .then((res) => {
                        setLastFour(res.lastFour);
                        onSaved?.();
                      })
                      .catch((e: unknown) => {
                        setError(e instanceof Error ? e.message : "Could not save account");
                      })
                      .finally(() => setSubmitting(false));
                  }}
                >
                  {submitting ? "Saving…" : mode === "rotate" ? "Rotate" : "Save account"}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
