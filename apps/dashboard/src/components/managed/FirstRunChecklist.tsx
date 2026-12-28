"use client";

import Link from "next/link";
import { useState } from "react";
import { CheckCircle2, Circle, X } from "lucide-react";

import { setManagedOnboardingChecklistDismissed } from "@/lib/managed/client";
import type { OnboardingChecklistState } from "@/lib/managed/live/onboarding-checklist";
import { cn } from "@/lib/utils";

export function FirstRunChecklist({
  checklist,
  onChange,
}: {
  readonly checklist: OnboardingChecklistState;
  readonly onChange: (next: OnboardingChecklistState) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (checklist.items.length === 0) return null;

  async function toggleDismiss(dismissed: boolean) {
    setBusy(true);
    setError(null);
    try {
      await setManagedOnboardingChecklistDismissed(dismissed);
      onChange({ ...checklist, dismissed });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update checklist");
    } finally {
      setBusy(false);
    }
  }

  if (checklist.dismissed) {
    return (
      <div
        className="mb-4 flex items-center justify-between rounded-xl border border-slate-200/80 bg-white px-4 py-2.5 text-xs text-slate-600 shadow-sm shadow-slate-900/5"
        data-testid="first-run-checklist-collapsed"
      >
        <span>
          Getting started ({checklist.completedCount} of {checklist.totalCount} complete)
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void toggleDismiss(false)}
          className="inline-flex min-h-11 items-center px-2 font-medium text-sky-700 hover:underline disabled:opacity-50"
          data-testid="first-run-checklist-reopen"
        >
          Show checklist
        </button>
      </div>
    );
  }

  const title =
    checklist.roleKind === "admin"
      ? "Get your organization ready"
      : checklist.canChatImmediately
        ? "Ready to chat"
        : "Get started";

  const subtitle =
    checklist.roleKind === "admin"
      ? "Each step checks itself off automatically as you finish it."
      : checklist.canChatImmediately
        ? "Your organization already has a model key — you can start chatting immediately with no setup."
        : "Start a chat, ask questions about documents, or connect your computer.";

  return (
    <section
      className="mb-5 rounded-xl border border-slate-200/80 bg-white p-4 shadow-sm shadow-slate-900/5"
      aria-label="Getting started checklist"
      data-testid="first-run-checklist"
      data-role-kind={checklist.roleKind}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
            <span
              className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700"
              data-testid="first-run-checklist-progress"
            >
              {checklist.completedCount} of {checklist.totalCount} complete
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-600">{subtitle}</p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void toggleDismiss(true)}
          aria-label="Close getting started checklist"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          data-testid="first-run-checklist-dismiss"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
          Close
        </button>
      </div>

      {error ? (
        <p className="mt-2 text-xs text-rose-700" role="alert">
          {error}
        </p>
      ) : null}

      <ul className="mt-4 divide-y divide-slate-100">
        {checklist.items.map((item) => (
          <li
            key={item.id}
            className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
            data-testid={`first-run-item-${item.id}`}
            data-done={item.done ? "true" : "false"}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              {item.done ? (
                <CheckCircle2
                  className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600"
                  aria-label="Completed"
                />
              ) : (
                <Circle
                  className="mt-0.5 h-4 w-4 shrink-0 text-slate-300"
                  aria-label="Not completed"
                />
              )}
              <div className="min-w-0">
                <p
                  className={cn(
                    "text-sm font-medium",
                    item.done ? "text-slate-500 line-through" : "text-slate-900"
                  )}
                >
                  {item.label}
                  {item.optional ? (
                    <span className="ml-1.5 text-xs font-normal text-slate-400">(optional)</span>
                  ) : null}
                </p>
                <p className="mt-0.5 text-xs text-slate-600">{item.detail}</p>
              </div>
            </div>
            {!item.done ? (
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Link
                  href={item.href}
                  className="inline-flex min-h-11 items-center rounded-lg bg-slate-900 px-3.5 text-xs font-medium text-white hover:bg-slate-800"
                  data-testid={`first-run-action-${item.id}`}
                >
                  {item.actionLabel}
                </Link>
                {item.secondaryHref && item.secondaryActionLabel ? (
                  <Link
                    href={item.secondaryHref}
                    className="inline-flex min-h-11 items-center rounded-lg border border-slate-200 px-3.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    data-testid={`first-run-secondary-${item.id}`}
                  >
                    {item.secondaryActionLabel}
                  </Link>
                ) : null}
              </div>
            ) : (
              <span className="text-xs font-medium text-emerald-700">Done</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
