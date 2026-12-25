/**
 * Shared catalogs (`index.md`, `log.md`) can name private notes. Strip those
 * lines for the current requester before ranking or listing.
 */
import { basename } from "node:path/posix";

import { vaultPathReadable } from "./readable-paths.js";
import { requesterUserIdFromMcpContext } from "./can-read-note.js";

export function isSharedCatalogPath(rel: string): boolean {
  const b = basename(rel.replace(/\\/g, "/")).toLowerCase();
  return b === "index.md" || b === "log.md" || (b.startsWith("_index_") && b.endsWith(".md"));
}

const PATH_IN_LINE = /`((?:Memory\/)?[^`\n]+\.(?:md|cqk))`|\((Memory\/[^)\s]+\.(?:md|cqk))\)/g;

export async function redactCatalogMarkdownForRequester(input: {
  readonly vault: string;
  readonly markdown: string;
  readonly requesterUserId?: string | null;
}): Promise<string> {
  const requester =
    input.requesterUserId === undefined
      ? requesterUserIdFromMcpContext()
      : input.requesterUserId;
  const lines = input.markdown.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const paths = new Set<string>();
    for (const match of line.matchAll(PATH_IN_LINE)) {
      const raw = (match[1] || match[2] || "").replace(/\\/g, "/");
      if (!raw) continue;
      paths.add(raw.startsWith("Memory/") ? raw : `Memory/${raw}`);
    }
    let hide = false;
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
    if (!hide) out.push(line);
  }
  return out.join("\n");
}
