/**
 * read_around — expand a hit into the surrounding Markdown section (shared section IDs).
 * Used by vector/vault arms in pageindex-ab and as a general MCP tool.
 */

import { Context, Effect, Layer } from "effect";
import { readIfcLabelsFromMarkdown } from "../edit/ifc-note-labels.js";
import { memoryFromPromise } from "../effect/memory-effect-utils.js";
import { MemoryError } from "../effect/memory-errors.js";
import { assertSafeVaultMemoryRead } from "../vault/read-guard.js";
import { readVaultTextFileAtAbsolute } from "../vault/utils.js";
import { canReadNoteMarkdown, requesterUserIdFromMcpContext } from "../visibility/can-read-note.js";
import { markCurrentTurnIfPrivateNote } from "../visibility/private-thread.js";

export type DocSection = {
  /** Stable id: slug path (e.g. sec-protocols) or heading slug. */
  id: string;
  title: string;
  level: number;
  content: string;
  /** 0-based start offset in the source markdown. */
  startOffset: number;
};

export type SectionEvidenceMeta = {
  docTitle?: string;
  sectionIndex?: number;
  sectionCount?: number;
};

export type ReadAroundInput = {
  /** Vault-relative path or absolute path under the vault. */
  path?: string;
  /** Inline markdown when path is omitted (eval harness). */
  markdown?: string;
  /** Preferred section id from the shared Docling / heading map. */
  sectionId?: string;
  /** Substring or chunk text used to locate the enclosing section. */
  chunkText?: string;
  /** Soft cap on returned content characters (approx tokens×4). */
  tokenBudget?: number;
};

export type ReadAroundResult = {
  ok: boolean;
  path?: string;
  section_id?: string;
  title?: string;
  content?: string;
  truncated?: boolean;
  sections_available?: { id: string; title: string }[];
  /**
   * BB3: IFC labels from the note frontmatter when the body was read from a
   * vault path (or caller-supplied markdown). Gateway post-invoke accumulates
   * these into the session via `extraLabels`.
   */
  ifcLabels?: string[];
  /** Alias of {@link ifcLabels} for the same MCP wrap parser as memory_recall. */
  sessionIfcLabels?: string[];
  error?: string;
};

function slugify(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * TOC leader-dot lines and numbered list/procedure steps promoted to ATX.
 * Hard-candidate RFC conversion historically created these; skip so section IDs
 * stay on real headings (defense in depth for vault ingest too).
 */
export function isArtifactHeadingTitle(title: string): boolean {
  const t = title.trim();
  if (!t) return true;
  // TOC: "1 Introduction  . . . . . .  3" or dotted leaders
  if (/\.\s+\.\s+\./.test(t) || /\.{3,}/.test(t) || /…/.test(t)) return true;
  if (/\s{2,}\d+\s*$/.test(t) && t.includes(".")) return true;
  // Numbered list / procedure step mistaken for a section heading
  const m = /^(\d+(?:\.\d+)*)\s+(.+)$/.exec(t);
  if (m) {
    // Postal codes / page junk ("48155 Münster") — not real section numbers
    const top = Number.parseInt(m[1]!.split(".", 1)[0]!, 10);
    if (Number.isFinite(top) && top > 40) return true;
    const rest = m[2]!;
    if (/^(If|Verify|Create|The|A|An|When|For|Note|Ensure|Confirm|Check)\b/.test(rest)) {
      return true;
    }
  }
  return false;
}

/** Split ATX-heading Markdown into sections (H1–H6). Leading prose → sec-preamble. */
export function splitMarkdownSections(markdown: string): DocSection[] {
  const lines = markdown.split(/\r?\n/);
  const headingRe = /^(#{1,6})\s+(.+?)\s*$/;
  type Raw = { level: number; title: string; startLine: number; startOffset: number };
  const heads: Raw[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = headingRe.exec(line);
    if (m) {
      const title = m[2]!.trim();
      if (!isArtifactHeadingTitle(title)) {
        heads.push({
          level: m[1]!.length,
          title,
          startLine: i,
          startOffset: offset,
        });
      }
    }
    offset += line.length + 1;
  }

  const sections: DocSection[] = [];
  const usedIds = new Set<string>();

  function uniqueId(base: string): string {
    let id = base || "section";
    let n = 2;
    while (usedIds.has(id)) {
      id = `${base}-${n++}`;
    }
    usedIds.add(id);
    return id;
  }

  if (heads.length === 0) {
    return [
      {
        id: "sec-preamble",
        title: "(document)",
        level: 1,
        content: markdown,
        startOffset: 0,
      },
    ];
  }

  if (heads[0]!.startOffset > 0) {
    sections.push({
      id: uniqueId("sec-preamble"),
      title: "(preamble)",
      level: 1,
      content: markdown.slice(0, heads[0]!.startOffset).trimEnd(),
      startOffset: 0,
    });
  }

  for (let i = 0; i < heads.length; i++) {
    const h = heads[i]!;
    const end = i + 1 < heads.length ? heads[i + 1]!.startOffset : markdown.length;
    const body = markdown.slice(h.startOffset, end).trimEnd();
    const base = `sec-${slugify(h.title)}`;
    sections.push({
      id: uniqueId(base),
      title: h.title,
      level: h.level,
      content: body,
      startOffset: h.startOffset,
    });
  }
  return sections;
}

function truncateToBudget(text: string, tokenBudget: number): { text: string; truncated: boolean } {
  const maxChars = Math.max(64, tokenBudget * 4);
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars) + "\n…", truncated: true };
}

/**
 * Prefix retrieved section bodies so agents see identity metadata.
 * Code paths get `// file: …`; docs get doc title · §num · heading · ~pct%.
 */
