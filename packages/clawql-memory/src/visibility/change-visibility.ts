/**
 * Owner-only visibility change. Writes frontmatter; callers record audit without the title.
 */
import { Effect } from "effect";

import { parseVaultFrontmatter, splitFrontmatter } from "../okf/frontmatter.js";
import { readVaultTextFile, writeVaultTextFileAtomic } from "../vault/utils.js";
import {
  canReadNoteMarkdown,
  parseNoteAccess,
  type NoteVisibility,
} from "./can-read-note.js";

function upsertFrontmatterField(markdown: string, key: string, value: string): string {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const line = `${key}: ${JSON.stringify(value)}`;
  if (!frontmatter) {
    return `---\n${line}\n---\n${body.replace(/^\n*/, "")}`;
  }
  const re = new RegExp(`^${key}:\\s*.+$`, "m");
  const nextFm = re.test(frontmatter)
    ? frontmatter.replace(re, line)
    : `${frontmatter.trimEnd()}\n${key}: ${JSON.stringify(value)}`;
  return `---\n${nextFm}\n---\n${body.replace(/^\n*/, "")}`;
}

export const changeNoteVisibilityEffect = (input: {
  readonly vault: string;
  readonly path: string;
  readonly requesterUserId: string;
  readonly visibility: NoteVisibility;
}): Effect.Effect<{ ok: true; path: string; visibility: NoteVisibility }, Error> =>
  Effect.tryPromise({
    try: async () => {
      const requester = input.requesterUserId.trim();
      if (!requester) throw new Error("requester_required");
      if (input.visibility !== "org" && input.visibility !== "private") {
        throw new Error("visibility_invalid");
      }
      const markdown = await readVaultTextFile(input.vault, input.path);
      if (!canReadNoteMarkdown(markdown, requester)) {
        throw new Error("not_found");
      }
      const access = parseNoteAccess({
        ownerUserId:
          typeof parseVaultFrontmatter(markdown).ownerUserId === "string"
            ? String(parseVaultFrontmatter(markdown).ownerUserId)
            : undefined,
        visibility:
          parseVaultFrontmatter(markdown).visibility === undefined
            ? undefined
            : String(parseVaultFrontmatter(markdown).visibility),
      });
      const owner = access.ownerUserId || requester;
      if (access.ownerUserId && access.ownerUserId !== requester) {
        throw new Error("not_owner");
      }
      if (!access.ownerUserId && access.visibility === "org") {
        // Existing company notes: the person who changes the setting becomes owner.
      } else if (access.visibility === "private" && access.ownerUserId !== requester) {
        throw new Error("not_owner");
      }
      let next = upsertFrontmatterField(markdown, "visibility", input.visibility);
      next = upsertFrontmatterField(next, "ownerUserId", owner);
      await writeVaultTextFileAtomic(input.vault, input.path, next);
      return { ok: true as const, path: input.path, visibility: input.visibility };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
