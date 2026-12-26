import { DATA_LOCAL_ONLY_LABEL } from "clawql-core/data-policy";
import { describe, expect, it } from "vitest";

import {
  mergeTagsOnMarkdown,
  readIfcLabelsFromMarkdown,
  replaceIfcLabelsOnMarkdown,
} from "./ifc-note-labels.js";
import { noteAccessFromMarkdown } from "../visibility/can-read-note.js";

describe("replaceIfcLabelsOnMarkdown", () => {
  it("does not stack a second header on CRLF private notes", () => {
    const crlf =
      `---\r\nvisibility: "private"\r\nownerUserId: "user-a"\r\nifc_labels: ["source:untrusted-upload"]\r\n---\r\nSecret body\r\n`;
    const next = replaceIfcLabelsOnMarkdown(crlf, [
      "source:untrusted-upload",
      DATA_LOCAL_ONLY_LABEL,
    ]);
    expect(next.match(/^---/g)?.length).toBe(1);
    expect(noteAccessFromMarkdown(next).visibility).toBe("private");
    expect(readIfcLabelsFromMarkdown(next)).toContain(DATA_LOCAL_ONLY_LABEL);
    expect(next).toContain("Secret body");
  });

  it("parses multiline ifc_labels and removes data:local-only cleanly", () => {
    const multiline = `---
title: Contract
ifc_labels:
  - "source:untrusted-upload"
  - "data:local-only"
---
Body
`;
    const cleared = replaceIfcLabelsOnMarkdown(multiline, ["source:untrusted-upload"]);
    expect(readIfcLabelsFromMarkdown(cleared)).toEqual(["source:untrusted-upload"]);
    expect(cleared).not.toContain("data:local-only");
    expect(cleared).toContain("Body");
  });

  it("mergeTagsOnMarkdown preserves labels written on several lines", () => {
    const base = replaceIfcLabelsOnMarkdown(
      "---\ntitle: x\nifc_labels: [\"a\"]\n---\n",
      ["source:untrusted-upload", "source:untrusted"]
    );
    const tagged = mergeTagsOnMarkdown(base, ["clawql-ingest", "clawql-tainted"]);
    expect(tagged).toContain("clawql-ingest");
    expect(readIfcLabelsFromMarkdown(tagged)).toEqual([
      "source:untrusted-upload",
      "source:untrusted",
    ]);
  });
});