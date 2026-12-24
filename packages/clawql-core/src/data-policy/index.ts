/**
 * Document release policy types. T24 fills in the full rule table.
 * Until then every third-party release is refused.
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

export function decideDocumentRelease(input: {
  policy: DocumentDataPolicy;
  labels: readonly string[];
  isDocument: boolean;
  destination: DocumentReleaseDestination;
}): DocumentReleaseDecision {
  if (input.destination.kind === "third-party") {
    return { release: false, reason: "local_only" };
  }
  return { release: true };
}
