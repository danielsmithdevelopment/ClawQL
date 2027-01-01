"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
  type PageSource,
} from "@/components/managed/PageState";
import { StatusDot } from "@/components/managed/StatusDot";
import { Button } from "@/components/ui/button";
import {
  fetchManagedAudit,
  verifyManagedAuditChainNow,
  type ManagedAuditApiChain,
  type ManagedAuditApiEntry,
  type ManagedAuditApiIncident,
} from "@/lib/managed/client";
import { AUDIT_INCIDENT } from "@/lib/managed/fixtures-ops";
import { auditChainStatusCopy } from "@/lib/managed/home-model";
import {
  AUDIT_EXPORT_PARTS_HEADER,
  AUDIT_PAGE_TOOL_ENTRIES,
} from "@/lib/managed/live/audit-export-copy";
import { cn } from "@/lib/utils";

type View = "log" | "incident";

const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_RANGES = [
  { id: "all", label: "Any time", ms: null },
  { id: "day", label: "Last 24 hours", ms: DAY_MS },
  { id: "week", label: "Last 7 days", ms: 7 * DAY_MS },
  { id: "month", label: "Last 30 days", ms: 30 * DAY_MS },
] as const;
type TimeRange = (typeof TIME_RANGES)[number]["id"];

const actionName = (entry: ManagedAuditApiEntry) => entry.action.split(" ")[0] || entry.action;

function entryTime(entry: ManagedAuditApiEntry): string {
  if (!entry.writtenAt) return entry.time;
  return new Date(entry.writtenAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  });
}

const UNVERIFIED_CHAIN: ManagedAuditApiChain = {
  status: "unverified",
  verifiedAt: null,
  entries: 0,
  latestRoot: null,
  detail: "Chain verification has not run yet.",
};

