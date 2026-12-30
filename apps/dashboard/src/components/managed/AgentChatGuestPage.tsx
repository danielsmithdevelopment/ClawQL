"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

import {
  OfflineBanner,
  PageEmptyState,
  PageErrorState,
  PageLoadingState,
} from "@/components/managed/PageState";
import { MarkdownMessage } from "@/components/managed/agent-chat/MarkdownMessage";

type GuestMessage = {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly at: string;
};

type GuestDecision = {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly at: string;
  readonly outcome: string;
  readonly ruleId: string | null;
  readonly decidedBy: string | null;
};

type GuestView = {
  readonly scope: "read";
  readonly readOnly: true;
  readonly expiresAt: string;
  readonly title: string;
  readonly status: string;
  readonly providerLabel: string | null;
  readonly modelId: string | null;
  readonly messages: readonly GuestMessage[];
  readonly decisions: readonly GuestDecision[];
  readonly pendingDecision: { readonly prompt: string; readonly createdAt: string } | null;
};

export function AgentChatGuestPage() {
  const params = useSearchParams();
  const token = params.get("token")?.trim() ?? "";
  const orgId = params.get("org")?.trim() ?? "";
  const [view, setView] = useState<GuestView | null>(null);
  const [loading, setLoading] = useState(Boolean(token && orgId));
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const missingLink = !token || !orgId;
  const error = missingLink ? "This page needs a guest link with a token." : fetchError;

  const retry = useCallback(() => {
    if (!token || !orgId) return;
    setLoading(true);
    setFetchError(null);
    setReloadTick((n) => n + 1);
  }, [orgId, token]);

  useEffect(() => {
    if (!token || !orgId) return;
    let cancelled = false;
    const qs = new URLSearchParams({ org: orgId, token });
    void fetch(`/api/managed/agent-chat/guest?${qs.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      referrerPolicy: "no-referrer",
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as {
          view?: GuestView;
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok || !body.view) {
          setFetchError(body.error || "Guest link is not valid or has expired.");
          setView(null);
          return;
        }
        setView(body.view);
        setFetchError(null);
      })
      .catch(() => {
        if (!cancelled) setFetchError("Could not reach the server to open this guest link.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, reloadTick, token]);

  return (
    <div className="flex min-h-dvh flex-col overflow-x-hidden bg-[var(--cloud-canvas)] text-foreground">
      <OfflineBanner onRetry={retry} />
      <main
        id="main-content"
        className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 py-10"
      >
        <div>
          <img
            src="/brand/clawql-wordmark-light.png"
            srcSet="/brand/clawql-wordmark-light.png 1x, /brand/clawql-wordmark-light@2x.png 2x"
            alt="Ontologiql"
            width={426}
            height={105}
            className="managed-wordmark-light h-7 w-auto"
          />
          <img
            src="/brand/clawql-wordmark-dark.png"
            srcSet="/brand/clawql-wordmark-dark.png 1x, /brand/clawql-wordmark-dark@2x.png 2x"
            alt="Ontologiql"
            width={426}
            height={105}
            className="managed-wordmark-dark h-7 w-auto"
          />
          <h1 className="mt-3 text-2xl font-semibold text-slate-900">Guest thread view</h1>
          <p className="mt-2 text-sm text-slate-600">
            Read-only governance view of a thread and its recorded decisions. This link cannot send,
            approve, reject, or change the thread.
          </p>
        </div>

        {loading ? (
          <PageLoadingState label="Loading shared thread…" testId="agent-chat-guest-loading" />
        ) : null}

        {error ? (
          <PageErrorState
            title="Could not open guest thread"
            detail={error}
            nextStep="Ask the thread owner for a fresh read-only link, or check your connection and try again."
            onRetry={missingLink ? undefined : retry}
            testId="agent-chat-guest-error"
          />
        ) : null}

        {!loading && view ? (
          <div className="flex flex-col gap-6" data-testid="agent-chat-guest-view">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <p className="text-sm font-medium text-slate-900">{view.title}</p>
              <p className="mt-1 text-xs text-slate-600">
                {view.status}
                {view.providerLabel ? ` · ${view.providerLabel}` : ""}
                {view.modelId ? ` · ${view.modelId}` : ""}
                {` · expires ${view.expiresAt}`}
              </p>
            </div>

            <section>
              <h2 className="text-sm font-medium text-slate-900">Transcript</h2>
              {view.messages.length === 0 ? (
                <PageEmptyState
                  title="No messages yet"
                  description="Messages recorded in this thread will appear here."
                  className="mt-2"
                />
              ) : (
                <ol className="mt-2 flex flex-col gap-2" data-testid="agent-chat-guest-transcript">
                  {view.messages.map((message) => (
                    <li
                      key={message.id}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                    >
                      <p className="text-xs uppercase tracking-wide text-slate-500">
                        {message.role}
                      </p>
                      <div className="mt-1 text-slate-800">
                        <MarkdownMessage messageId={message.id} text={message.text} sources={[]} />
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            <section>
              <h2 className="text-sm font-medium text-slate-900">Recorded decisions</h2>
              {view.pendingDecision ? (
                <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  Waiting: {view.pendingDecision.prompt}
                </p>
              ) : null}
              {view.decisions.length === 0 ? (
                <PageEmptyState
                  title="No decisions recorded yet"
                  description="Approvals and policy decisions for this thread will appear here."
                  className="mt-2"
                />
              ) : (
                <ol className="mt-2 flex flex-col gap-2" data-testid="agent-chat-guest-decisions">
                  {view.decisions.map((decision) => (
                    <li
                      key={`${decision.id}-${decision.at}`}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                    >
                      <p className="font-medium text-slate-900">
                        {decision.title} · {decision.outcome}
                      </p>
                      <p className="mt-1 text-slate-700">{decision.detail}</p>
                      <p className="mt-1 text-xs text-slate-500">
                        {decision.at}
                        {decision.decidedBy ? ` · ${decision.decidedBy}` : ""}
                        {decision.ruleId ? ` · ${decision.ruleId}` : ""}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        ) : null}
      </main>
    </div>
  );
}
