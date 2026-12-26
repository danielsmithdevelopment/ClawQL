/**
 * Stamp IFC / taint labels onto a vault note's frontmatter after an edit.
 * C18: untrusted content stays labeled and can't silently become policy.
 */

import { Effect } from "effect";
import { parseFrontmatterBlock, type ParsedFrontmatter } from "../okf/frontmatter.js";
import { splitNoteHeader } from "../visibility/can-read-note.js";

export const CLAWQL_TAINTED_TAG = "clawql-tainted";

function normalizeNoteNewlines(markdown: string): string {
  return markdown
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

type NoteParts =
  | { readonly kind: "unreadable" }
  | { readonly kind: "none"; readonly body: string }
  | { readonly kind: "ok"; readonly frontmatter: string; readonly body: string };

function splitNoteForEdit(normalized: string): NoteParts {
  const header = splitNoteHeader(normalized);
  if (header.kind === "unreadable") return { kind: "unreadable" };
  if (header.kind === "none") return { kind: "none", body: normalized };
  const lines = normalized.split("\n");
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === "---") {
      close = i;
      break;
    }
  }
  return {
    kind: "ok",
    frontmatter: header.frontmatter,
    body: lines.slice(close + 1).join("\n"),
  };
}

function asTags(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((t): t is string => typeof t === "string" && !!t.trim());
  if (typeof v === "string" && v.trim()) return [v.trim()];
  return [];
}

/**
 * Read IFC labels stamped on a note (C18/C19 BB3). Same `asTags` rules as stamp.
 */
export function readIfcLabelsFromMarkdown(markdown: string): string[] {
  const parts = splitNoteForEdit(normalizeNoteNewlines(markdown));
  if (parts.kind !== "ok") return [];
  const parsed = parseFrontmatterBlock(parts.frontmatter);
  return asTags(parsed.ifc_labels);
}

export function readIfcLabelsFromMarkdownEffect(markdown: string): Effect.Effect<string[]> {
  return Effect.sync(() => readIfcLabelsFromMarkdown(markdown));
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function yamlStringArray(values: string[]): string {
  if (values.length === 0) return "[]";
  return `[${values.map((t) => yamlScalar(t)).join(", ")}]`;
}

/** True when a label marks untrusted provenance. */
export function isUntrustedIfcLabelEffect(label: string): Effect.Effect<boolean> {
  return Effect.sync(() => {
    const t = label.trim().toLowerCase();
    return t.includes("untrusted");
  });
}

function serializeFrontmatterMap(map: ParsedFrontmatter): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(map)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      const allStrings = value.every((v) => typeof v === "string");
      if (allStrings) {
        lines.push(`${key}: ${yamlStringArray(value as string[])}`);
        continue;
      }
      lines.push(`${key}: ${JSON.stringify(value)}`);
      continue;
    }
    if (value === null) {
      lines.push(`${key}: null`);
      continue;
    }
    if (typeof value === "boolean" || typeof value === "number") {
      lines.push(`${key}: ${value}`);
      continue;
    }
    if (typeof value === "object") {
      lines.push(`${key}:`);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        lines.push(`  ${k}: ${yamlScalar(String(v))}`);
      }
      continue;
    }
    lines.push(`${key}: ${yamlScalar(String(value))}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

function applyTaintTag(parsed: ParsedFrontmatter, mergedLabels: readonly string[]): void {
  const tainted = mergedLabels.some((lbl) => lbl.trim().toLowerCase().includes("untrusted"));
  if (!tainted) return;
  const tags = asTags(parsed.tags);
  if (!tags.includes(CLAWQL_TAINTED_TAG)) {
    parsed.tags = [...tags, CLAWQL_TAINTED_TAG];
  }
}

/**
 * Replace `ifc_labels` using the shared frontmatter parser (handles CRLF and multiline YAML).
 * Throws when the leading header is open but has no closing `---` (fail closed).
 */
export function replaceIfcLabelsOnMarkdown(markdown: string, labels: readonly string[]): string {
  const normalized = normalizeNoteNewlines(markdown);
  const parts = splitNoteForEdit(normalized);
  if (parts.kind === "unreadable") {
    throw new Error("note_frontmatter_unreadable");
  }
  const cleaned = [...new Set(labels.map((l) => l.trim()).filter(Boolean))];
  const parsed: ParsedFrontmatter =
    parts.kind === "ok"
      ? parseFrontmatterBlock(parts.frontmatter)
      : { title: "untitled", type: "context", clawql_okf: true };
  if (cleaned.length > 0) parsed.ifc_labels = cleaned;
  else delete parsed.ifc_labels;
  applyTaintTag(parsed, cleaned);
  const body = parts.kind === "ok" ? parts.body : parts.body;
  return `${serializeFrontmatterMap(parsed)}${body.replace(/^\n*/, "")}`;
}

/** Merge unique `tags` without regex frontmatter edits. */
export function mergeTagsOnMarkdown(markdown: string, addTags: readonly string[]): string {
  const normalized = normalizeNoteNewlines(markdown);
  const parts = splitNoteForEdit(normalized);
  if (parts.kind === "unreadable") {
    throw new Error("note_frontmatter_unreadable");
  }
  const parsed: ParsedFrontmatter =
    parts.kind === "ok"
      ? parseFrontmatterBlock(parts.frontmatter)
      : { title: "untitled", type: "context", clawql_okf: true };
  const tags = new Set([
    ...asTags(parsed.tags),
    ...addTags.map((t) => t.trim()).filter(Boolean),
  ]);
  parsed.tags = [...tags];
  const body = parts.kind === "ok" ? parts.body : parts.body;
  return `${serializeFrontmatterMap(parsed)}${body.replace(/^\n*/, "")}`;
}

/**
 * Merge IFC labels into frontmatter `ifc_labels` and optionally tag `clawql-tainted`.
 */
export function stampIfcLabelsOnMarkdownEffect(
  markdown: string,
  labels: readonly string[]
): Effect.Effect<string> {
  return Effect.gen(function* () {
    const cleaned = [...new Set(labels.map((l) => l.trim()).filter(Boolean))];
    if (cleaned.length === 0) return markdown;

    const normalized = normalizeNoteNewlines(markdown);
    const parts = splitNoteForEdit(normalized);
    if (parts.kind === "unreadable") return markdown;

    const parsed: ParsedFrontmatter =
      parts.kind === "ok"
        ? parseFrontmatterBlock(parts.frontmatter)
        : { title: "untitled", type: "context", clawql_okf: true };

    const existing = asTags(parsed.ifc_labels);
    const mergedLabels = [...new Set([...existing, ...cleaned])];
    parsed.ifc_labels = mergedLabels;

    let tainted = false;
    for (const lbl of mergedLabels) {
      if (yield* isUntrustedIfcLabelEffect(lbl)) {
        tainted = true;
        break;
      }
    }
    if (tainted) {
      applyTaintTag(parsed, mergedLabels);
    }

    const body = parts.kind === "ok" ? parts.body : parts.body;
    return `${serializeFrontmatterMap(parsed)}${body.replace(/^\n*/, "")}`;
  });
}

/** Promise façade. */
export async function stampIfcLabelsOnMarkdown(
  markdown: string,
  labels: readonly string[]
): Promise<string> {
  return Effect.runPromise(stampIfcLabelsOnMarkdownEffect(markdown, labels));
}
