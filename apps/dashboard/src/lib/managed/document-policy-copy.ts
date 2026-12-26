import type { DocumentDataPolicy } from "clawql-core/data-policy";

export const MANAGED_DOCUMENT_POLICY_PROVIDER_OPTIONS = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "google", label: "Google" },
  { id: "xai", label: "xAI" },
  { id: "cursor", label: "Cursor" },
  { id: "opencode", label: "OpenCode" },
  { id: "pi", label: "Pi" },
] as const;

const PROVIDER_LABEL: Record<string, string> = Object.fromEntries(
  MANAGED_DOCUMENT_POLICY_PROVIDER_OPTIONS.map((row) => [row.id, row.label])
);

export function managedDocumentPolicySummary(policy: DocumentDataPolicy): string {
  if (policy.documents === "not_chosen") {
    return "An admin has not chosen yet where documents may go. Until then, Ontologiql stores your documents and does not send them to any AI provider.";
  }
  if (policy.documents === "local_only") {
    return "Ontologiql stores your documents and does not send them to any AI provider.";
  }
  const names = policy.allowedProviders
    .map((id) => PROVIDER_LABEL[id.toLowerCase()] ?? id)
    .filter(Boolean);
  if (names.length === 0) {
    return "Cloud AI models are allowed, but no providers are selected yet.";
  }
  if (names.length === 1) {
    return `Ontologiql sends relevant parts of your documents to ${names[0]} when someone asks a question.`;
  }
  const tail = names.pop();
  return `Ontologiql sends relevant parts of your documents to ${names.join(", ")} and ${tail} when someone asks a question.`;
}

export function managedDocumentPolicyChangedLine(policy: DocumentDataPolicy): string | null {
  if (!policy.changedBy || !policy.changedAt) return null;
  const when = new Date(policy.changedAt);
  const whenLabel = Number.isFinite(when.getTime()) ? when.toLocaleString() : policy.changedAt;
  return `Set by ${policy.changedBy} on ${whenLabel}.`;
}