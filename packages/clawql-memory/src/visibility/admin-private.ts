/**
 * Admin inventory of private items: count, size, owner. Never titles or bodies.
 * The list returns an opaque id. File names can carry the title.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { noteAccessFromMarkdown } from "./can-read-note.js";
import { opaqueNoteId } from "./note-id.js";

export type AdminPrivateNoteMeta = {
  readonly id: string;
  readonly sizeBytes: number;
  readonly ownerUserId: string | null;
};

export type AdminPrivateNoteRecord = AdminPrivateNoteMeta & {
  /** Internal only — never returned to admins or written to audit. */
  readonly path: string;
};

function isMissing(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function walkMarkdown(root: string, rel = ""): Promise<string[]> {
  const dir = rel ? join(root, rel) : root;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (cause) {
    if (!rel && isMissing(cause)) return [];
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

export async function listPrivateNoteRecordsForAdmin(input: {
  readonly memoryRoot: string;
  readonly ownerUserId?: string | null;
}): Promise<AdminPrivateNoteRecord[]> {
  const rels = await walkMarkdown(input.memoryRoot);
  const ownerFilter = input.ownerUserId?.trim() || "";
  const out: AdminPrivateNoteRecord[] = [];
  for (const rel of rels) {
    const abs = join(input.memoryRoot, rel);
    const raw = await readFile(abs, "utf8");
    const access = noteAccessFromMarkdown(raw);
    const hidden = access.visibility === "private" || access.visibility === "unreadable";
    if (!hidden) continue;
    if (ownerFilter && access.ownerUserId !== ownerFilter) continue;
    const st = await stat(abs);
    const path = `Memory/${rel}`.replace(/\\/g, "/");
    out.push({
      id: opaqueNoteId(raw, path),
      path,
      sizeBytes: st.size,
      ownerUserId: access.ownerUserId ?? null,
    });
  }
  return out;
}

export async function listPrivateNoteMetaForAdmin(input: {
  readonly memoryRoot: string;
  readonly ownerUserId?: string | null;
}): Promise<AdminPrivateNoteMeta[]> {
  const rows = await listPrivateNoteRecordsForAdmin(input);
  return rows.map(({ id, sizeBytes, ownerUserId }) => ({ id, sizeBytes, ownerUserId }));
}

export async function findPrivateNotePathById(input: {
  readonly memoryRoot: string;
  readonly id: string;
}): Promise<string | null> {
  const wanted = input.id.trim();
  if (!wanted) return null;
  const rows = await listPrivateNoteRecordsForAdmin({ memoryRoot: input.memoryRoot });
  return rows.find((row) => row.id === wanted)?.path ?? null;
}

export async function opaqueNoteIdForVaultPath(input: {
  readonly vault: string;
  readonly path: string;
}): Promise<string> {
  const rel = input.path.replace(/\\/g, "/");
  const raw = await readFile(join(input.vault, rel), "utf8");
  return opaqueNoteId(raw, rel);
}
