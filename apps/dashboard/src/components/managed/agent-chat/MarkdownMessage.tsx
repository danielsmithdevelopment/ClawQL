"use client";

import { PRODUCT_CLOUD_ORIGIN } from "clawql-core/product-identity";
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

export type MarkdownListItem = {
  readonly text: string;
  readonly children: readonly MarkdownBlock[];
};

export type MarkdownBlock =
  | { readonly kind: "code"; readonly language: string; readonly code: string }
  | {
      readonly kind: "table";
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly MarkdownListItem[];
    }
  | { readonly kind: "blockquote"; readonly text: string }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly text: string };

export type ResolvedMarkdownHref = {
  readonly href: string;
  readonly external: boolean;
  readonly domain: string | null;
};

const MAX_LIST_DEPTH = 8;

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

function countIndent(line: string): number {
  let indent = 0;
  for (const ch of line) {
    if (ch === " ") indent += 1;
    else if (ch === "\t") indent += 2;
    else break;
  }
  return indent;
}

function stripIndent(line: string, amount: number): string {
  let removed = 0;
  let index = 0;
  while (index < line.length && removed < amount) {
    const ch = line[index];
    if (ch === " ") {
      removed += 1;
      index += 1;
    } else if (ch === "\t") {
      removed += 2;
      index += 1;
    } else {
      break;
    }
  }
  return line.slice(index);
}

function dedentLines(lines: readonly string[]): string {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (!line.trim()) continue;
    minIndent = Math.min(minIndent, countIndent(line));
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) {
    return lines.join("\n");
  }
  return lines.map((line) => (line.trim() ? stripIndent(line, minIndent) : "")).join("\n");
}

type ListMarker = {
  readonly indent: number;
  readonly ordered: boolean;
  readonly start: number;
  readonly text: string;
};

function matchListMarker(line: string): ListMarker | null {
  const unordered = line.match(/^([ \t]*)[-*+][ \t]+(.+)$/);
  if (unordered) {
    return {
      indent: countIndent(unordered[1] ?? ""),
      ordered: false,
      start: 1,
      text: unordered[2]!,
    };
  }
  const ordered = line.match(/^([ \t]*)(\d+)\.[ \t]+(.+)$/);
  if (ordered) {
    const parsed = Number.parseInt(ordered[2]!, 10);
    return {
      indent: countIndent(ordered[1] ?? ""),
      ordered: true,
      start: Number.isFinite(parsed) && parsed >= 0 ? parsed : 1,
      text: ordered[3]!,
    };
  }
  return null;
}

