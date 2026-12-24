import { describe, expect, it } from "vitest";

import { decideDocumentRelease, type DocumentDataPolicy } from "./index.js";

const policy: DocumentDataPolicy = {
  version: 1,
  documents: "cloud_allowed",
  allowedProviders: ["anthropic"],
  changedBy: "admin",
  changedAt: "2026-12-23T00:00:00.000Z",
};

describe("decideDocumentRelease", () => {
  it("refuses every third-party release until T24 fills in the rules", () => {
    expect(
      decideDocumentRelease({
        policy,
        labels: [],
        isDocument: true,
        destination: { kind: "third-party", provider: "anthropic" },
      })
    ).toEqual({ release: false, reason: "local_only" });
  });

  it("still allows an org-computer destination", () => {
    expect(
      decideDocumentRelease({
        policy,
        labels: [],
        isDocument: true,
        destination: { kind: "org-computer" },
      })
    ).toEqual({ release: true });
  });
});
