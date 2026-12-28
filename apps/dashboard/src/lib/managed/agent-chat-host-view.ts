/**
 * Client-safe host badge copy for Agent Chat (Track D2).
 * Keep Node/Effect imports out of this module — it is used from "use client" UI.
 */

export function formatAgentChatHostBadge(input: {
  readonly runnerKind?: "remote" | "local_fallback" | null;
  readonly hostLabel?: string | null;
}): string | null {
  const label = typeof input.hostLabel === "string" ? input.hostLabel.trim() : "";
  if (!label) return null;
  if (input.runnerKind === "local_fallback") {
    return `Local fallback · ${label}`;
  }
  if (input.runnerKind === "remote") {
    return `Computer · ${label}`;
  }
  return label;
}
