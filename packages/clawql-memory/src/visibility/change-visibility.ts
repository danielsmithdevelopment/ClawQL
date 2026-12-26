/**
 * Owner-only visibility change. Writes frontmatter; callers record audit without the title.
 */
import { Effect } from "effect";

import { splitFrontmatter } from "../okf/frontmatter.js";
import { readVaultTextFile, writeVaultTextFileAtomic } from "../vault/utils.js";
import { canReadNoteMarkdown, type NoteVisibility } from "./can-read-note.js";

function upsertFrontmatterField(markdown: string, key: string, value: string): string {
  const normalized = markdown
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const { frontmatter, body } = splitFrontmatter(normalized);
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
  /** Required to change a company note that has no owner. */
  readonly requesterIsAdmin?: boolean;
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
      const { noteAccessFromMarkdown } = await import("./can-read-note.js");
      const access = noteAccessFromMarkdown(markdown);
      if (access.visibility === "unreadable") {
        throw new Error("not_found");
      }
      if (!access.ownerUserId) {
        if (input.requesterIsAdmin !== true) {
          throw new Error("admin_required");
        }
      } else if (access.ownerUserId !== requester) {
        throw new Error("not_owner");
      }
      const owner = access.ownerUserId || requester;
      let next = upsertFrontmatterField(markdown, "visibility", input.visibility);
      next = upsertFrontmatterField(next, "ownerUserId", owner);
      await writeVaultTextFileAtomic(input.vault, input.path, next);
      return { ok: true as const, path: input.path, visibility: input.visibility };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
