import type { DocumentReleaseDestination } from "clawql-core";

import type { BuildTurnContextInput } from "@/lib/managed/live/agent-chat-context.types";

export function documentReleaseDestination(
  input: BuildTurnContextInput
): DocumentReleaseDestination {
  if (input.destination === "local-model") return { kind: "org-computer" };
  const provider = input.provider?.trim().toLowerCase() || null;
  if (input.destination === "runner-agent" && provider === "local") {
    return { kind: "org-computer" };
  }
  return { kind: "third-party", provider };
}

export function withheldTurnNotesNotice(
  withheld: number,
  destination: BuildTurnContextInput["destination"] = "cloud-model"
): string | null {
  if (withheld <= 0) return null;
  const target =
    destination === "runner-agent"
      ? "coding agent"
      : destination === "local-model"
        ? "local model"
        : "cloud model";
  if (withheld === 1) {
    return `1 note was not sent to this ${target} because of its label.`;
  }
  return `${withheld} notes were not sent to this ${target} because of their labels.`;
}

/**
 * Private notes are searched only when the person sending is the thread owner.
 * Any other caller (or legacy thread without an owner) searches company notes only.
 */
export function memoryRecallRequesterUserId(input: {
  readonly sessionOwnerUserId?: string | null;
  readonly actorUserId?: string | null;
}): string | null {
  const owner = input.sessionOwnerUserId?.trim() || "";
  const actor = input.actorUserId?.trim() || "";
  if (owner && actor && owner === actor) return owner;
  return null;
}

export function withheldCloudModelNotice(withheld: number): string | null {
  return withheldTurnNotesNotice(withheld, "cloud-model");
}

export function untrustedIfcLabels(labels: readonly string[]): string[] {
  const out = new Set<string>();
  let hasClawqlTainted = false;
  let hasUntrusted = false;
  for (const raw of labels) {
    const label = raw.trim().toLowerCase();
    if (!label) continue;
    if (
      label === "clawql-tainted" ||
      label === "source:untrusted" ||
      label === "source:untrusted-upload" ||
      label.startsWith("source:untrusted")
    ) {
      out.add(raw.trim());
      if (label === "clawql-tainted") hasClawqlTainted = true;
      if (label.includes("untrusted")) hasUntrusted = true;
    }
  }
  if (hasClawqlTainted && !hasUntrusted) {
    out.add("source:untrusted");
  }
  return [...out];
}

export function mergeTurnContextIntoUserText(
  userText: string,
  contextText: string | null | undefined
): string {
  const ctx = contextText?.trim();
  if (!ctx) return userText;
  return `${ctx}\n\n${userText}`;
}

export function applyTurnContextToMessages(
  messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[],
  turnContextText: string | null | undefined
): { role: "user" | "assistant"; content: string }[] {
  const ctx = turnContextText?.trim();
  if (!ctx) {
    return messages.map((row) => ({ role: row.role, content: row.content }));
  }
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  return messages.map((row, index) => ({
    role: row.role,
    content: index === lastUserIndex ? mergeTurnContextIntoUserText(row.content, ctx) : row.content,
  }));
}
