"use client";

import { useSyncExternalStore, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

function subscribeOnlineStatus(callback: () => void): () => void {
  window.addEventListener("online", callback);
  window.addEventListener("offline", callback);
  return () => {
    window.removeEventListener("online", callback);
    window.removeEventListener("offline", callback);
  };
}

function getOnlineSnapshot(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

/** Where a page's rows came from. `failed` means nothing is known, not that there are none. */
export type PageSource = "live" | "fixture" | "loading" | "failed";

/** Tracks browser online/offline connectivity using navigator.onLine and window events. */
export function useOnlineStatus(): boolean {
  return useSyncExternalStore(subscribeOnlineStatus, getOnlineSnapshot, () => true);
}

/**
 * Ensures any customer-facing error message explains both what happened and
 * what the user should do next.
 */
export function formatActionableError(
  whatHappened: string,
  cause?: unknown,
  nextStep = "Check your connection and try again."
): string {
  const detail =
    cause instanceof Error ? cause.message.trim() : typeof cause === "string" ? cause.trim() : "";
  const base = detail && detail !== whatHappened ? `${whatHappened} ${detail}` : whatHappened;
  const terminated = /[.!?]$/.test(base) ? base : `${base}.`;
  if (/try again|refresh|sign in|contact|check your|reconnect|go back/i.test(terminated)) {
    return terminated;
  }
  return `${terminated} ${nextStep}`;
}

export function OfflineBanner({
  onRetry,
  className,
}: {
  readonly onRetry?: () => void;
  readonly className?: string;
}) {
  const online = useOnlineStatus();
  if (online) return null;

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="managed-offline-banner"
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-950",
        className
      )}
    >
      <p>
        <strong className="font-semibold">You are offline.</strong> Changes cannot be saved until
        your connection returns. Check your network and try again.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="managed-offline-retry"
        onClick={() => {
          if (onRetry) {
            onRetry();
            return;
          }
          window.location.reload();
        }}
      >
        Try again
      </Button>
    </div>
  );
}

export function PageLoadingState({
  label = "Loading…",
  testId,
  className,
}: {
  readonly label?: string;
  readonly testId?: string;
  readonly className?: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      className={cn(
        "rounded-xl border border-slate-200 bg-white px-4 py-8 text-center shadow-sm",
        className
      )}
    >
      <div className="mx-auto mb-3 h-2 w-32 animate-pulse rounded-full bg-slate-200" aria-hidden />
      <p className="text-sm text-slate-600">{label}</p>
    </div>
  );
}

export function PageErrorState({
  title,
  detail,
  nextStep = "Check your connection and try again, or sign in again if your session expired.",
  onRetry,
  testId,
  className,
}: {
  readonly title: string;
  readonly detail?: string | null;
  readonly nextStep?: string;
  readonly onRetry?: () => void;
  readonly testId?: string;
  readonly className?: string;
}) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className={cn(
        "mb-4 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-950",
        className
      )}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-semibold">{title}</p>
        {detail ? <p className="text-rose-900">{detail}</p> : null}
        <p className="text-xs text-rose-800">{nextStep}</p>
      </div>
      {onRetry ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          data-testid={testId ? `${testId}-retry` : undefined}
        >
          Try again
        </Button>
      ) : null}
    </div>
  );
}

export function PageEmptyState({
  title,
  description,
  action,
  testId,
  className,
}: {
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
  readonly testId?: string;
  readonly className?: string;
}) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "rounded-xl border border-dashed border-slate-200 bg-white px-6 py-10 text-center",
        className
      )}
    >
      <p className="text-sm font-medium text-slate-900">{title}</p>
      {description ? <p className="mt-1 text-sm text-slate-600">{description}</p> : null}
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}
