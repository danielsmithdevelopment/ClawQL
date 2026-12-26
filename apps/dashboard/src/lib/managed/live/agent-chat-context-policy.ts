import type { DocumentReleaseDestination } from "clawql-core";

import type { BuildTurnContextInput } from "@/lib/managed/live/agent-chat-context.types";

export function documentReleaseDestination(input: BuildTurnContextInput): DocumentReleaseDestination {
  if (input.destination === "local-model") return { kind: "org-computer" };
  const provider = input.provider?.trim().toLowerCase() || null;
  if (input.destination === "runner-agent" && provider === "local") {
    return { kind: "org-computer" };
  }
  return { kind: "third-party", provider };
}

export function withheldCloudModelNotice(withheld: number): string | null {
  if (withheld <= 0) return null;
  if (withheld === 1) {
    return "1 note was not sent to this cloud model because of its label.";
  }
  return `${withheld} notes were not sent to this cloud model because of their labels.`;
}

export function untrustedIfcLabels(labels: readonly string[]): string[] {
  const out = new Set<string>();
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
    }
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