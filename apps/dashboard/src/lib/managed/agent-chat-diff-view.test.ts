import { describe, expect, it } from "vitest";

import { changeStatusLabel, prepareDiffLines } from "./agent-chat-diff-view";

describe("agent chat diff view helpers", () => {
  it("keeps binary placeholders intact", () => {
    const lines = prepareDiffLines("Binary file added (contents omitted)", {
      layout: "unified",
      kind: "binary",
    });
    expect(lines).toEqual([
      { kind: "placeholder", text: "Binary file added (contents omitted)" },
    ]);
  });

  it("builds split rows from unified hunks", () => {
    const lines = prepareDiffLines("--- before\n+++ after\n-old\n+new\n", {
      layout: "split",
    });
    expect(lines.some((row) => row.left === "old" && row.right === "new")).toBe(true);
  });

  it("labels renames", () => {
    expect(changeStatusLabel("renamed", "a.ts")).toBe("renamed from a.ts");
  });
});
