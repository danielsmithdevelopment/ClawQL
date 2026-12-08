import { describe, expect, it } from "vitest";
import { extractRecallIfcLabelsFromToolResult } from "./extract-recall-ifc-labels.js";

describe("extractRecallIfcLabelsFromToolResult (C19 BB3)", () => {
  it("reads sessionIfcLabels from memory_recall tool JSON", () => {
    const result = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            sessionIfcLabels: ["source:untrusted-web", "source:untrusted"],
            hits: [],
          }),
        },
      ],
    };
    expect(extractRecallIfcLabelsFromToolResult(result)).toEqual([
      "source:untrusted-web",
      "source:untrusted",
    ]);
  });

  it("falls back to hits[].meta.ifcLabels", () => {
    const result = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            hits: [{ meta: { ifcLabels: ["source:untrusted-email"] } }],
          }),
        },
      ],
    };
    expect(extractRecallIfcLabelsFromToolResult(result)).toEqual(["source:untrusted-email"]);
  });

  it("reads ifcLabels from read_around tool JSON", () => {
    const result = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            path: "Memory/x.md",
            ifcLabels: ["source:untrusted-web"],
            content: "section body",
          }),
        },
      ],
    };
    expect(extractRecallIfcLabelsFromToolResult(result)).toEqual(["source:untrusted-web"]);
  });

  it("returns empty on malformed results", () => {
    expect(extractRecallIfcLabelsFromToolResult(null)).toEqual([]);
    expect(extractRecallIfcLabelsFromToolResult({ content: [{ text: "not-json" }] })).toEqual([]);
  });
});