async function saveExport(res: Response): Promise<void> {
  const blob = await res.blob();
  const disposition = res.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = match?.[1] ?? "clawql-audit-export.zip";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function AuditPage() {
  const searchParams = useSearchParams();
  const entryFromQuery = searchParams.get("entry")?.trim() || null;
  const [view, setView] = useState<View>("log");
  const [entries, setEntries] = useState<ManagedAuditApiEntry[]>([]);
  const [incident, setIncident] = useState<ManagedAuditApiIncident | null>(null);
  const [chain, setChain] = useState<ManagedAuditApiChain>(UNVERIFIED_CHAIN);
  const [source, setSource] = useState<PageSource>("loading");
  const [selectedId, setSelectedId] = useState<string | null>(entryFromQuery);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [olderToolEntries, setOlderToolEntries] = useState(0);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [actionFilter, setActionFilter] = useState("all");
  const [actorFilter, setActorFilter] = useState("all");
  const [timeRange, setTimeRange] = useState<TimeRange>("all");
  /** Set when the range is picked, so the list does not shift while someone reads it. */
  const [rangeStart, setRangeStart] = useState<number | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const loadAudit = useCallback(() => {
    setSource("loading");
    setLoadError(null);
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedAudit()
      .then((res) => {
        if (cancelled) return;
        setEntries([...res.entries]);
        setIncident(res.incident);
        setChain(res.chain ?? UNVERIFIED_CHAIN);
        setSource(res.source);
        setOlderToolEntries(res.olderToolEntries ?? 0);
        const preferred =
          entryFromQuery && res.entries.some((entry) => entry.id === entryFromQuery)
            ? entryFromQuery
            : (res.entries[0]?.id ?? null);
        setSelectedId(preferred);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setEntries([]);
        setIncident(null);
        setChain(UNVERIFIED_CHAIN);
        setSource("failed");
        setLoadError(
          formatActionableError(
            "Failed to load the audit feed.",
            err,
            "Check your connection and try again."
          )
        );
      });
    return () => {
      cancelled = true;
    };
  }, [entryFromQuery, reloadTick]);

  async function onVerifyChainNow() {
    if (verifying || source !== "live") return;
    setVerifying(true);
    setVerifyError(null);
    try {
      const res = await verifyManagedAuditChainNow();
      setChain(res.chain);
      if (res.source) setSource(res.source);
    } catch (err: unknown) {
      setVerifyError(err instanceof Error ? err.message : "Chain verification failed");
    } finally {
      setVerifying(false);
    }
  }

  async function onExportAuditChain() {
    if (exporting || source !== "live") return;
    setExporting(true);
    setExportMessage(null);
    try {
      let parts = 1;
      for (let part = 1; part <= parts; part += 1) {
        const res = await fetch(part === 1 ? "/org/audit/export" : `/org/audit/export?part=${part}`);
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
          const reason = body.detail ?? body.error ?? `Audit export refused (${res.status})`;
          setExportMessage(parts > 1 ? `Part ${part} of ${parts}: ${reason}` : reason);
          return;
        }
        if (part === 1) parts = Number(res.headers.get(AUDIT_EXPORT_PARTS_HEADER)) || 1;
        await saveExport(res);
        if (parts > 1) setExportMessage(`Downloaded part ${part} of ${parts}`);
      }
      setExportMessage(
        parts > 1 ? `Audit export downloaded in ${parts} parts` : "Audit export downloaded"
      );
    } catch (err: unknown) {
      setExportMessage(err instanceof Error ? err.message : "Audit export failed");
    } finally {
      setExporting(false);
    }
  }

  const actionOptions = useMemo(() => Array.from(new Set(entries.map(actionName))), [entries]);
  const actorOptions = useMemo(
    () => Array.from(new Set(entries.map((entry) => entry.actor))),
    [entries]
  );
  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (actionFilter !== "all" && actionName(entry) !== actionFilter) return false;
      if (actorFilter !== "all" && entry.actor !== actorFilter) return false;
      if (rangeStart !== null && entry.writtenAt && Date.parse(entry.writtenAt) < rangeStart) {
        return false;
      }
      if (q) {
        return `${entry.id} ${entry.actor} ${entry.action} ${entry.outcome} ${entryTime(entry)}`
          .toLowerCase()
          .includes(q);
      }
      return true;
    });
  }, [actionFilter, actorFilter, entries, query, rangeStart]);

  const selected = visibleEntries.find((e) => e.id === selectedId) ?? visibleEntries[0] ?? null;

  // Rich fixture incident UI only when the API says fixture (demo deploy).
  const showFixtureIncidentUi = source === "fixture" && incident != null;

  if (view === "incident" && showFixtureIncidentUi) {
    return (
      <PageChrome
        crumbs={["Audit"]}
        title="Audit"
        description="Every action through Ontologiql, written once and hash-chained so individual entry edits show up on verification."
        actions={
          <Button type="button" variant="outline" onClick={() => setView("log")}>
            View audit log
          </Button>
        }
      >
        <div
          className="mb-5 rounded-xl border border-rose-200 bg-rose-50/80 px-4 py-4 shadow-sm"
          data-testid="audit-incident"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex gap-3">
              <span className="mt-0.5 text-rose-700" aria-hidden>
                ⚠
              </span>
              <div>
                <h2 className="text-base font-semibold text-rose-950">Chain verification failed</h2>
                <p className="mt-1 text-sm text-rose-900">{AUDIT_INCIDENT.summary}</p>
              </div>
            </div>
          </div>
          <p className="mt-3 text-sm text-rose-950/90">{AUDIT_INCIDENT.explanation}</p>
        </div>

        <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900">What changed</h3>
            <p className="mt-1 text-sm text-slate-500">
              Compared with your offsite copy of the hourly roots, which no one at Ontologiql can
              write to.
            </p>
            <table className="mt-4 w-full text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-1 font-medium">Field</th>
                  <th className="py-1 font-medium">When written, per the proof</th>
                  <th className="py-1 font-medium">Stored now</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(
                  [
                    ["Time", AUDIT_INCIDENT.written.time, AUDIT_INCIDENT.stored.time],
                    ["Actor", AUDIT_INCIDENT.written.actor, AUDIT_INCIDENT.stored.actor],
                    ["Action", AUDIT_INCIDENT.written.action, AUDIT_INCIDENT.stored.action],
                    ["Outcome", AUDIT_INCIDENT.written.outcome, AUDIT_INCIDENT.stored.outcome],
                    ["Entry hash", AUDIT_INCIDENT.written.hash, AUDIT_INCIDENT.stored.hash],
                  ] as const
                ).map(([field, written, stored]) => (
                  <tr key={field} className={cn(field === "Outcome" && "bg-rose-50/70")}>
                    <td className="py-2 font-medium text-slate-800">{field}</td>
                    <td
                      className={cn(
                        "py-2",
                        field === "Outcome" ? "font-medium text-emerald-700" : "text-slate-700",
                        field === "Entry hash" && "font-mono text-xs"
                      )}
                    >
                      {written}
                    </td>
                    <td
                      className={cn(
                        "py-2",
                        field === "Outcome" ? "font-medium text-rose-700" : "text-slate-700",
                        field === "Entry hash" && "font-mono text-xs"
                      )}
                    >
                      {stored}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-3 text-sm text-slate-600">{AUDIT_INCIDENT.paymentNote}</p>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900">What still holds</h3>
            <ul className="mt-3 space-y-2 text-sm text-slate-700">
              {AUDIT_INCIDENT.stillHolds.map((item) => (
                <li key={item.text} className="flex gap-2">
                  <StatusDot tone={item.ok ? "ok" : "warn"} className="mt-1.5" />
                  {item.text}
                </li>
              ))}
            </ul>
          </section>
        </div>

        <section className="mt-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h3 className="text-sm font-semibold text-slate-900">What to do next</h3>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-slate-700">
            <li>Keep the evidence from this incident view.</li>
            <li>Find who had write access to log storage.</li>
            <li>Rotate the storage credentials with your storage provider.</li>
            <li>Restore needs two admins with security keys.</li>
            <li>Tell your auditors about this incident.</li>
          </ol>
        </section>
      </PageChrome>
    );
  }

  if (view === "incident" && incident) {
    return (
      <PageChrome
        crumbs={["Audit"]}
        title="Audit"
        description="Every action through Ontologiql, written once and hash-chained so individual entry edits show up on verification."
        actions={
          <Button type="button" variant="outline" onClick={() => setView("log")}>
            View audit log
          </Button>
        }
      >
        <div
          className="mb-5 rounded-xl border border-rose-200 bg-rose-50/80 px-4 py-4 shadow-sm"
          data-testid="audit-incident"
        >
          <h2 className="text-base font-semibold text-rose-950">Incident {incident.incidentId}</h2>
          <p className="mt-1 text-sm text-rose-900">{incident.summary}</p>
          <p className="mt-3 text-sm text-rose-950/90">{incident.explanation}</p>
          <p className="mt-2 text-sm text-slate-600">{incident.paymentNote}</p>
          <p className="mt-2 text-xs text-slate-500">
            Entry {incident.entryId} · found {incident.foundAt}
          </p>
        </div>
      </PageChrome>
    );
  }

  return (
    <PageChrome
      crumbs={["Audit"]}
      title="Audit"
      description="Every action through Ontologiql, written once and hash-chained so individual entry edits show up on verification."
      actions={
        <>
          {incident ? (
            <Button type="button" variant="outline" onClick={() => setView("incident")}>
              Open incident
            </Button>
          ) : null}
          {source === "fixture" ? (
            <DisabledAction
              reason="Demo fixture entries are not a verified hash chain."
              data-testid="audit-verify-chain-disabled"
            >
              Verify chain now
            </DisabledAction>
          ) : source === "live" ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={exporting}
                onClick={() => void onExportAuditChain()}
                data-testid="audit-export-chain"
              >
                {exporting ? "Exporting…" : "Export audit log"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={verifying}
                onClick={() => void onVerifyChainNow()}
                data-testid="audit-verify-chain"
              >
                {verifying ? "Verifying…" : "Verify chain now"}
              </Button>
            </>
          ) : null}
        </>
      }
    >
      {(() => {
        const copy = auditChainStatusCopy(chain);
        const border =
          copy.tone === "ok"
            ? "border-emerald-200 bg-emerald-50/70"
            : copy.tone === "danger"
              ? "border-rose-200 bg-rose-50/70"
              : "border-slate-200 bg-slate-50";
        const text =
          copy.tone === "ok"
            ? "text-emerald-950"
            : copy.tone === "danger"
              ? "text-rose-950"
              : "text-slate-800";
        return (
          <div
            className={cn(
              "mb-4 flex flex-wrap items-center gap-4 rounded-xl border px-4 py-3 text-sm shadow-sm",
              border
            )}
            data-testid={copy.showVerified ? "audit-verified" : "audit-live-status"}
          >
            <span className={cn("inline-flex items-center gap-2 font-medium", text)}>
              <StatusDot tone={copy.tone === "neutral" ? "ok" : copy.tone} /> {copy.label}
            </span>
            {source === "failed" ? null : (
              <span className="text-slate-600">Feed entries: {entries.length}</span>
            )}
            {chain.latestRoot ? (
              <span className="font-mono text-xs text-slate-500">
                Latest root: {chain.latestRoot}
              </span>
            ) : null}
            <span className="text-xs uppercase tracking-wide text-slate-500">
              source: {source === "loading" ? "…" : source === "failed" ? "not loaded" : source}
            </span>
            {incident ? (
              <button
                type="button"
                className="ml-auto inline-flex min-h-11 items-center font-medium text-sky-700 hover:underline"
                onClick={() => setView("incident")}
              >
                {source === "fixture" ? "Open sample incident" : "Open incident"}
              </button>
            ) : null}
          </div>
        );
      })()}

      {loadError ? (
        <PageErrorState
          title="Could not load Audit"
          detail={loadError}
          nextStep="Check your connection and try again, or sign in again if your session expired."
          onRetry={loadAudit}
          testId="audit-load-error"
        />
      ) : null}

      {verifyError ? (
        <PageErrorState
          title="Chain verification failed"
          detail={formatActionableError(verifyError)}
          nextStep="Check your connection and try verifying again."
          onRetry={() => void onVerifyChainNow()}
          testId="audit-verify-error"
        />
      ) : null}

      {exportMessage ? (
        <p className="mb-4 text-sm text-slate-700" data-testid="audit-export-message">
          {exportMessage}
        </p>
      ) : null}

      {olderToolEntries > 0 ? (
        <p className="mb-4 text-sm text-slate-600" data-testid="audit-older-tool-entries">
          The list has the newest {AUDIT_PAGE_TOOL_ENTRIES} tool calls.{" "}
          {olderToolEntries.toLocaleString()} older ones are in the audit log export.
        </p>
      ) : null}

      <div className="mb-4 flex flex-wrap gap-2">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search actions, actors, entry IDs"
          aria-label="Search audit actions, actors, and entry IDs"
          className="min-h-11 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm sm:min-w-[16rem]"
        />
        <select
          aria-label="Filter audit by action"
          value={actionFilter}
          onChange={(event) => setActionFilter(event.target.value)}
          className="min-h-11 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700"
        >
          <option value="all">All actions</option>
          {actionOptions.map((action) => (
            <option key={action} value={action}>
              {action}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter audit by actor"
          value={actorFilter}
          onChange={(event) => setActorFilter(event.target.value)}
          className="min-h-11 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700"
        >
          <option value="all">Anyone</option>
          {actorOptions.map((actor) => (
            <option key={actor} value={actor}>
              {actor}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter audit by time range"
          value={timeRange}
          onChange={(event) => {
            const picked = TIME_RANGES.find((range) => range.id === event.target.value);
            if (!picked) return;
            setTimeRange(picked.id);
            setRangeStart(picked.ms === null ? null : Date.now() - picked.ms);
          }}
          className="min-h-11 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700"
        >
          {TIME_RANGES.map((range) => (
            <option key={range.id} value={range.id}>
              {range.label}
            </option>
          ))}
        </select>
      </div>

      {source === "loading" ? (
        <PageLoadingState label="Loading audit log…" testId="audit-loading" />
      ) : (
        <div
          className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm focus-visible:outline-2 focus-visible:outline-sky-600"
          role="region"
          aria-label="Audit entries"
          tabIndex={0}
        >
          <table className="w-full min-w-[38rem] text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3 font-medium">Time</th>
                <th className="px-4 py-3 font-medium">Actor</th>
                <th className="px-4 py-3 font-medium">Action</th>
                <th className="px-4 py-3 font-medium">Outcome</th>
                <th className="px-4 py-3 font-medium">Entry</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visibleEntries.length === 0 && source !== "failed" ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-8 text-center text-sm text-slate-500"
                    data-testid="audit-empty"
                  >
                    {entries.length > 0
                      ? "No audit entries match your search."
                      : "No audit entries for this organization yet. The first ones appear when someone connects a service, creates a key, or invites a teammate."}
                  </td>
                </tr>
              ) : null}
              {visibleEntries.map((entry) => (
                <tr
                  key={entry.id}
                  data-testid="audit-row"
                  className={cn(
                    "cursor-pointer hover:bg-slate-50/80",
                    selected?.id === entry.id && "bg-amber-50/50"
                  )}
                  onClick={() => setSelectedId(entry.id)}
                >
                  <td className="px-4 py-3 whitespace-nowrap text-slate-600">{entryTime(entry)}</td>
                  <td className="px-4 py-3 text-slate-800">{entry.actor}</td>
                  <td className="px-4 py-3 text-slate-700">{entry.action}</td>
                  <td className="px-4 py-3">
                    <span className="inline-flex items-center gap-1.5">
                      <StatusDot tone={entry.tone} />
                      {entry.outcome}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-sky-700">{entry.id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selected ? (
        <div className="mt-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                {selected.action}, {selected.outcome.toLowerCase()}{" "}
                <span className="font-mono text-sm font-normal text-sky-700">{selected.id}</span>
              </h2>
              <p className="mt-1 text-sm text-slate-500">{entryTime(selected)}</p>
            </div>
          </div>
          <div className="mt-5 grid gap-6 sm:grid-cols-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Record</h3>
              <dl className="mt-2 space-y-2 text-sm text-slate-600">
                <div>
                  <dt className="text-xs text-slate-500">Actor</dt>
                  <dd>{selected.actor}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Action</dt>
                  <dd className="font-mono text-xs">{selected.action.split(" ")[0]}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Decision</dt>
                  <dd>{selected.outcome}</dd>
                </div>
              </dl>
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Integrity</h3>
              <p className="mt-2 text-sm text-slate-600">
                {source === "fixture"
                  ? "Demo fixture entries are not a verified hash chain."
                  : "Live feed entry. Status above is from a real hash-chain check of the org audit file (catches entry edits; not wholesale file rewrite)."}
              </p>
            </div>
          </div>
        </div>
      ) : null}
    </PageChrome>
  );
}
