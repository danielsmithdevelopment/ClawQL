/**
 * Filter vault paths with {@link canReadNote} before ranking or listing.
 */
import { readVaultTextFile } from "../vault/utils.js";
import {
  canReadNoteMarkdown,
  requesterUserIdFromMcpContext,
} from "./can-read-note.js";

export async function vaultPathReadable(input: {
  readonly vault: string;
  readonly path: string;
  readonly requesterUserId?: string | null;
}): Promise<boolean> {
  try {
    const markdown = await readVaultTextFile(input.vault, input.path);
    return canReadNoteMarkdown(
      markdown,
      input.requesterUserId === undefined
        ? requesterUserIdFromMcpContext()
        : input.requesterUserId
    );
  } catch {
    return false;
  }
}

export async function filterReadableVaultPaths(input: {
  readonly vault: string;
  readonly paths: readonly string[];
  readonly requesterUserId?: string | null;
}): Promise<string[]> {
  const requester =
    input.requesterUserId === undefined
      ? requesterUserIdFromMcpContext()
      : input.requesterUserId;
  const out: string[] = [];
  for (const path of input.paths) {
    if (await vaultPathReadable({ vault: input.vault, path, requesterUserId: requester })) {
      out.push(path);
    }
  }
  return out;
}
