import { describe, expect, it } from "vitest";

import { parseMarkdownBlocks } from "@/components/managed/agent-chat/MarkdownMessage";
import {
  createInitialChatAutoScrollState,
  isNearBottom,
  reduceChatAutoScrollOnScroll,
  resumeChatAutoScroll,
  shouldAutoScrollOnStreamUpdate,
} from "@/lib/managed/chat-auto-scroll";

describe("T39 Agent Chat sticky-bottom auto-scroll", () => {
  it("follows the bottom while streaming when the user stays at the bottom", () => {
    let state = createInitialChatAutoScrollState(1000);
    expect(shouldAutoScrollOnStreamUpdate(state)).toBe(true);

    // Incoming streaming tokens grow scrollHeight from 1500 to 2500
    for (let h = 1500; h <= 2500; h += 100) {
      expect(shouldAutoScrollOnStreamUpdate(state)).toBe(true);
      state = reduceChatAutoScrollOnScroll(state, {
        scrollTop: h - 500,
        scrollHeight: h,
        clientHeight: 500,
      });
      expect(state.followingBottom).toBe(true);
    }
  });

  it("pauses auto-scroll immediately when the user scrolls up and never pulls them back down on new tokens", () => {
    let state = createInitialChatAutoScrollState(2000);
    state = reduceChatAutoScrollOnScroll(state, {
      scrollTop: 2000,
      scrollHeight: 2500,
      clientHeight: 500,
    });
    expect(state.followingBottom).toBe(true);

    // User scrolls up 300px while reading earlier messages
    state = reduceChatAutoScrollOnScroll(
      state,
      { scrollTop: 1700, scrollHeight: 2500, clientHeight: 500 },
      { userInitiated: true }
    );
    expect(state.followingBottom).toBe(false);
    expect(shouldAutoScrollOnStreamUpdate(state)).toBe(false);

    // 200 streaming token chunks arrive and grow scrollHeight from 2500 to 6500
    for (let chunk = 1; chunk <= 200; chunk += 1) {
      const scrollHeight = 2500 + chunk * 20;
      expect(shouldAutoScrollOnStreamUpdate(state)).toBe(false);
      // Scroll event fires with unchanged scrollTop while content grows
      state = reduceChatAutoScrollOnScroll(state, {
        scrollTop: 1700,
        scrollHeight,
        clientHeight: 500,
      });
      expect(state.followingBottom).toBe(false);
    }
  });

  it("pauses even on scrollbar-drag upward movement without wheel/touch events", () => {
    let state = createInitialChatAutoScrollState(1000);
    state = reduceChatAutoScrollOnScroll(state, {
      scrollTop: 800,
      scrollHeight: 1500,
      clientHeight: 500,
    });
    expect(state.followingBottom).toBe(false);
    expect(shouldAutoScrollOnStreamUpdate(state)).toBe(false);
  });

  it("resumes auto-scroll when the user scrolls back to the bottom or clicks Scroll to end", () => {
    let state = createInitialChatAutoScrollState(2000);
    state = reduceChatAutoScrollOnScroll(
      state,
      { scrollTop: 1200, scrollHeight: 2500, clientHeight: 500 },
      { userInitiated: true }
    );
    expect(state.followingBottom).toBe(false);

    // Returning within 24px of bottom re-engages sticky-bottom
    state = reduceChatAutoScrollOnScroll(state, {
      scrollTop: 1990,
      scrollHeight: 2500,
      clientHeight: 500,
    });
    expect(isNearBottom({ scrollTop: 1990, scrollHeight: 2500, clientHeight: 500 })).toBe(true);
    expect(state.followingBottom).toBe(true);

    // Explicit resume after scrolling away
    state = reduceChatAutoScrollOnScroll(
      state,
      { scrollTop: 500, scrollHeight: 2500, clientHeight: 500 },
      { userInitiated: true }
    );
    expect(state.followingBottom).toBe(false);
    state = resumeChatAutoScroll({ scrollTop: 500, scrollHeight: 2500, clientHeight: 500 });
    expect(state.followingBottom).toBe(true);
    expect(state.lastScrollTop).toBe(2000);
  });
});

describe("T39 Agent Chat Markdown, code blocks, tables, and 500-message smoothness", () => {
  it("parses headings, fenced code blocks, GFM tables, lists, blockquotes, and streaming code fences", () => {
    const markdown = [
      "## Summary",
      "",
      "Here is a table of results:",
      "",
      "| Metric | Value |",
      "| --- | --- |",
      "| Latency | 12 ms |",
      "| Status | **OK** |",
      "",
      "```ts",
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "```",
      "",
      "> Verified in staging.",
      "",
      "- Step one",
      "- Step two",
      "",
      "```bash",
      "echo streaming-unfinished",
    ].join("\n");

    const blocks = parseMarkdownBlocks(markdown);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "paragraph",
      "table",
      "code",
      "blockquote",
      "list",
      "code",
    ]);

    const table = blocks[2];
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      expect(table.headers).toEqual(["Metric", "Value"]);
      expect(table.rows).toEqual([
        ["Latency", "12 ms"],
        ["Status", "**OK**"],
      ]);
    }

    const streamingCode = blocks[6];
    expect(streamingCode?.kind).toBe("code");
    if (streamingCode?.kind === "code") {
      expect(streamingCode.language).toBe("bash");
      expect(streamingCode.code).toBe("echo streaming-unfinished");
    }
  });

  it("parses a 500-message thread quickly for smooth rendering", () => {
    const messages = Array.from({ length: 500 }, (_, i) =>
      [
        `### Turn ${i + 1}`,
        `Processed item **#${i + 1}** with \`ok\`.`,
        "",
        "```ts",
        `const turn = ${i + 1};`,
        "```",
      ].join("\n")
    );
    const start = performance.now();
    let totalBlocks = 0;
    for (const msg of messages) {
      totalBlocks += parseMarkdownBlocks(msg).length;
    }
    const elapsedMs = performance.now() - start;
    expect(totalBlocks).toBe(1500);
    expect(elapsedMs).toBeLessThan(250);
  });
});
