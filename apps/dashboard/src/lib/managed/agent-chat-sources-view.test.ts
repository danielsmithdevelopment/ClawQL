import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  defaultSaveMemoryTitle,
  memorySourceHref,
  NOTES_GIVEN_TO_MODEL_LABEL,
  parseMessageCitations,
  parsePassageFromHash,
  sourcesToggleLabel,
} from "@/lib/managed/agent-chat-sources-view";

const dashboardSrc = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("agent-chat sources view (T15 step 5)", () => {
  const threeSources = [
    {
      n: 1,
      notePath: "Memory/acme-contract.md",
      title: "Acme contract",
      page: null,
      snippet: "s1",
    },
    { n: 2, notePath: "Memory/q2-plan.md", title: "Q2 plan", page: 2, snippet: "s2" },
    { n: 3, notePath: "Memory/pricing.md", title: "Pricing", page: null, snippet: "s3" },
  ] as const;

  it("links valid [1]..[3] citations and leaves out-of-range [4] as plain text", () => {
    const segments = parseMessageCitations(
      "Renewal is in [1], budget in [2] and [3], but [4] was not given.",
      threeSources
    );
    const citations = segments.filter((s) => s.kind === "citation");
    expect(citations.map((c) => c.text)).toEqual(["[1]", "[2]", "[3]"]);
    expect(citations[0]?.href).toBe("/memory?note=Memory%2Facme-contract.md");
    expect(citations[1]?.href).toBe("/memory?note=Memory%2Fq2-plan.md&page=2");

    // Passage lives strictly in the #passage= URL hash fragment (never ?passage= or &passage=).
    const withPassage = memorySourceHref({
      notePath: "Memory/q2-plan.md",
      page: 2,
      snippet: "Termination notice is 45 days…",
    });
    expect(withPassage).not.toContain("?passage=");
    expect(withPassage).not.toContain("&passage=");
    expect(withPassage).toContain("#passage=");
    expect(parsePassageFromHash(withPassage.slice(withPassage.indexOf("#")))).toBe(
      "Termination notice is 45 days"
    );

    const plainText = segments
      .filter((s) => s.kind === "text")
      .map((s) => s.text)
      .join("");
    expect(plainText).toContain("[4] was not given.");
  });

  it("keeps all markers as plain text when no sources were given", () => {
    const segments = parseMessageCitations("See [1] and [2].", []);
    expect(segments).toEqual([{ kind: "text", text: "See [1] and [2]." }]);
  });

  it("formats singular and plural note counts and labels sources honestly", () => {
    expect(sourcesToggleLabel(1)).toBe("Used 1 note");
    expect(sourcesToggleLabel(3)).toBe("Used 3 notes");
    expect(NOTES_GIVEN_TO_MODEL_LABEL).toBe("Notes given to the model");
    expect(memorySourceHref({ notePath: "Memory/a b.md", page: null })).toBe(
      "/memory?note=Memory%2Fa+b.md"
    );
    expect(defaultSaveMemoryTitle("# Summary heading\nBody", "Fallback")).toBe("Summary heading");
    expect(defaultSaveMemoryTitle("", "Thread title")).toBe("Thread title");
  });

  it("renders Notes given to the model, Memory toggle, and Save to memory controls in Agent Chat UI", () => {
    const widgets = readFileSync(
      join(dashboardSrc, "components/managed/agent-chat/widgets.tsx"),
      "utf8"
    );
    const markdown = readFileSync(
      join(dashboardSrc, "components/managed/agent-chat/MarkdownMessage.tsx"),
      "utf8"
    );
    const dialogs = readFileSync(
      join(dashboardSrc, "components/managed/agent-chat/AgentChatDialogs.tsx"),
      "utf8"
    );
    const list = readFileSync(
      join(dashboardSrc, "components/managed/agent-chat/AgentChatMessageList.tsx"),
      "utf8"
    );
    expect(widgets).toContain("NOTES_GIVEN_TO_MODEL_LABEL");
    expect(widgets).toContain("MarkdownMessage");
    expect(markdown).toContain("parseMessageCitations");
    expect(widgets).toContain("Save to memory");
    expect(dialogs).toContain("agent-chat-save-memory-dialog");
    expect(dialogs).toContain("Only me");
    expect(list).toContain("agent-chat-memory-toggle");
  });
});
