import { describe, expect, it } from "vitest";

import {
  decideDocumentRelease,
  destinationFromAiProvider,
  isDocumentNote,
  type DocumentDataPolicy,
} from "./index.js";

const cloudPolicy: DocumentDataPolicy = {
  version: 1,
  documents: "cloud_allowed",
  allowedProviders: ["anthropic"],
  changedBy: "admin",
  changedAt: "2026-12-23T00:00:00.000Z",
};

const localPolicy: DocumentDataPolicy = {
  ...cloudPolicy,
  documents: "local_only",
};

const notChosen: DocumentDataPolicy = {
  ...cloudPolicy,
  documents: "not_chosen",
};

describe("decideDocumentRelease", () => {
  it("releases every row to org-computer", () => {
    const rows = [
      { labels: ["data:local-only"], isDocument: true },
      { labels: ["secret"], isDocument: false },
      { labels: ["not-a-known-label"], isDocument: false },
      { labels: [], isDocument: true },
      { labels: [], isDocument: false },
    ];
    for (const row of rows) {
      expect(
        decideDocumentRelease({
          policy: localPolicy,
          labels: row.labels,
          isDocument: row.isDocument,
          destination: { kind: "org-computer" },
        })
      ).toEqual({ release: true });
    }
  });

  it("always refuses restricted labels for third-party", () => {
    for (const label of ["data:local-only", "secret", "confidential", "restricted"]) {
      expect(
        decideDocumentRelease({
          policy: cloudPolicy,
          labels: [label],
          isDocument: false,
          destination: { kind: "third-party", provider: "anthropic" },
        })
      ).toEqual({ release: false, reason: "restricted_label" });
    }
  });

  it("refuses unknown labels for third-party", () => {
    expect(
      decideDocumentRelease({
        policy: cloudPolicy,
        labels: ["mystery-label"],
        isDocument: false,
        destination: { kind: "third-party", provider: "anthropic" },
      })
    ).toEqual({ release: false, reason: "unknown_label" });
  });

  it("refuses documents when policy is not cloud_allowed", () => {
    for (const policy of [localPolicy, notChosen]) {
      expect(
        decideDocumentRelease({
          policy,
          labels: ["source:untrusted-upload"],
          isDocument: true,
          destination: { kind: "third-party", provider: "anthropic" },
        })
      ).toEqual({ release: false, reason: "local_only" });
    }
  });

  it("releases a document when cloud is allowed and the provider is listed", () => {
    expect(
      decideDocumentRelease({
        policy: cloudPolicy,
        labels: ["source:untrusted-upload"],
        isDocument: true,
        destination: { kind: "third-party", provider: "anthropic" },
      })
    ).toEqual({ release: true });
  });

  it("refuses a document when the provider is unknown or not listed", () => {
    expect(
      decideDocumentRelease({
        policy: cloudPolicy,
        labels: [],
        isDocument: true,
        destination: { kind: "third-party", provider: null },
      })
    ).toEqual({ release: false, reason: "provider_not_allowed" });
    expect(
      decideDocumentRelease({
        policy: cloudPolicy,
        labels: [],
        isDocument: true,
        destination: { kind: "third-party", provider: "openai" },
      })
    ).toEqual({ release: false, reason: "provider_not_allowed" });
  });

  it("releases an ordinary note that is not a document", () => {
    expect(
      decideDocumentRelease({
        policy: localPolicy,
        labels: ["source:untrusted-web"],
        isDocument: false,
        destination: { kind: "third-party", provider: null },
      })
    ).toEqual({ release: true });
  });
});

describe("document note detection and key destination", () => {
  it("treats uploads folder, upload label, and document-tool label as documents", () => {
    expect(isDocumentNote({ path: "Memory/uploads/contract.md", labels: [] })).toBe(true);
    expect(
      isDocumentNote({ path: "Memory/handbook.md", labels: ["source:untrusted-upload"] })
    ).toBe(true);
    expect(isDocumentNote({ path: "Memory/extract.md", labels: ["source:document-tool"] })).toBe(
      true
    );
    expect(isDocumentNote({ path: "Memory/handbook.md", labels: ["source:untrusted-web"] })).toBe(
      false
    );
  });

  it("maps aiProvider local, named, and unset without reading caller input", () => {
    expect(destinationFromAiProvider("local")).toEqual({ kind: "org-computer" });
    expect(destinationFromAiProvider("anthropic")).toEqual({
      kind: "third-party",
      provider: "anthropic",
    });
    expect(destinationFromAiProvider(undefined)).toEqual({
      kind: "third-party",
      provider: null,
    });
  });
});
