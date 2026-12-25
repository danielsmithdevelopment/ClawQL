/**
 * T43: who can see a note or document.
 *
 * Missing `visibility` means `org`. An unreadable setting hides the item from
 * everyone. Private notes are visible only to their owner. Admins do not get
 * content through this function — that is a product rule, not encryption.
 */

import { getMcpRequestContext } from "clawql-core";

import { parseVaultFrontmatter } from "../okf/frontmatter.js";

export type NoteVisibility = "org" | "private";

export type NoteAccessFields = {
  readonly ownerUserId?: string | null;
  /** Raw stored value. Missing / empty means `org`. Anything else is unreadable. */
  readonly visibility?: string | null;
};

export type ParsedNoteAccess = {
  readonly ownerUserId?: string;
  readonly visibility: NoteVisibility | "unreadable";
};

function trimId(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Interpret stored access fields. Missing visibility is `org`. A present value
 * that is not `org` or `private` is unreadable.
 */
export function parseNoteAccess(note: NoteAccessFields): ParsedNoteAccess {
  const ownerUserId = trimId(note.ownerUserId) || undefined;
  if (note.visibility === undefined || note.visibility === null) {
    return { ownerUserId, visibility: "org" };
  }
  if (typeof note.visibility !== "string") {
    return { ownerUserId, visibility: "unreadable" };
  }
  const raw = note.visibility.trim();
  if (!raw) return { ownerUserId, visibility: "org" };
  if (raw === "org" || raw === "private") {
    return { ownerUserId, visibility: raw };
  }
  return { ownerUserId, visibility: "unreadable" };
}

export function noteAccessFromMarkdown(markdown: string): ParsedNoteAccess {
  try {
    const fm = parseVaultFrontmatter(markdown);
    const ownerRaw = fm.ownerUserId;
    const visRaw = fm.visibility;
    return parseNoteAccess({
      ownerUserId:
        typeof ownerRaw === "string"
          ? ownerRaw
          : ownerRaw == null
            ? undefined
            : String(ownerRaw),
      visibility:
        visRaw === undefined || visRaw === null
          ? undefined
          : typeof visRaw === "string"
            ? visRaw
            : String(visRaw),
    });
  } catch {
    return { visibility: "unreadable" };
  }
}

/**
 * One read rule for notes and uploaded documents.
 * `requesterUserId` is the person (or the key / turn owner). Missing requester
 * sees company items only.
 */
export function canReadNote(input: {
  readonly note: NoteAccessFields;
  readonly requesterUserId?: string | null;
}): boolean {
  const access = parseNoteAccess(input.note);
  if (access.visibility === "unreadable") return false;
  if (access.visibility === "org") return true;
  const owner = access.ownerUserId ?? "";
  const requester = trimId(input.requesterUserId);
  return Boolean(owner && requester && owner === requester);
}

export function canReadNoteMarkdown(
  markdown: string,
  requesterUserId?: string | null
): boolean {
  return canReadNote({
    note: noteAccessFromMarkdown(markdown),
    requesterUserId,
  });
}

/**
 * Person who may see private notes on this MCP request.
 * API keys use `ownerUserId` only — never `sub`, so older keys stay company-only.
 * Agent Chat turn tokens carry the thread owner in `ownerUserId`.
 */
export function requesterUserIdFromMcpContext(): string | null {
  const ctx = getMcpRequestContext();
  const owner = ctx?.ownerUserId?.trim();
  return owner || null;
}

export function defaultIngestAccess(input?: {
  readonly visibility?: string | null;
  readonly ownerUserId?: string | null;
}): { ownerUserId?: string; visibility: NoteVisibility } {
  const ctx = getMcpRequestContext();
  const requester = trimId(input?.ownerUserId) || requesterUserIdFromMcpContext() || undefined;
  const requested = typeof input?.visibility === "string" ? input.visibility.trim() : "";
  if (requested === "org" || requested === "private") {
    return { ownerUserId: requester, visibility: requested };
  }
  const fromChat = ctx?.tokenUse === "agent-chat-turn";
  return {
    ownerUserId: requester,
    visibility: fromChat ? "private" : "org",
  };
}
