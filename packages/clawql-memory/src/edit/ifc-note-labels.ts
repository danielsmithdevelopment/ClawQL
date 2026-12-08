/**
 * Stamp IFC / taint labels onto a vault note's frontmatter after an edit.
 * C18: untrusted content stays labeled and can't silently become policy.
 */

import { Effect } from "effect";
import {
  parseFrontmatterBlock,
  splitFrontmatter,
  type ParsedFrontmatter,
} from "../okf/frontmatter.js";

export const CLAWQL_TAINTED_TAG = "clawql-tainted";

function asTags(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((t): t is string => typeof t === "string" && !!t.trim());
  if (typeof v === "string" && v.trim()) return [v.trim()];
  return [];
}

/**
 * Read IFC labels stamped on a note (C18/C19 BB3). Same `asTags` rules as stamp.
 */
export function readIfcLabelsFromMarkdown(markdown: string): string[] {
  const { frontmatter } = splitFrontmatter(markdown);
  if (!frontmatter) return [];
  const parsed = parseFrontmatterBlock(frontmatter);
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

    const { frontmatter, body } = splitFrontmatter(markdown);
    const parsed: ParsedFrontmatter = frontmatter
      ? parseFrontmatterBlock(frontmatter)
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
      const tags = asTags(parsed.tags);
      if (!tags.includes(CLAWQL_TAINTED_TAG)) {
        parsed.tags = [...tags, CLAWQL_TAINTED_TAG];
      }
    }

    if (!frontmatter) {
      return `${serializeFrontmatterMap(parsed)}${body.replace(/^\n*/, "")}`;
    }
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
