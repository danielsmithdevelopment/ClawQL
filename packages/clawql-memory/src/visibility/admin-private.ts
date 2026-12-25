/**
 * Admin inventory of private items: count, size, owner. Never titles or bodies.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { noteAccessFromMarkdown } from "./can-read-note.js";

export type AdminPrivateNoteMeta = {
  readonly path: string;
  readonly sizeBytes: number;
  readonly ownerUserId: string | null;
};

async function walkMarkdown(root: string, rel = ""): Promise<string[]> {
  const dir = rel ? join(root, rel) : root;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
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

export async function listPrivateNoteMetaForAdmin(input: {
  readonly memoryRoot: string;
  readonly ownerUserId?: string | null;
}): Promise<AdminPrivateNoteMeta[]> {
  const rels = await walkMarkdown(input.memoryRoot);
  const ownerFilter = input.ownerUserId?.trim() || "";
  const out: AdminPrivateNoteMeta[] = [];
  for (const rel of rels) {
    const abs = join(input.memoryRoot, rel);
    let raw: string;
    try {
      raw = await readFile(abs, "utf8");
    } catch {
      continue;
    }
    const access = noteAccessFromMarkdown(raw);
    const hidden = access.visibility === "private" || access.visibility === "unreadable";
    if (!hidden) continue;
    if (ownerFilter && access.ownerUserId !== ownerFilter) continue;
    const st = await stat(abs);
    out.push({
      path: `Memory/${rel}`.replace(/\\/g, "/"),
      sizeBytes: st.size,
      ownerUserId: access.ownerUserId ?? null,
    });
  }
  return out;
}
