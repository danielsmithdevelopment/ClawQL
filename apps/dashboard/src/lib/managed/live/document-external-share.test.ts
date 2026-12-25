import { describe, expect, it } from "vitest";

import { LOCAL_ONLY_DOCUMENT_POLICY } from "clawql-core/data-policy";

import { redactTextForExternalShare } from "./document-external-share";

describe("document external share redaction", () => {
  it("omits all text on a local-only thread", () => {
    const unique = "uniqDocWordT24bThreadLocal_8e21";
    const redacted = redactTextForExternalShare(unique, LOCAL_ONLY_DOCUMENT_POLICY, true);
    expect(redacted).not.toContain(unique);
    expect(redacted).toContain("local-only document text omitted");
  });

  it("omits withheld upload text for guest links and phone alerts", () => {
    const unique = "uniqDocWordT24bRedact_1f33";
    const redacted = redactTextForExternalShare(
      `Memory/uploads/contract.md source:untrusted-upload ${unique}`,
      LOCAL_ONLY_DOCUMENT_POLICY
    );
    expect(redacted).not.toContain(unique);
    expect(redacted).toContain("local-only document text omitted");
  });
});