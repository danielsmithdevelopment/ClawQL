/**
 * Opaque note ids for admin lists, audit entries, and export skip lists.
 * File names can carry the title, so those surfaces must not return the path.
 */
import { createHash } from "node:crypto";

import { parseFrontmatterBlock } from "../okf/frontmatter.js";
import { splitNoteHeader } from "./can-read-note.js";

export function opaqueNoteId(markdown: string, relPath: string): string {
  const header = splitNoteHeader(markdown);
  if (header.kind === "ok") {
    const raw = parseFrontmatterBlock(header.frontmatter).noteId;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  const normalized = relPath.replace(/\\/g, "/");
  return `n_${createHash("sha256").update(normalized).digest("hex").slice(0, 24)}`;
}
