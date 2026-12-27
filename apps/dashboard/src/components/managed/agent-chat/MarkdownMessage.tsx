"use client";

import Link from "next/link";
import { memo, useMemo, type ReactNode } from "react";

import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@/components/ui/code-block";
import { parseMessageCitations } from "@/lib/managed/agent-chat-sources-view";
import type { ManagedAgentChatTurnSource } from "@/lib/managed/client";

type MarkdownBlock =
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | {
      readonly kind: "table";
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: "blockquote"; readonly text: string }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly text: string };

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/**
 * Lightweight, deterministic Markdown block parser for Agent Chat replies.
 * Handles fenced code blocks (including unclosed streaming blocks), GFM tables,
 * headings, lists, blockquotes, horizontal rules, and paragraphs without adding
 * heavy client bundle dependencies.
 */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([a-zA-Z0-9_+#.-]*)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const language = fenceMatch[2] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (current.trim().startsWith(fence[0]!.repeat(fence.length))) {
          i += 1;
          break;
        }
        codeLines.push(current);
        i += 1;
      }
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1] ?? "")
    ) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", text: quoteLines.join("\n") });
      continue;
    }

    const unorderedMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    if (unorderedMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = (lines[i] ?? "").match(/^\s*[-*+]\s+(.+)$/);
        if (!m) break;
        items.push(m[1]!);
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    const orderedMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (orderedMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = (lines[i] ?? "").match(/^\s*\d+\.\s+(.+)$/);
        if (!m) break;
        items.push(m[1]!);
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? "";
      const curTrim = cur.trim();
      if (!curTrim) break;
      if (
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^#{1,6}\s+/.test(curTrim) ||
        curTrim.startsWith(">") ||
        /^\s*[-*+]\s+/.test(cur) ||
        /^\s*\d+\.\s+/.test(cur) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        (cur.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1] ?? ""))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    blocks.push({ kind: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed.startsWith("/")) return !trimmed.startsWith("//");
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function renderInlineFormatting(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const tokenRe = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    if (match[1] !== undefined) {
      out.push(
        <code
          key={`${keyPrefix}-code-${idx}`}
          className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground"
        >
          {match[1]}
        </code>
      );
    } else if (match[2] !== undefined) {
      out.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold">
          {match[2]}
        </strong>
      );
    } else if (match[3] !== undefined) {
      out.push(<em key={`${keyPrefix}-i-${idx}`}>{match[3]}</em>);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4];
      const href = match[5];
      if (isSafeHref(href)) {
        const external = href.startsWith("http://") || href.startsWith("https://");
        out.push(
          <a
            key={`${keyPrefix}-a-${idx}`}
            href={href}
            target={external ? "_blank" : undefined}
            rel={external ? "noreferrer noopener" : undefined}
            className="text-sky-700 underline underline-offset-2 hover:opacity-80"
          >
            {label}
          </a>
        );
      } else {
        out.push(label);
      }
    }
    lastIndex = match.index + match[0].length;
    idx += 1;
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

function renderInlineWithCitations(
  text: string,
  sources: readonly ManagedAgentChatTurnSource[],
  keyPrefix: string
): ReactNode[] {
  const segments = parseMessageCitations(text, sources);
  return segments.map((segment, index) =>
    segment.kind === "citation" ? (
      <Link
        key={`${keyPrefix}-cite-${index}`}
        href={segment.href}
        title={segment.source.title}
        data-testid={`agent-chat-citation-${segment.source.n}`}
        className="mx-0.5 inline-flex items-center rounded bg-muted px-1 text-xs font-medium text-sky-700 hover:underline"
      >
        {segment.text}
      </Link>
    ) : (
      <span key={`${keyPrefix}-txt-${index}`}>
        {renderInlineFormatting(segment.text, `${keyPrefix}-${index}`)}
      </span>
    )
  );
}

export const MarkdownMessage = memo(function MarkdownMessage({
  messageId,
  text,
  sources,
}: {
  readonly messageId: string;
  readonly text: string;
  readonly sources: readonly ManagedAgentChatTurnSource[];
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);

  if (blocks.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2.5 text-sm leading-relaxed break-words [overflow-wrap:anywhere]">
      {blocks.map((block, index) => {
        const key = `${messageId}-blk-${index}`;
        if (block.kind === "code") {
          return (
            <CodeBlock key={key} size="sm" data-testid="agent-chat-code-block">
              <CodeBlockHeader>
                <CodeBlockTitle>{block.language || "code"}</CodeBlockTitle>
                <CodeBlockActions>
                  <CodeBlockCopyButton
                    value={block.code}
                    data-testid="agent-chat-code-copy"
                    aria-label="Copy code block"
                  />
                </CodeBlockActions>
              </CodeBlockHeader>
              <CodeBlockContent>{block.code}</CodeBlockContent>
            </CodeBlock>
          );
        }

        if (block.kind === "table") {
          return (
            <div
              key={key}
              className="max-w-full overflow-x-auto rounded-lg border border-border"
              data-testid="agent-chat-markdown-table"
            >
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-border bg-muted/60">
                  <tr>
                    {block.headers.map((header, cellIdx) => (
                      <th key={`${key}-h-${cellIdx}`} className="px-3 py-2 font-semibold">
                        {renderInlineWithCitations(header, sources, `${key}-h-${cellIdx}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {block.rows.map((row, rowIdx) => (
                    <tr key={`${key}-r-${rowIdx}`}>
                      {block.headers.map((_, cellIdx) => (
                        <td key={`${key}-r-${rowIdx}-c-${cellIdx}`} className="px-3 py-2 align-top">
                          {renderInlineWithCitations(
                            row[cellIdx] ?? "",
                            sources,
                            `${key}-r-${rowIdx}-c-${cellIdx}`
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        if (block.kind === "heading") {
          const headingClass =
            block.level <= 2
              ? "text-base font-semibold text-foreground"
              : "text-sm font-semibold text-foreground";
          return (
            <p key={key} role="heading" aria-level={Math.min(6, block.level + 2)} className={headingClass}>
              {renderInlineWithCitations(block.text, sources, key)}
            </p>
          );
        }

        if (block.kind === "hr") {
          return <hr key={key} className="border-border" />;
        }

        if (block.kind === "blockquote") {
          return (
            <blockquote
              key={key}
              className="border-l-2 border-border pl-3 whitespace-pre-wrap text-muted-foreground"
            >
              {renderInlineWithCitations(block.text, sources, key)}
            </blockquote>
          );
        }

        if (block.kind === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag
              key={key}
              className={
                block.ordered ? "list-decimal space-y-1 pl-5" : "list-disc space-y-1 pl-5"
              }
            >
              {block.items.map((item, itemIdx) => (
                <li key={`${key}-li-${itemIdx}`}>
                  {renderInlineWithCitations(item, sources, `${key}-li-${itemIdx}`)}
                </li>
              ))}
            </ListTag>
          );
        }

        return (
          <p key={key} className="whitespace-pre-wrap">
            {renderInlineWithCitations(block.text, sources, key)}
          </p>
        );
      })}
    </div>
  );
});
