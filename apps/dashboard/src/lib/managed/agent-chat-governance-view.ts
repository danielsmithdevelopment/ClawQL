/**
 * Client-safe governance helpers for Agent Chat (Track A).
 * No Node filesystem imports — safe for the browser bundle.
 *
 * Honesty: only label outcomes that something decided. Null policyDecision on
 * a tool row means Outside gateway — never invent "Allowed".
 * Blocked counts sealed activity rows only. Thread status is a separate signal.
 */
import type { ManagedAgentChatActivity, ManagedAgentChatSession } from "@/lib/managed/client";

export type AgentChatGovernanceSummary = {
  readonly parked: number;
  readonly blocked: number;
  readonly flagged: number;
  /** Person-approved / gateway-allowed rows only — never synthetic ACP defaults. */
  readonly allowed: number;
  /** Tool/status rows with no policyDecision (ACP outside the gateway). */
  readonly outsideGateway: number;
};

export function governanceSummaryFromSession(
  session: Pick<ManagedAgentChatSession, "activity" | "pendingPermission">
): AgentChatGovernanceSummary {
  let parked = 0;
  let blocked = 0;
  let flagged = 0;
  let allowed = 0;
  let outsideGateway = 0;
  for (const row of session.activity ?? []) {
    if (row.policyDecision?.outcome === "parked") parked += 1;
    else if (row.policyDecision?.outcome === "blocked") blocked += 1;
    else if (row.policyDecision?.outcome === "allowed") allowed += 1;
    else if (row.kind === "tool") outsideGateway += 1;
    if ((row.taintLabels?.length ?? 0) > 0) flagged += 1;
  }
  if (session.pendingPermission) parked += 1;
  return { parked, blocked, flagged, allowed, outsideGateway };
}

export function ruleHref(ruleId: string | null | undefined): string {
  if (!ruleId) return "/review";
  if (ruleId.includes("permission")) return "/review";
  return `/review?rule=${encodeURIComponent(ruleId)}`;
}

export function auditEntryHref(wormEntryId: string): string {
  return `/audit?entry=${encodeURIComponent(wormEntryId)}`;
}

export function policyBadgeLabel(
  decision: ManagedAgentChatActivity["policyDecision"]
): string | null {
  if (!decision) return null;
  if (decision.outcome === "allowed") return "Allowed";
  if (decision.outcome === "parked") return "Parked";
  return "Blocked";
}

/** True when labels came from the path-scrape heuristic, not gateway taint. */
export function taintLabelsAreHeuristic(labels: readonly string[] | null | undefined): boolean {
  return heuristicTaintLabel(labels) !== null;
}

/** The label itself, for example `heuristic:ignore-previous`. Null for gateway taint. */
export function heuristicTaintLabel(labels: readonly string[] | null | undefined): string | null {
  return labels?.find((label) => label.startsWith("heuristic:")) ?? null;
}

export function taintSourceLabel(labels: readonly string[] | null | undefined): string | null {
  if (!labels || labels.length === 0) return null;
  const source = labels.find((label) => label.startsWith("source:"));
  return source ? source.slice("source:".length) : (labels[0] ?? null);
}

export function taintAlertCopy(labels: readonly string[] | null | undefined): string | null {
  const source = taintSourceLabel(labels);
  if (!source) return null;
  if (taintLabelsAreHeuristic(labels)) {
    return `Heuristic check found instruction-like content (${source}) — not a gateway taint label`;
  }
  return `Untrusted content tried to instruct the agent (${source})`;
}