export function formatSectionEvidence(
  section: Pick<DocSection, "id" | "title" | "content">,
  meta: SectionEvidenceMeta = {}
): string {
  const id = section.id || "";
  const title = section.title || "";
  const body = section.content || "";
  if (id.includes("/") || /\.(ts|js|tsx|jsx|py|go|rs)$/i.test(id)) {
    const line = `// file: ${id}`;
    return body.startsWith(line) ? body : `${line}\n${body}`;
  }
  const numMatch = title.match(/^(\d+(?:\.\d+)*)\b/);
  const secNum = numMatch?.[1] ?? "";
  let pct = "";
  if (
    typeof meta.sectionIndex === "number" &&
    typeof meta.sectionCount === "number" &&
    meta.sectionCount > 0
  ) {
    pct = String(Math.round((100 * (meta.sectionIndex + 0.5)) / meta.sectionCount));
  }
  const parts: string[] = [];
  if (meta.docTitle) parts.push(meta.docTitle);
  if (secNum) parts.push(`§${secNum}`);
  if (title) parts.push(title);
  else if (id) parts.push(id);
  if (pct) parts.push(`~${pct}% through document`);
  const header = parts.join(" · ");
  if (!header) return body;
  const prefix = `### ${header}`;
  return body.startsWith(prefix) ? body : `${prefix}\n\n${body}`;
}

export function selectSection(
  sections: DocSection[],
  input: Pick<ReadAroundInput, "sectionId" | "chunkText">
): DocSection | undefined {
  const sectionGiven = typeof input.sectionId === "string" && input.sectionId.length > 0;
  const chunkGiven = typeof input.chunkText === "string" && input.chunkText.length > 0;
  if (sectionGiven) {
    const exact = sections.find((s) => s.id === input.sectionId);
    if (exact) return exact;
    const byTitle = sections.find(
      (s) => slugify(s.title) === slugify(input.sectionId!) || s.id.endsWith(input.sectionId!)
    );
    if (byTitle) return byTitle;
  }
  if (chunkGiven) {
    const needle = input.chunkText!.trim().slice(0, 200);
    // Whitespace-only chunk text is a miss, not a match-all (`includes("")`).
    if (needle) {
      const hit = sections.find((s) => s.content.includes(needle));
      if (hit) return hit;
    }
  }
  // Path-only / markdown-only reads: return the first section so a guessed vault
  // path still yields content (and BB3 can carry that note's IFC labels).
  // A provided sectionId or chunkText that misses is section_not_found.
  if (!sectionGiven && !chunkGiven) return sections[0];
  return undefined;
}

export function readAroundFromMarkdown(markdown: string, input: ReadAroundInput): ReadAroundResult {
  const sections = splitMarkdownSections(markdown);
  const section = selectSection(sections, input);
  if (!section) {
    return {
      ok: false,
      error: "section_not_found",
      sections_available: sections.map((s) => ({ id: s.id, title: s.title })),
    };
  }
  const budget = input.tokenBudget ?? 1200;
  const docTitle = sections.find((s) => s.level === 1)?.title || "";
  const sectionIndex = sections.findIndex((s) => s.id === section.id);
  const headed = formatSectionEvidence(section, {
    docTitle,
    sectionIndex: sectionIndex >= 0 ? sectionIndex : undefined,
    sectionCount: sections.length,
  });
  const { text, truncated } = truncateToBudget(headed, budget);
  const ifcLabels = readIfcLabelsFromMarkdown(markdown);
  return {
    ok: true,
    section_id: section.id,
    title: section.title,
    content: text,
    truncated,
    sections_available: sections.map((s) => ({ id: s.id, title: s.title })),
    ...(ifcLabels.length > 0 ? { ifcLabels, sessionIfcLabels: ifcLabels } : {}),
  };
}

export function executeReadAroundEffect(
  vault: string | undefined,
  input: ReadAroundInput
): Effect.Effect<ReadAroundResult, MemoryError> {
  return Effect.gen(function* () {
    let markdown = input.markdown;
    if (!markdown && input.path) {
      if (!vault) {
        return {
          ok: false,
          error: "vault_not_configured",
        } satisfies ReadAroundResult;
      }
      // Audit 4.01 / U2 / P6: realpath-check, then O_NOFOLLOW read of that absolute path.
      const checked = yield* memoryFromPromise(() => assertSafeVaultMemoryRead(vault, input.path!));
      markdown = yield* memoryFromPromise(() =>
        readVaultTextFileAtAbsolute(vault, checked.absolutePath, {
          ino: checked.ino,
          dev: checked.dev,
        })
      );
      if (!canReadNoteMarkdown(markdown, requesterUserIdFromMcpContext())) {
        return {
          ok: false,
          error: "not_found",
          path: checked.relativePath,
        } satisfies ReadAroundResult;
      }
      yield* memoryFromPromise(() => markCurrentTurnIfPrivateNote({ vault, markdown: markdown! }));
      const result = yield* Effect.sync(() => readAroundFromMarkdown(markdown!, input));
      return { ...result, path: checked.relativePath };
    }
    if (!markdown) {
      return { ok: false, error: "path_or_markdown_required" } satisfies ReadAroundResult;
    }
    const result = yield* Effect.sync(() => readAroundFromMarkdown(markdown!, input));
    return { ...result, path: input.path };
  });
}

export class ReadAroundService extends Context.Service<
  ReadAroundService,
  {
    readonly readAround: (
      vault: string | undefined,
      input: ReadAroundInput
    ) => Effect.Effect<ReadAroundResult, MemoryError>;
  }
>()("clawql/ReadAroundService") {}

export function readAroundLiveLayer(): Layer.Layer<ReadAroundService> {
  return Layer.succeed(
    ReadAroundService,
    ReadAroundService.of({
      readAround: executeReadAroundEffect,
    })
  );
}
