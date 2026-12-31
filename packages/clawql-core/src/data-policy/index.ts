/**
 * Document release policy. One decision function for console and gateway.
 * `not_chosen` acts like `local_only`. Missing or broken policy files fail closed.
 */

export type DocumentDataPolicy = {
  version: 1;
  documents: "not_chosen" | "cloud_allowed" | "local_only";
  allowedProviders: string[];
  changedBy: string;
  changedAt: string;
};

export type DocumentReleaseDestination =
  { kind: "org-computer" } | { kind: "third-party"; provider: string | null };

export type DocumentReleaseDecision =
  | { release: true }
  | {
      release: false;
      reason: "local_only" | "provider_not_allowed" | "restricted_label" | "unknown_label";
    };

/** Labels that always refuse a third-party release. */
export const RESTRICTED_DOCUMENT_LABELS = [
  "data:local-only",
  "secret",
  "confidential",
  "restricted",
] as const;

/**
 * Known IFC / provenance labels. A label outside this list (and outside the
 * known prefixes) refuses third-party release.
 */
export const KNOWN_DOCUMENT_LABELS = [
  "public",
  "clawql-tainted",
  "clawql-ingest",
  "clawql-console-upload",
  "source:untrusted",
  "source:untrusted-upload",
  "source:untrusted-web",
  "source:untrusted-email",
  "source:unknown",
  "source:document-tool",
  "heuristic:untrusted-instruction",
  "data:local-only",
  "secret",
  "confidential",
  "restricted",
] as const;

const KNOWN_LABEL_PREFIXES = ["source:clawql", "source:untrusted-"] as const;

export const DOCUMENT_UPLOAD_FOLDER = "uploads";
export const DOCUMENT_UPLOAD_LABEL = "source:untrusted-upload";
export const DOCUMENT_TOOL_LABEL = "source:document-tool";
export const DATA_LOCAL_ONLY_LABEL = "data:local-only";

export const LOCAL_ONLY_DOCUMENT_POLICY: DocumentDataPolicy = {
  version: 1,
  documents: "local_only",
  allowedProviders: [],
  changedBy: "",
  changedAt: "",
};

export const DOCUMENT_AI_PROVIDER_UNSET_MESSAGE =
  "Documents were withheld because this API key has no aiProvider. An admin must set aiProvider on the key.";

export const DOCUMENT_LOCAL_ONLY_MESSAGE =
  "Your company has not allowed cloud AI models to read documents, so this answer did not use them.";

type WithheldReason = Extract<DocumentReleaseDecision, { release: false }>["reason"];

const WITHHELD_MESSAGES: Readonly<Record<WithheldReason, string>> = {
  local_only: DOCUMENT_LOCAL_ONLY_MESSAGE,
  provider_not_allowed:
    "Documents were withheld because this key's AI provider is not one your company allows to read documents. An admin can allow it in Settings.",
  restricted_label:
    'Documents were withheld because they are marked "Keep on our computers only", so cloud AI models cannot read them.',
  unknown_label:
    "Documents were withheld because they carry a label Ontologiql does not recognize, so they are treated as restricted.",
};

/** Why a document was held back, in words a person can act on. */
export function documentWithheldMessage(reason: string): string {
  return WITHHELD_MESSAGES[reason as WithheldReason] ?? DOCUMENT_LOCAL_ONLY_MESSAGE;
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase();
}

export function isRestrictedDocumentLabel(label: string): boolean {
  const n = normalizeLabel(label);
  return (RESTRICTED_DOCUMENT_LABELS as readonly string[]).includes(n);
}

export function isKnownDocumentLabel(label: string): boolean {
  const n = normalizeLabel(label);
  if (!n) return true;
  if ((KNOWN_DOCUMENT_LABELS as readonly string[]).includes(n)) return true;
  return KNOWN_LABEL_PREFIXES.some((prefix) => n === prefix || n.startsWith(prefix));
}

export function isDocumentNote(input: {
  readonly path?: string | null;
  readonly labels?: readonly string[] | null;
  readonly madeByDocumentTools?: boolean;
}): boolean {
  if (input.madeByDocumentTools) return true;
  const labels = input.labels ?? [];
  for (const label of labels) {
    const n = normalizeLabel(label);
    if (n === DOCUMENT_UPLOAD_LABEL || n === DOCUMENT_TOOL_LABEL) return true;
  }
  const path = (input.path ?? "").replace(/\\/g, "/");
  if (!path) return false;
  return (
    path === DOCUMENT_UPLOAD_FOLDER ||
    path.startsWith(`${DOCUMENT_UPLOAD_FOLDER}/`) ||
    path.includes(`/${DOCUMENT_UPLOAD_FOLDER}/`) ||
    path.startsWith(`Memory/${DOCUMENT_UPLOAD_FOLDER}/`)
  );
}

