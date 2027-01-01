"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";

import { notifyManagedReviewChanged } from "@/components/managed/ManagedSidebar";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
  type PageSource,
} from "@/components/managed/PageState";
import { StatusDot } from "@/components/managed/StatusDot";
import { TabBar } from "@/components/managed/TabBar";
import { Button } from "@/components/ui/button";
import {
  decideManagedAgentPermission,
  decideManagedReview,
  fetchManagedReview,
  type ManagedReviewDecision,
} from "@/lib/managed/client";
import { isHighTierPermissionPrompt } from "@/lib/managed/agent-chat-high-tier";
import {
  APPROVAL_POLICY_DETAIL,
  type ApprovalPolicyRow,
  type ReviewBlock,
  type ReviewChangeDetail,
  type ReviewItem,
  type ReviewKind,
} from "@/lib/managed/fixtures-ops";
import { NEEDS_YOU_EMPTY } from "@/lib/managed/home-model";
import { cn } from "@/lib/utils";

type Section = "queue" | "blocks" | "policies";
type Filter = "all" | ReviewKind;

export function ReviewPage() {
  const searchParams = useSearchParams();
  const deepLinkItem = searchParams.get("item")?.trim() || null;
  const [section, setSection] = useState<Section>("queue");
  const [filter, setFilter] = useState<Filter>("all");
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [blocks, setBlocks] = useState<ReviewBlock[]>([]);
  const [policies, setPolicies] = useState<ApprovalPolicyRow[]>([]);
  const [source, setSource] = useState<PageSource>("loading");
  const [selectedId, setSelectedId] = useState<string | null>(deepLinkItem);
  const [policyId, setPolicyId] = useState<string | null>(null);
  const [onlyMine, setOnlyMine] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const load = useCallback(() => {
    setSource("loading");
    setLoadError(null);
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedReview()
      .then((res) => {
        if (cancelled) return;
        const visible = res.items.filter(
          (item) => item.kind !== "skill" && item.kind !== "decision"
        );
        setItems(visible);
        setBlocks(res.blocks ?? []);
        setPolicies(res.policies ?? []);
        setSource(res.source);
        const fromLink =
          deepLinkItem && visible.some((i) => i.id === deepLinkItem) ? deepLinkItem : null;
        if (fromLink) setSelectedId(fromLink);
        else if (visible[0]) setSelectedId(visible[0].id);
        if (res.policies?.[0]) setPolicyId(res.policies[0].id);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setItems([]);
        setBlocks([]);
        setPolicies([]);
        setSource("failed");
        setLoadError(
          err instanceof Error
            ? err.message
            : "Could not load the review queue for this organization."
        );
      });
    return () => {
      cancelled = true;
    };
  }, [deepLinkItem, reloadTick]);

  const counts = useMemo(() => {
    const byKind = { change: 0, source: 0, decision: 0, skill: 0, permission: 0 };
    for (const i of items) byKind[i.kind] += 1;
    return byKind;
  }, [items]);

  const filtered = useMemo(
    () => items.filter((i) => filter === "all" || i.kind === filter),
    [filter, items]
  );
  const selected = filtered.find((i) => i.id === selectedId) ?? filtered[0] ?? items[0];

  const liftBlock = async (block: ReviewBlock) => {
    setBusyId(block.id);
    setActionError(null);
    setActionNote(null);
    try {
      await decideManagedReview({ id: block.id, kind: "change", decision: "unblock" });
      setBlocks((prev) => prev.filter((b) => b.id !== block.id));
      setActionNote("Block lifted. The agent can ask for this action again.");
    } catch (e: unknown) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const decide = async (decision: ManagedReviewDecision) => {
    if (!selected) return;
    if (selected.kind === "permission") {
      if (decision !== "approve" && decision !== "decline") {
        setActionError("Permission requests support allow once or reject.");
        return;
      }
      setBusyId(selected.id);
      setActionError(null);
      setActionNote(null);
      try {
        await decideManagedAgentPermission({
          permissionId: selected.id,
          decision: decision === "approve" ? "allow-once" : "reject-once",
          prompt: selected.title,
          argumentDigest: selected.argumentDigest,
        });
        setActionNote(decision === "approve" ? "Allowed once" : "Rejected");
        const refreshed = await fetchManagedReview();
        setItems(refreshed.items);
        setSelectedId(refreshed.items[0]?.id ?? null);
        notifyManagedReviewChanged();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Decision failed");
      } finally {
        setBusyId(null);
      }
      return;
    }
    if (selected.kind !== "change" && selected.kind !== "source") {
      return;
    }
    setBusyId(selected.id);
    setActionError(null);
    setActionNote(null);
    try {
      await decideManagedReview({
        id: selected.id,
        kind: selected.kind,
        decision,
      });
      const leaveInQueue = decision === "retry_with_key";
      if (decision === "decline_block") {
        const refreshed = await fetchManagedReview();
        setBlocks(refreshed.blocks ?? []);
      }
      if (!leaveInQueue) {
        setItems((prev) => prev.filter((i) => i.id !== selected.id));
      }
      const labels: Record<typeof decision, string> = {
        approve: "Approved",
        decline: "Denied once",
        decline_block: "Denied and blocked",
        unblock: "Block lifted",
        mark_applied: "Marked applied",
        mark_not_applied: "Marked not applied",
        retry_with_key: "Keyed retry authorized",
      };
      setActionNote(labels[decision]);
      notifyManagedReviewChanged();
    } catch (e: unknown) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <PageChrome
      crumbs={section === "policies" ? ["Review", "Approval policies"] : ["Review"]}
      title="Review"
      description={
        section === "policies"
          ? "The rules for what waits on a person. Agents can't edit or skip them, and every change is recorded."
          : "Everything waiting on a person: changes agents want to make, sources they propose, and permission requests."
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="review-data-source">
        Review source:{" "}
        {source === "loading"
          ? "…"
          : source === "failed"
            ? "not loaded"
            : source === "live"
              ? "Pending executions + org risk rules"
              : "Sample data"}
      </p>
      {loadError ? (
        <PageErrorState
          title="Could not load Review"
          detail={loadError}
          nextStep="Check your connection and try again, or sign in again if your session expired."
          onRetry={load}
          testId="review-load-error"
        />
      ) : null}
      <TabBar
        testIdPrefix="review-section"
        value={section}
        onChange={setSection}
        tabs={[
          { id: "queue", label: "Queue", count: source === "failed" ? undefined : items.length },
          { id: "blocks", label: "Blocked", count: blocks.length },
          { id: "policies", label: "Approval policies" },
        ]}
      />

      {section === "policies" ? (
        <ApprovalPoliciesPanel
          policies={policies}
          selectedId={policyId}
          onSelect={setPolicyId}
          source={source === "fixture" ? "fixture" : "live"}
        />
      ) : null}

      {section !== "policies" && actionError ? (
        <PageErrorState
          title="Could not record decision"
          detail={formatActionableError(actionError)}
          nextStep="Check your security key or connection and try again."
          onRetry={() => setActionError(null)}
        />
      ) : null}
      {section !== "policies" && actionNote ? (
        <p
          className="mb-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900"
          data-testid="review-action-note"
        >
          {actionNote}
        </p>
      ) : null}

      {section === "blocks" ? (
        <BlockedActionsPanel
          blocks={blocks}
          busyId={busyId}
          onLift={(block) => void liftBlock(block)}
        />
      ) : null}

      {section === "queue" ? (
        <>
          <TabBar
            testIdPrefix="review-tab"
            value={filter}
            onChange={setFilter}
            tabs={[
              { id: "all", label: "All", count: source === "failed" ? undefined : items.length },
              {
                id: "change",
                label: "Changes",
                count: source === "failed" ? undefined : counts.change,
              },
              {
                id: "source",
                label: "New sources",
                count: source === "failed" ? undefined : counts.source,
              },
              {
                id: "permission",
                label: "Permissions",
                count: source === "failed" ? undefined : counts.permission,
              },
            ]}
          />

          <label className="mb-4 inline-flex min-h-11 items-center gap-2 text-sm text-slate-600">
            <input
              type="checkbox"
              checked={onlyMine}
              onChange={(e) => setOnlyMine(e.target.checked)}
            />
            Only what I can approve
          </label>

          {source === "loading" ? (
            <PageLoadingState label="Loading review queue…" testId="review-loading" />
          ) : source === "failed" ? null : !selected ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
              <p className="text-sm font-medium text-slate-800" data-testid="review-empty">
                {NEEDS_YOU_EMPTY}
              </p>
              <p className="mt-1 text-sm text-slate-500">
                New pending changes and sources will show up here.
              </p>
              <div className="mt-4 flex justify-center">
                <Button type="button" variant="outline" onClick={() => setSection("policies")}>
                  See approval policies
                </Button>
              </div>
            </div>
          ) : (
            <div className="grid gap-4 lg:grid-cols-[minmax(16rem,20rem)_1fr]">
              <div>
                <ul className="space-y-2">
                  {filtered.map((item) => {
                    const active = item.id === selected.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedId(item.id);
                            setActionError(null);
                            setActionNote(null);
                          }}
                          data-testid={`review-item-${item.id}`}
                          className={cn(
                            "w-full rounded-xl border px-3 py-3 text-left transition-colors",
                            active
                              ? "border-amber-200 bg-amber-50/70"
                              : "border-slate-200 bg-white hover:border-slate-300"
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                              {item.kindLabel}
                            </span>
                            <span
                              className={cn(
                                "rounded-md px-1.5 py-0.5 text-[10px] font-semibold",
                                item.badgeTone === "ok" && "bg-emerald-100 text-emerald-800",
                                item.badgeTone === "warn" && "bg-amber-100 text-amber-800",
                                item.badgeTone === "danger" && "bg-rose-100 text-rose-800",
                                item.badgeTone === "neutral" && "bg-slate-200 text-slate-700"
                              )}
                            >
                              {item.badge}
                            </span>
                          </div>
                          <p className="mt-1 text-sm font-semibold text-slate-900">{item.title}</p>
                          <p className="mt-1 text-xs text-slate-500">{item.listMeta}</p>
                          <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-slate-600">
                            <StatusDot tone={item.statusTone} />
                            {item.statusLine}
                          </p>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-3 text-xs text-slate-500">
                  Decided requests move to the audit log.
                </p>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm shadow-slate-900/5">
                <ReviewDetail
                  item={selected}
                  source={source}
                  busy={busyId === selected.id}
                  onDecide={(d) => void decide(d)}
                />
              </div>
            </div>
          )}
        </>
      ) : null}
    </PageChrome>
  );
}

function ApprovalPoliciesPanel({
  policies,
  selectedId,
  onSelect,
  source,
}: {
  policies: ApprovalPolicyRow[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  source: "live" | "fixture";
}) {
  const selected = policies.find((p) => p.id === selectedId) ?? policies[0] ?? null;
  const detail =
    source === "fixture" && selected?.id === APPROVAL_POLICY_DETAIL.id
      ? APPROVAL_POLICY_DETAIL
      : null;

  if (policies.length === 0) {
    return (
      <p
        className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
        data-testid="review-policies-empty"
      >
        Could not read the approval rules. Reload the page to try again.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
        <table className="w-full min-w-[48rem] text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-3 font-medium">When</th>
              <th className="px-4 py-3 font-medium">Who approves</th>
              <th className="px-4 py-3 font-medium">Approvals</th>
              <th className="px-4 py-3 font-medium">Security key</th>
              <th className="px-4 py-3 font-medium">Waits up to</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {policies.map((row) => (
              <tr
                key={row.id}
                className={cn(
                  "cursor-pointer hover:bg-slate-50/80",
                  selected && row.id === selected.id && "bg-amber-50/50"
                )}
                onClick={() => onSelect(row.id)}
                data-testid={`policy-${row.id}`}
              >
                <td className="px-4 py-3">
                  {row.blocked ? (
                    <div>
                      <p className="font-medium text-slate-900">{row.when}</p>
                      <span className="mt-1 inline-block rounded-md bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800">
                        Always blocked
                      </span>
                      {row.blockedNote ? (
                        <p className="mt-1 max-w-md text-xs text-slate-500">{row.blockedNote}</p>
                      ) : null}
                    </div>
                  ) : (
                    <div>
                      <p className="font-medium text-slate-900">{row.when}</p>
                      {row.whenDetail ? (
                        <p className="text-xs text-slate-500">{row.whenDetail}</p>
                      ) : null}
                    </div>
                  )}
                </td>
                <td className="px-4 py-3 text-slate-700">{row.who}</td>
                <td className="px-4 py-3 text-slate-700">{row.approvals}</td>
                <td className="px-4 py-3 text-slate-700">{row.securityKey}</td>
                <td className="px-4 py-3 text-slate-700">{row.waits}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selected && !selected.blocked && detail ? (
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">{detail.title}</h2>
              <p className="mt-1 text-sm text-slate-500">{detail.lastChanged}</p>
            </div>
          </div>
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            {(
              [
                ["Applies to", detail.appliesTo, detail.appliesHelp],
                ["Who approves", detail.whoApproves, detail.whoHelp],
                ["Approvals needed", detail.approvalsNeeded, ""],
                ["Expires after", detail.expiresAfter, detail.expiresHelp],
              ] as const
            ).map(([label, value, help]) => (
              <div key={label} className="block text-sm font-medium text-slate-800">
                {label}
                <p className="mt-1.5 text-sm font-normal text-slate-700">{value}</p>
                {help ? <p className="mt-1 text-xs font-normal text-slate-500">{help}</p> : null}
              </div>
            ))}
          </div>
          <ul className="mt-5 space-y-3 text-sm">
            <li className="flex items-start justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2">
              <div>
                <p className="font-medium text-slate-900">Require a security key</p>
                <p className="text-xs text-slate-500">
                  A device-bound key, signing the exact change.
                </p>
              </div>
              <span className="rounded-full bg-slate-900 px-2 py-0.5 text-[11px] font-semibold text-white">
                On
              </span>
            </li>
            <li className="flex items-start justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2">
              <div>
                <p className="font-medium text-slate-900">The requester can&apos;t approve</p>
                <p className="text-xs text-slate-500">
                  Always on. It can&apos;t be turned off for any rule.
                </p>
              </div>
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                Locked on
              </span>
            </li>
            <li className="rounded-lg bg-slate-50 px-3 py-2">
              <p className="font-medium text-slate-900">Notify approvers</p>
              <p className="text-sm text-slate-700">{detail.notify}</p>
              <p className="text-xs text-slate-500">
                Each person also chooses how in their profile.
              </p>
            </li>
          </ul>
          <p className="mt-5 text-xs text-slate-500">These approval rules are read-only here.</p>
        </div>
      ) : null}
    </div>
  );
}

function BlockedActionsPanel({
  blocks,
  busyId,
  onLift,
}: {
  blocks: ReviewBlock[];
  busyId: string | null;
  onLift: (block: ReviewBlock) => void;
}) {
  if (blocks.length === 0) {
    return (
      <p
        className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center text-sm text-slate-500"
        data-testid="review-blocks-empty"
      >
        Nothing is blocked. “Deny and block” on a change adds it here.
      </p>
    );
  }
  return (
    <ul className="space-y-3">
      {blocks.map((block) => (
        <li
          key={block.id}
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm shadow-slate-900/5"
          data-testid={`review-block-${block.id}`}
        >
          <h2 className="text-lg font-semibold text-slate-900">{block.title}</h2>
          <p className="mt-1 text-sm text-slate-600">
            Refused in {block.covers} since {new Date(block.blockedAt).toLocaleString()}, with
            exactly these arguments. No new request reaches Review.
          </p>
          <LiveChangeDetail change={block.change} />
          <Button
            type="button"
            variant="outline"
            className="mt-4"
            disabled={busyId === block.id}
            onClick={() => onLift(block)}
            data-testid={`review-lift-block-${block.id}`}
          >
            {busyId === block.id ? "Working…" : "Lift block"}
          </Button>
        </li>
      ))}
    </ul>
  );
}

function LiveChangeDetail({ change }: { change: ReviewChangeDetail }) {
  return (
    <section className="mt-5" data-testid="review-change-detail">
      <h3 className="text-sm font-semibold text-slate-900">The exact call</h3>
      <dl className="mt-2 space-y-3 text-sm">
        <div>
          <dt className="text-xs text-slate-500">Tool</dt>
          <dd className="font-mono text-xs text-slate-900" data-testid="review-change-tool">
            {change.tool}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Risk</dt>
          <dd className="text-slate-700" data-testid="review-change-risk">
            {change.riskLevel}. {change.riskReason}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Arguments</dt>
          <dd>
            {change.argumentsJson === null ? (
              <p className="text-slate-700">Only an approver can see the arguments.</p>
            ) : (
              <pre
                tabIndex={0}
                aria-label="Arguments"
                className="mt-1 max-h-96 overflow-auto rounded-lg bg-slate-50 p-3 font-mono text-xs text-slate-900"
                data-testid="review-change-arguments"
              >
                {change.argumentsJson}
              </pre>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function ReviewDetail({
  item,
  source,
  busy,
  onDecide,
}: {
  item: ReviewItem;
  source: "live" | "fixture";
  busy: boolean;
  onDecide: (decision: ManagedReviewDecision) => void;
}) {
  if (item.kind === "permission") {
    return (
      <>
        <p className="text-xs font-medium text-slate-500">Coding-agent permission</p>
        <h2 className="text-lg font-semibold text-slate-900">{item.title}</h2>
        <p className="mt-2 text-sm text-slate-600">
          The coding agent is waiting. Allow once lets this action run. Reject refuses it. Approval
          is required for every session.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button
            type="button"
            disabled={busy}
            onClick={() => onDecide("approve")}
            data-testid="review-allow-once"
          >
            {busy
              ? "Working…"
              : isHighTierPermissionPrompt(item.title)
                ? "Allow once with passkey"
                : "Allow once"}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onDecide("decline")}
            data-testid="review-reject-permission"
          >
            Reject
          </Button>
        </div>
      </>
    );
  }

  if (item.kind === "skill") {
    return (
      <>
        <h2 className="text-lg font-semibold text-slate-900">{item.title}</h2>
        <p className="mt-2 text-sm text-slate-600">This page is not available</p>
      </>
    );
  }

  if (item.kind === "change") {
    return (
      <>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-slate-900">{item.title}</h2>
          <span
            className={cn(
              "rounded-md px-1.5 py-0.5 text-[10px] font-semibold",
              item.badgeTone === "danger" && "bg-rose-100 text-rose-800",
              item.badgeTone === "warn" && "bg-amber-100 text-amber-800",
              item.badgeTone === "neutral" && "bg-slate-100 text-slate-700",
              item.badgeTone === "ok" && "bg-emerald-100 text-emerald-800"
            )}
          >
            {item.badge}
          </span>
          <span
            className={cn(
              "rounded-md px-1.5 py-0.5 text-[10px] font-semibold",
              item.statusTone === "danger"
                ? "bg-rose-100 text-rose-800"
                : "bg-slate-100 text-slate-700"
            )}
          >
            {item.statusLine}
          </span>
        </div>
        <p className="mt-2 text-sm text-slate-600">
          {source === "live" ? (
            <>
              Pending execution <span className="font-mono text-sky-700">{item.id}</span>.{" "}
              {item.listMeta}.
            </>
          ) : (
            <>
              Requested by legal-ops agent in session{" "}
              <span className="font-mono text-slate-700">sess_7f2a91c4</span>, run by Priya Shah in
              Claude Code, 18 minutes ago.
            </>
          )}
        </p>
        {source === "fixture" ? (
          <section className="mt-5">
            <h3 className="text-sm font-semibold text-slate-900">The exact change</h3>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[20rem] text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr>
                    <th className="py-1 font-medium">Field</th>
                    <th className="py-1 font-medium">Now</th>
                    <th className="py-1 font-medium">After approval</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  <tr>
                    <td className="py-2">Contract</td>
                    <td className="py-2 font-mono text-xs">Northwind MSA ct_4471</td>
                    <td className="py-2 text-slate-400">—</td>
                  </tr>
                  <tr>
                    <td className="py-2">Annual value</td>
                    <td className="py-2">$48,500.00</td>
                    <td className="py-2 font-semibold text-slate-900">$52,000.00</td>
                  </tr>
                  <tr>
                    <td className="py-2">Effective</td>
                    <td className="py-2">Jan 1, 2026</td>
                    <td className="py-2 font-semibold text-slate-900">Nov 1, 2026</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="mt-2 font-mono text-[11px] text-slate-500">
              adjust_contract_value via crm.contracts · digest 4e7c…91ab
            </p>
          </section>
        ) : (
          <>
            {item.change ? <LiveChangeDetail change={item.change} /> : null}
            <section className="mt-5 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
              Approving lets the agent run exactly this call, once. “Deny once” refuses this
              request, and the agent may ask again.
              {item.change?.blockCovers
                ? ` “Deny and block” also refuses the same call in ${item.change.blockCovers}, without a new request here, until someone lifts the block.`
                : null}
            </section>
          </>
        )}
        {source === "fixture" ? (
          <section className="mt-5">
            <h3 className="text-sm font-semibold text-slate-900">Checks</h3>
            <ul className="mt-2 space-y-1.5 text-sm text-slate-600">
              <li className="flex gap-2">
                <StatusDot tone="ok" className="mt-1.5" /> Panguard: no known attack patterns
              </li>
              <li className="flex gap-2">
                <StatusDot tone="ok" className="mt-1.5" /> Information flow: internal data to CRM,
                allowed
              </li>
              <li className="flex gap-2">
                <StatusDot tone="warn" className="mt-1.5" /> Policy: 1 approver with a security key,
                never the requester
              </li>
            </ul>
          </section>
        ) : null}
        {item.changeStatus === "outcome_unknown" ? (
          <div className="mt-5 space-y-3">
            <p className="text-sm text-slate-600">
              Consumed more than 60s ago with no finalize. Do not silent-retry.
              {item.idempotencyKey ? (
                <>
                  {" "}
                  Key: <span className="font-mono text-xs text-sky-800">{item.idempotencyKey}</span>
                </>
              ) : null}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={busy}
                onClick={() => onDecide("mark_applied")}
                data-testid="review-mark-applied"
              >
                {busy ? "Working…" : "Mark applied"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => onDecide("mark_not_applied")}
                data-testid="review-mark-not-applied"
              >
                Mark not applied
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy || !item.idempotencyCapable}
                onClick={() => onDecide("retry_with_key")}
                data-testid="review-retry-with-key"
                title={
                  item.idempotencyCapable
                    ? "Authorize re-drive with Idempotency-Key"
                    : "Connector is not idempotency-capable"
                }
              >
                Retry with key
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-5 flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={busy}
              onClick={() => onDecide("approve")}
              data-testid="review-approve"
            >
              {busy ? "Working…" : "Approve with security key"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onDecide("decline")}
              data-testid="review-decline"
            >
              Deny once
            </Button>
            {item.change?.blockCovers ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => onDecide("decline_block")}
                data-testid="review-decline-block"
              >
                Deny and block
              </Button>
            ) : null}
          </div>
        )}
      </>
    );
  }

  if (item.kind === "decision") {
    return (
      <>
        <h2 className="text-lg font-semibold text-slate-900">{item.title}</h2>
        <p className="mt-2 text-sm text-slate-600">This page is not available</p>
      </>
    );
  }

  return (
    <>
      <h2 className="text-lg font-semibold text-slate-900">{item.title}</h2>
      <p className="mt-2 text-sm text-slate-600">
        {source === "live" ? (
          <>
            Source proposal <span className="font-mono text-sky-700">{item.id}</span>.{" "}
            {item.listMeta}.
          </>
        ) : (
          <>
            support-bot proposed adding Linear after a ticket needed fields Ontologiql can&apos;t
            reach yet. Spec scanned by Panguard with no known attack patterns.
          </>
        )}
      </p>
      <ul className="mt-4 space-y-1.5 text-sm text-slate-600">
        {source === "fixture" ? (
          <li className="flex gap-2">
            <StatusDot tone="ok" className="mt-1.5" /> Spec scanned — no known attack patterns
          </li>
        ) : null}
        <li className="flex gap-2">
          <StatusDot tone="ok" className="mt-1.5" /> Domain will be added to allowed outbound
          domains on approve
        </li>
        <li className="flex gap-2">
          <StatusDot tone="warn" className="mt-1.5" /> Needs a source approver with a security key
        </li>
      </ul>
      <div className="mt-5 flex flex-wrap gap-2">
        <Button
          type="button"
          disabled={busy}
          onClick={() => onDecide("approve")}
          data-testid="review-approve"
        >
          {busy ? "Working…" : "Approve with security key"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => onDecide("decline")}
          data-testid="review-decline"
        >
          Decline
        </Button>
      </div>
    </>
  );
}
