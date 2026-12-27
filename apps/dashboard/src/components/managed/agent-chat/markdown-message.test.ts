import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  isSafeHref,
  MarkdownMessage,
  parseMarkdownBlocks,
  resolveSafeMarkdownHref,
} from "@/components/managed/agent-chat/MarkdownMessage";

describe("MarkdownMessage ordered lists, start numbering, and nested blocks", () => {
  it("preserves original start numbering when an ordered list is interrupted by a fenced code block", () => {
    const markdown = [
      "1. First step",
      "",
      "```ts",
      "const step = 1;",
      "```",
      "",
      "2. Second step",
      "3. Third step",
    ].join("\n");

    const blocks = parseMarkdownBlocks(markdown);
    expect(blocks.map((b) => b.kind)).toEqual(["list", "code", "list"]);

    const firstList = blocks[0];
    const secondList = blocks[2];
    expect(firstList?.kind).toBe("list");
    expect(secondList?.kind).toBe("list");
    if (firstList?.kind === "list" && secondList?.kind === "list") {
      expect(firstList.ordered).toBe(true);
      expect(firstList.start).toBe(1);
      expect(firstList.items.map((item) => item.text)).toEqual(["First step"]);

      expect(secondList.ordered).toBe(true);
      expect(secondList.start).toBe(2);
      expect(secondList.items.map((item) => item.text)).toEqual(["Second step", "Third step"]);
    }

    const html = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        messageId: "m-ordered-interrupt",
        text: markdown,
        sources: [],
      })
    );
    expect(html).toContain('<ol start="2"');
    expect(html).toContain("First step");
    expect(html).toContain("Second step");
    expect(html).toContain("Third step");
  });

  it("supports nested sub-lists and indented fenced code blocks inside ordered list items", () => {
    const markdown = [
      "1. Install and run",
      "   ```bash",
      "   ontologiql doctor",
      "   ```",
      "   - Verify local config",
      "   - Check connected computer",
      "2. Open Agent Chat",
      "   1. Pick a model",
      "   2. Send your prompt",
      "3. Review changes",
    ].join("\n");

    const blocks = parseMarkdownBlocks(markdown);
    expect(blocks).toHaveLength(1);
    const list = blocks[0];
    expect(list?.kind).toBe("list");
    if (list?.kind === "list") {
      expect(list.ordered).toBe(true);
      expect(list.start).toBe(1);
      expect(list.items.map((item) => item.text)).toEqual([
        "Install and run",
        "Open Agent Chat",
        "Review changes",
      ]);
      expect(list.items[0]?.children.map((c) => c.kind)).toEqual(["code", "list"]);
      expect(list.items[1]?.children.map((c) => c.kind)).toEqual(["list"]);
      const nestedOrdered = list.items[1]?.children[0];
      if (nestedOrdered?.kind === "list") {
        expect(nestedOrdered.ordered).toBe(true);
        expect(nestedOrdered.start).toBe(1);
        expect(nestedOrdered.items.map((i) => i.text)).toEqual([
          "Pick a model",
          "Send your prompt",
        ]);
      }
    }

    const html = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        messageId: "m-nested",
        text: markdown,
        sources: [],
      })
    );
    expect(html).toContain("<ol");
    expect(html).toContain("<ul");
    expect(html).toContain("ontologiql doctor");
    expect(html).toContain("Verify local config");
    expect(html).toContain("Pick a model");
    expect(html).toContain("Review changes");
  });

  it("keeps loose ordered list items in a single <ol> and respects non-1 nested starts", () => {
    const markdown = ["5. Fifth item", "", "6. Sixth item", "   3. Sub-third", "   4. Sub-fourth"].join(
      "\n"
    );
    const html = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        messageId: "m-loose",
        text: markdown,
        sources: [],
      })
    );
    expect(html).toContain('<ol start="5"');
    expect(html).toContain('<ol start="3"');
  });
});

describe("MarkdownMessage safe URL resolution and external domain display", () => {
  it("rejects backslash, protocol-relative, control-char, and script-scheme URLs", () => {
    const unsafeUrls = [
      "/\\evil.com",
      "/\\evil.com/phish",
      "\\\\evil.com",
      "//evil.com",
      "//evil.com/login",
      "/\t/evil.com",
      "/\n/evil.com",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "https:\\\\evil.com",
    ];

    for (const url of unsafeUrls) {
      expect(isSafeHref(url), `expected unsafe: ${url}`).toBe(false);
      expect(resolveSafeMarkdownHref(url), `expected null: ${url}`).toBeNull();
    }
  });

  it("allows safe internal relative paths without marking them external", () => {
    const resolved = resolveSafeMarkdownHref("/memory?note=abc#passage=hi");
    expect(resolved).toEqual({
      href: "/memory?note=abc#passage=hi",
      external: false,
      domain: null,
    });
    expect(isSafeHref("/settings")).toBe(true);
  });

  it("allows valid external http(s) URLs and displays their real resolved domain", () => {
    const resolved = resolveSafeMarkdownHref("https://example.com/docs");
    expect(resolved).toEqual({
      href: "https://example.com/docs",
      external: true,
      domain: "example.com",
    });

    const markdown = [
      "Bad relative: [click me](/\\evil.com)",
      "Bad protocol-relative: [click me 2](//evil.com)",
      "Bad script: [xss](javascript:alert(1))",
      "Misleading external: [ontologiql.com](https://evil.com/login)",
      "Valid external: [Read docs](https://example.com/docs)",
      "Valid internal: [Open memory](/memory)",
    ].join("\n\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        messageId: "m-links",
        text: markdown,
        sources: [],
      })
    );

    // Unsafe URLs must never become <a> links
    expect(html).not.toContain('href="/\\evil.com"');
    expect(html).not.toContain('href="//evil.com"');
    expect(html).not.toContain("javascript:alert(1)");

    // External links display their real resolved domain visibly and in title
    expect(html).toContain('href="https://evil.com/login"');
    expect(html).toContain('data-external-domain="evil.com"');
    expect(html).toContain("(evil.com)");
    expect(html).toContain('title="External link to evil.com"');

    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('data-external-domain="example.com"');
    expect(html).toContain("(example.com)");

    // Internal link stays clean without an external domain suffix
    expect(html).toContain('href="/memory"');
  });
});
