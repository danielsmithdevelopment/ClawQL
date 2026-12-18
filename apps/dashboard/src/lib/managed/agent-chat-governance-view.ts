/**
 * Client-safe governance helpers for Agent Chat (Track A).
 * No Node filesystem imports — safe for the browser bundle.
 */
import type { ManagedAgentChatActivity, ManagedAgentChatSession } from "@/lib/managed/client";

export type AgentChatGovernanceSummary = {
  readonly parked: number;
  readonly blocked: number;
  readonly flagged: number;
  readonly allowed: number;
};

export function governanceSummaryFromSession(
  session: Pick<ManagedAgentChatSession, "activity" | "pendingPermission" | "status">
): AgentChatGovernanceSummary {
  let parked = 0;
  let blocked = 0;
  let flagged = 0;
  let allowed = 0;
  for (const row of session.activity ?? []) {
    if (row.policyDecision?.outcome === "parked") parked += 1;
    else if (row.policyDecision?.outcome === "blocked") blocked += 1;
    else if (row.policyDecision?.outcome === "allowed") allowed += 1;
    if ((row.taintLabels?.length ?? 0) > 0) flagged += 1;
  }
  if (session.pendingPermission) parked += 1;
  if (session.status === "blocked" && blocked === 0) blocked += 1;
  return { parked, blocked, flagged, allowed };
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

export function taintSourceLabel(labels: readonly string[] | null | undefined): string | null {
  if (!labels || labels.length === 0) return null;
  const source = labels.find((label) => label.startsWith("source:"));
  return source ? source.slice("source:".length) : labels[0] ?? null;
}
