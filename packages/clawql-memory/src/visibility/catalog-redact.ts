/**
 * Shared catalogs (`index.md`, `log.md`) can name private notes. Strip those
 * lines for the current requester before ranking, listing, or export.
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { vaultPathReadable } from "./readable-paths.js";
import { canReadNoteMarkdown, requesterUserIdFromMcpContext } from "./can-read-note.js";
import { parseFrontmatterBlock } from "../okf/frontmatter.js";
import { splitNoteHeader } from "./can-read-note.js";

export function isSharedCatalogPath(rel: string): boolean {
  const b = basename(rel.replace(/\\/g, "/")).toLowerCase();
  return b === "index.md" || b === "log.md" || (b.startsWith("_index_") && b.endsWith(".md"));
}

const PATH_IN_LINE = /`((?:Memory\/)?[^`\n]+\.(?:md|cqk))`|\((Memory\/[^)\s]+\.(?:md|cqk))\)/g;
const CATALOG_JSON_RE = /<!--\s*clawql-catalog-json:(\[[\s\S]*?\])\s*-->/g;

export type HiddenNoteNeedle = {
  readonly path: string;
  readonly title: string;
  readonly slug: string;
  readonly sentences: readonly string[];
};

function titleFromMarkdown(rel: string, markdown: string): string {
  const header = splitNoteHeader(markdown);
  if (header.kind === "ok") {
    const title = parseFrontmatterBlock(header.frontmatter).title;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  for (const line of markdown.split(/\r?\n/)) {
    const t = line.trimStart();
    if (t.startsWith("# ")) {
      const title = t.slice(2).trim();
      if (title) return title;
    }
  }
  return basename(rel)
    .replace(/\.(md|cqk)$/i, "")
    .replace(/-/g, " ");
}

function sentencesFromMarkdown(markdown: string): string[] {
  const text = markdown
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const header = splitNoteHeader(text);
  let body = text;
  if (header.kind === "ok") {
    const lines = text.split("\n");
    let close = -1;
    for (let i = 1; i < lines.length; i++) {
      if ((lines[i] ?? "").trim() === "---") {
        close = i;
        break;
      }
    }
    body = close >= 0 ? lines.slice(close + 1).join("\n") : text;
  }
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= 12 && !line.startsWith("#") && line !== "---");
}

async function walkMarkdown(root: string, rel = ""): Promise<string[]> {
  const dir = rel ? join(root, rel) : root;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw cause;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await walkMarkdown(root, child)));
      continue;
    }
    if (entry.isFile() && /\.(md|cqk)$/i.test(entry.name)) out.push(child);
  }
  return out;
}

export async function listHiddenNotesForRequester(input: {
  readonly vault: string;
  readonly requesterUserId?: string | null;
}): Promise<HiddenNoteNeedle[]> {
  const requester =
    input.requesterUserId === undefined ? requesterUserIdFromMcpContext() : input.requesterUserId;
  const memoryRoot = join(input.vault, "Memory");
  const rels = await walkMarkdown(memoryRoot);
  const hidden: HiddenNoteNeedle[] = [];
  for (const rel of rels) {
    const path = `Memory/${rel}`.replace(/\\/g, "/");
    if (isSharedCatalogPath(path)) continue;
    let raw: string;
    try {
      raw = await readFile(join(memoryRoot, rel), "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw cause;
    }
    if (canReadNoteMarkdown(raw, requester)) continue;
    const title = titleFromMarkdown(path, raw);
    hidden.push({
      path,
      title,
      slug: basename(path).replace(/\.(md|cqk)$/i, ""),
      sentences: sentencesFromMarkdown(raw),
    });
  }
  return hidden;
}

function lineNamesHiddenNote(line: string, hidden: readonly HiddenNoteNeedle[]): boolean {
  for (const note of hidden) {
    if (note.path && line.includes(note.path)) return true;
    if (note.slug && (line.includes(`\`${note.slug}`) || line.includes(`/${note.slug}.`)))
      return true;
    if (note.title && (line.includes(`[[${note.title}]]`) || line.includes(note.title)))
      return true;
  }
  return false;
}

export function textContainsHiddenNote(text: string, hidden: readonly HiddenNoteNeedle[]): boolean {
  for (const note of hidden) {
    if (note.title && text.includes(note.title)) return true;
    if (note.path && text.includes(note.path)) return true;
    for (const sentence of note.sentences) {
      if (text.includes(sentence)) return true;
    }
  }
  return false;
}

export function redactHiddenNeedles(text: string, hidden: readonly HiddenNoteNeedle[]): string {
  let next = text;
  for (const note of hidden) {
    if (note.title) next = next.split(note.title).join("[private]");
    if (note.path) next = next.split(note.path).join("[private]");
    if (note.slug) next = next.split(note.slug).join("[private]");
    for (const sentence of note.sentences) {
      next = next.split(sentence).join("[private]");
    }
  }
  return next;
}

function rewriteCatalogMachineBlock(markdown: string, hidden: readonly HiddenNoteNeedle[]): string {
  const hiddenPaths = new Set(hidden.map((n) => n.path));
  const hiddenTitles = new Set(hidden.map((n) => n.title));
  return markdown.replace(CATALOG_JSON_RE, (_all, json: string) => {
    try {
      const parsed = JSON.parse(json) as unknown;
      if (!Array.isArray(parsed)) return "<!-- clawql-catalog-json:[] -->";
      const kept = parsed.filter((item) => {
        if (!item || typeof item !== "object") return false;
        const rel = String((item as { rel?: unknown }).rel ?? "")
          .trim()
          .replace(/\\/g, "/");
        const title = String((item as { title?: unknown }).title ?? "").trim();
        const path = rel.startsWith("Memory/") ? rel : `Memory/${rel}`;
        return !hiddenPaths.has(path) && !hiddenTitles.has(title);
      });
      return `<!-- clawql-catalog-json:${JSON.stringify(kept)} -->`;
    } catch {
      return "<!-- clawql-catalog-json:[] -->";
    }
  });
}

export async function redactCatalogMarkdownForRequester(input: {
  readonly vault: string;
  readonly markdown: string;
  readonly requesterUserId?: string | null;
}): Promise<string> {
  const requester =
    input.requesterUserId === undefined ? requesterUserIdFromMcpContext() : input.requesterUserId;
  const hidden = await listHiddenNotesForRequester({
    vault: input.vault,
    requesterUserId: requester,
  });
  const withoutMachine = rewriteCatalogMachineBlock(input.markdown, hidden);
  const lines = withoutMachine.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const paths = new Set<string>();
    for (const match of line.matchAll(PATH_IN_LINE)) {
      const raw = (match[1] || match[2] || "").replace(/\\/g, "/");
      if (!raw) continue;
      paths.add(raw.startsWith("Memory/") ? raw : `Memory/${raw}`);
    }
    let hide = lineNamesHiddenNote(line, hidden);
    if (!hide) {
      for (const path of paths) {
        const readable = await vaultPathReadable({
          vault: input.vault,
          path,
          requesterUserId: requester,
        });
        if (!readable) {
          hide = true;
          break;
        }
      }
    }
    if (!hide) out.push(line);
  }
  return out.join("\n");
}
