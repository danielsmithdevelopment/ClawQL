"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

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
  const [fetchError, setFetchError] = useState<string | null>(null);
  const missingLink = !token || !orgId;
  const error = missingLink ? "This page needs a guest link with a token." : fetchError;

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
          setFetchError(body.error || "Guest link is not valid");
          setView(null);
          return;
        }
        setView(body.view);
        setFetchError(null);
      })
      .catch(() => {
        if (!cancelled) setFetchError("Guest link is not valid");
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, token]);

  return (
    <div className="mx-auto flex min-h-dvh max-w-3xl flex-col gap-6 px-4 py-10">
      <div>
        <img
          src="/brand/clawql-wordmark-light.png"
          srcSet="/brand/clawql-wordmark-light.png 1x, /brand/clawql-wordmark-light@2x.png 2x"
          alt="Ontologiql"
          width={117}
          height={40}
          className="h-7 w-auto"
        />
        <h1 className="mt-3 text-2xl font-semibold text-slate-900">Guest thread view</h1>
        <p className="mt-2 text-sm text-slate-600">
          Read-only governance view of a thread and its recorded decisions. This link cannot
          send, approve, reject, or change the thread.
        </p>
      </div>

      {error ? (
        <p
          className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
          data-testid="agent-chat-guest-error"
        >
          {error}
        </p>
      ) : null}

      {view ? (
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
            <ol className="mt-2 flex flex-col gap-2" data-testid="agent-chat-guest-transcript">
              {view.messages.map((message) => (
                <li
                  key={message.id}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <p className="text-xs uppercase tracking-wide text-slate-500">{message.role}</p>
                  <p className="mt-1 whitespace-pre-wrap text-slate-800">{message.text}</p>
                </li>
              ))}
            </ol>
          </section>

          <section>
            <h2 className="text-sm font-medium text-slate-900">Recorded decisions</h2>
            {view.pendingDecision ? (
              <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                Waiting: {view.pendingDecision.prompt}
              </p>
            ) : null}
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
          </section>
        </div>
      ) : null}
    </div>
  );
}