export function destinationFromAiProvider(
  aiProvider: string | null | undefined
): DocumentReleaseDestination {
  const value = aiProvider?.trim().toLowerCase() ?? "";
  if (value === "local") return { kind: "org-computer" };
  if (!value) return { kind: "third-party", provider: null };
  return { kind: "third-party", provider: value };
}

export function policyAllowsCloudDocuments(policy: DocumentDataPolicy): boolean {
  return policy.documents === "cloud_allowed";
}

export function decideDocumentRelease(input: {
  policy: DocumentDataPolicy;
  labels: readonly string[];
  isDocument: boolean;
  destination: DocumentReleaseDestination;
}): DocumentReleaseDecision {
  if (input.destination.kind === "org-computer") {
    return { release: true };
  }

  for (const label of input.labels) {
    if (isRestrictedDocumentLabel(label)) {
      return { release: false, reason: "restricted_label" };
    }
  }
  for (const label of input.labels) {
    if (!isKnownDocumentLabel(label)) {
      return { release: false, reason: "unknown_label" };
    }
  }

  if (!input.isDocument) {
    return { release: true };
  }

  if (!policyAllowsCloudDocuments(input.policy)) {
    return { release: false, reason: "local_only" };
  }

  const provider = input.destination.provider?.trim().toLowerCase() ?? "";
  if (!provider) {
    return { release: false, reason: "provider_not_allowed" };
  }
  if (provider === "unknown") {
    return { release: false, reason: "provider_not_allowed" };
  }
  const allowed = input.policy.allowedProviders
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p && p !== "unknown");
  if (!allowed.includes(provider)) {
    return { release: false, reason: "provider_not_allowed" };
  }
  return { release: true };
}

/** Pull IFC labels and document markers out of note or prompt text. */
export function labelsFromNoteText(text: string): string[] {
  const labels = new Set<string>();
  const block = text.match(/ifc_labels:\s*(\[[^\]]*\]|"[^"]+"|[^\n]+)/i);
  if (block?.[1]) {
    const raw = block[1].trim();
    if (raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw.replace(/'/g, '"')) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.trim()) labels.add(item.trim());
          }
        }
      } catch {
        // Fall through to marker scan.
      }
    } else {
      labels.add(raw.replace(/^["']|["']$/g, ""));
    }
  }
  const lower = text.toLowerCase();
  for (const marker of [DOCUMENT_UPLOAD_LABEL, DOCUMENT_TOOL_LABEL, DATA_LOCAL_ONLY_LABEL]) {
    if (lower.includes(marker)) labels.add(marker);
  }
  return [...labels];
}

export function decideReleaseForText(input: {
  readonly text: string;
  readonly path?: string | null;
  readonly policy: DocumentDataPolicy;
  readonly destination: DocumentReleaseDestination;
}): DocumentReleaseDecision {
  const labels = labelsFromNoteText(input.text);
  return decideDocumentRelease({
    policy: input.policy,
    labels,
    isDocument: isDocumentNote({ path: input.path, labels }),
    destination: input.destination,
  });
}

export function threadUsedLocalOnlyDocumentText(input: {
  readonly texts: readonly string[];
  readonly policy: DocumentDataPolicy;
  readonly destination?: DocumentReleaseDestination;
}): boolean {
  const destination = input.destination ?? { kind: "third-party" as const, provider: null };
  for (const text of input.texts) {
    const labels = labelsFromNoteText(text);
    if (labels.some((label) => normalizeLabel(label) === DATA_LOCAL_ONLY_LABEL)) return true;
    const pathMatch = text.match(/Memory\/uploads\/[^\s"'`]+/i);
    const isDocument = isDocumentNote({ path: pathMatch?.[0], labels });
    if (!isDocument) continue;
    const decision = decideDocumentRelease({
      policy: input.policy,
      labels,
      isDocument: true,
      destination,
    });
    if (!decision.release) return true;
  }
  return false;
}

export function parseDocumentDataPolicy(raw: unknown): DocumentDataPolicy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.version !== 1) return null;
  const documents = row.documents;
  if (documents !== "not_chosen" && documents !== "cloud_allowed" && documents !== "local_only") {
    return null;
  }
  if (!Array.isArray(row.allowedProviders)) return null;
  const allowedProviders = row.allowedProviders.filter(
    (p): p is string => typeof p === "string" && !!p.trim()
  );
  if (allowedProviders.some((p) => p.trim().toLowerCase() === "unknown")) {
    return null;
  }
  if (typeof row.changedBy !== "string" || typeof row.changedAt !== "string") return null;
  return {
    version: 1,
    documents,
    allowedProviders,
    changedBy: row.changedBy,
    changedAt: row.changedAt,
  };
}
