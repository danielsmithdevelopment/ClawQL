import { describe, expect, it } from "vitest";

import { resolveArgsTemplate } from "./args-template.js";

describe("resolveArgsTemplate", () => {
  it("substitutes document_url from context", () => {
    const resolved = resolveArgsTemplate("${document_url}", {
      document_url: "https://files.example/idp/inbox/w2.pdf",
    });
    expect(resolved).toBe("https://files.example/idp/inbox/w2.pdf");
  });

  it("substitutes pdf_base64 and redact_list", () => {
    const resolved = resolveArgsTemplate(
      { fileInput: "${pdf_base64}", listOfText: "${redact_list}" },
      { pdf_base64: "JVBERi0x", redact_list: "SSN,EIN" }
    );
    expect(resolved).toEqual({ fileInput: "JVBERi0x", listOfText: "SSN,EIN" });
  });

  it("does not invent a Nextcloud WebDAV url for the default pipeline", () => {
    const resolved = resolveArgsTemplate("${document_url}", {
      document_path: "inbox/document.pdf",
    });
    expect(resolved).toBe("");
  });

  it("substitutes document_filename from document_path", () => {
    const resolved = resolveArgsTemplate("${document_filename}", {
      document_path: "inbox/doc_abc_1234-w2.pdf",
    });
    expect(resolved).toBe("doc_abc_1234-w2.pdf");
  });
});