function matchFenceStart(trimmed: string): { readonly char: string; readonly len: number; readonly language: string } | null {
  const m = trimmed.match(/^(`{3,}|~{3,})[ \t]*([a-zA-Z0-9_+#.-]*)[ \t]*$/);
  if (!m) return null;
  const fence = m[1]!;
  return {
    char: fence[0]!,
    len: fence.length,
    language: m[2] ?? "",
  };
}

/**
 * Lightweight, deterministic Markdown block parser for Agent Chat replies.
 * Handles fenced code blocks (including unclosed streaming blocks), GFM tables,
 * headings, ordered lists with preserved start numbers, nested lists and indented
 * continuation blocks, blockquotes, horizontal rules, and paragraphs without adding
 * heavy client bundle dependencies.
 */
export function parseMarkdownBlocks(text: string, depth = 0): MarkdownBlock[] {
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

    const fenceStart = matchFenceStart(trimmed);
    if (fenceStart) {
      const codeLines: string[] = [];
      const closingPrefix = fenceStart.char.repeat(fenceStart.len);
      i += 1;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (current.trim().startsWith(closingPrefix)) {
          i += 1;
          break;
        }
        codeLines.push(current);
        i += 1;
      }
      blocks.push({ kind: "code", language: fenceStart.language, code: codeLines.join("\n") });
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

    const headingMatch = trimmed.match(/^(#{1,6})[ \t]+(.+)$/);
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
        quoteLines.push((lines[i] ?? "").trim().replace(/^>[ \t]?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", text: quoteLines.join("\n") });
      continue;
    }

    const firstMarker = matchListMarker(line);
    if (firstMarker) {
      const baseIndent = firstMarker.indent;
      const ordered = firstMarker.ordered;
      const start = firstMarker.start;
      const items: MarkdownListItem[] = [];

      while (i < lines.length) {
        const curLine = lines[i] ?? "";
        const marker = matchListMarker(curLine);
        if (!marker || marker.ordered !== ordered || marker.indent !== baseIndent) {
          break;
        }
        i += 1;

        const childLines: string[] = [];
        let activeFence: { readonly char: string; readonly len: number } | null = null;

        while (i < lines.length) {
          const next = lines[i] ?? "";
          const nextTrim = next.trim();

          if (activeFence) {
            childLines.push(next);
            i += 1;
            if (nextTrim.startsWith(activeFence.char.repeat(activeFence.len))) {
              activeFence = null;
            }
            continue;
          }

          if (!nextTrim) {
            let lookahead = i + 1;
            while (lookahead < lines.length && !(lines[lookahead] ?? "").trim()) {
              lookahead += 1;
            }
            if (lookahead >= lines.length) {
              break;
            }
            const peek = lines[lookahead]!;
            if (countIndent(peek) > baseIndent) {
              childLines.push("");
              i += 1;
              continue;
            }
            const peekMarker = matchListMarker(peek);
            if (peekMarker && peekMarker.ordered === ordered && peekMarker.indent === baseIndent) {
              i = lookahead;
              break;
            }
            break;
          }

          if (countIndent(next) > baseIndent) {
            childLines.push(next);
            i += 1;
            const childFence = matchFenceStart(nextTrim);
            if (childFence) {
              activeFence = { char: childFence.char, len: childFence.len };
            }
            continue;
          }

          break;
        }

        const children =
          childLines.length > 0 && depth < MAX_LIST_DEPTH
            ? parseMarkdownBlocks(dedentLines(childLines), depth + 1)
            : [];
        items.push({ text: marker.text, children });
      }

      blocks.push({ kind: "list", ordered, start, items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? "";
      const curTrim = cur.trim();
      if (!curTrim) break;
      if (
        matchFenceStart(curTrim) ||
        /^#{1,6}[ \t]+/.test(curTrim) ||
        curTrim.startsWith(">") ||
        matchListMarker(cur) ||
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

function containsAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Resolves a Markdown link href safely against our own origin using the WHATWG URL
 * parser. Rejects backslashes (such as "/\\evil.com" or "\\\\evil.com"),
 * protocol-relative URLs ("//evil.com"), control characters, and non-http(s) schemes
 * (javascript:, data:, vbscript:, file:, etc.). Any relative URL that escapes our
 * origin after URL resolution is refused.
 */
export function resolveSafeMarkdownHref(
  href: string,
  appOrigin: string = PRODUCT_CLOUD_ORIGIN
): ResolvedMarkdownHref | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (containsAsciiControlChar(trimmed)) return null;
  if (trimmed.includes("\\")) return null;
  if (trimmed.startsWith("//")) return null;

  let baseUrl: URL;
  try {
    baseUrl = new URL(appOrigin);
  } catch {
    baseUrl = new URL("https://app.ontologiql.local");
  }

  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const isRelative =
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("?");

  if (!hasExplicitScheme && !isRelative) {
    return null;
  }

  let resolved: URL;
  try {
    resolved = hasExplicitScheme ? new URL(trimmed) : new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  if (resolved.protocol !== "https:" && resolved.protocol !== "http:") {
    return null;
  }

  if (isRelative) {
    if (resolved.origin !== baseUrl.origin) {
      return null;
    }
    return {
      href: trimmed,
      external: false,
      domain: null,
    };
  }

  const sameOrigin = resolved.origin.toLowerCase() === baseUrl.origin.toLowerCase();
  if (sameOrigin) {
    return {
      href: resolved.toString(),
      external: false,
      domain: null,
    };
  }

  const domain = resolved.hostname.toLowerCase();
  if (!domain) return null;

  return {
    href: resolved.toString(),
    external: true,
    domain,
  };
}

export function isSafeHref(href: string, appOrigin: string = PRODUCT_CLOUD_ORIGIN): boolean {
  return resolveSafeMarkdownHref(href, appOrigin) !== null;
}

function renderInlineFormatting(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const tokenRe = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\]\n]+)\]\(([^)\n]+)\)/g;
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
      const safe = resolveSafeMarkdownHref(match[5]);
      if (safe) {
        out.push(
          <a
            key={`${keyPrefix}-a-${idx}`}
            href={safe.href}
            target={safe.external ? "_blank" : undefined}
            rel={safe.external ? "noreferrer noopener" : undefined}
            title={safe.external && safe.domain ? `External link to ${safe.domain}` : undefined}
            data-external-domain={safe.external && safe.domain ? safe.domain : undefined}
            className="text-sky-700 underline underline-offset-2 hover:opacity-80"
          >
            {label}
            {safe.external && safe.domain ? (
              <span className="ml-1 inline-block text-xs font-normal text-muted-foreground no-underline">
                ({safe.domain})
              </span>
            ) : null}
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

function renderBlocks(
  blocks: readonly MarkdownBlock[],
  sources: readonly ManagedAgentChatTurnSource[],
  prefix: string
): ReactNode {
  return blocks.map((block, index) => {
    const key = `${prefix}-blk-${index}`;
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
        <p
          key={key}
          role="heading"
          aria-level={Math.min(6, block.level + 2)}
          className={headingClass}
        >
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
      if (block.ordered) {
        return (
          <ol
            key={key}
            start={block.start !== 1 ? block.start : undefined}
            className="list-decimal space-y-1.5 pl-5"
          >
            {block.items.map((item, itemIdx) => (
              <li key={`${key}-li-${itemIdx}`} className="space-y-1.5">
                <div>{renderInlineWithCitations(item.text, sources, `${key}-li-${itemIdx}`)}</div>
                {item.children.length > 0 ? (
                  <div className="space-y-1.5">
                    {renderBlocks(item.children, sources, `${key}-li-${itemIdx}`)}
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        );
      }

      return (
        <ul key={key} className="list-disc space-y-1.5 pl-5">
          {block.items.map((item, itemIdx) => (
            <li key={`${key}-li-${itemIdx}`} className="space-y-1.5">
              <div>{renderInlineWithCitations(item.text, sources, `${key}-li-${itemIdx}`)}</div>
              {item.children.length > 0 ? (
                <div className="space-y-1.5">
                  {renderBlocks(item.children, sources, `${key}-li-${itemIdx}`)}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      );
    }

    return (
      <p key={key} className="whitespace-pre-wrap">
        {renderInlineWithCitations(block.text, sources, key)}
      </p>
    );
  });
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
      {renderBlocks(blocks, sources, messageId)}
    </div>
  );
});
