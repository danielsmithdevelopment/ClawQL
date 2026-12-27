/**
 * Document `noteId` resolution & T43 private-item redaction for console audit
 * display and `GET /org/audit/export` (T35-5).
 *
 * - Audit entries touching documents store an opaque `noteId` instead of raw
 *   filenames. When displayed or exported, `noteId` is resolved from the org's
 *   current upload/note store, or displayed as `"Deleted document"` when the
 *   document has been erased.
 * - For T43 privacy, details about another user's private notes or private
 *   Agent Chat threads are omitted when viewing or exporting audit logs.
 */
import { readJsonObjectFile } from "clawql-core";
import { opaqueNoteIdForVaultPath } from "clawql-memory/visibility/admin-private";
import { noteAccessFromMarkdown } from "clawql-memory/visibility/can-read-note";
import { PRIVATE_THREAD_FILE } from "clawql-memory/visibility/private-thread";
import { Effect } from "effect";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { listAgentChatSessionsEffect } from "@/lib/managed/live/agent-session-journal";
import type { ManagedAuditChainRecord } from "@/lib/managed/live/audit-chain";
import {
  readManagedMemoryUploadRecordsEffect,
  type ManagedMemoryUploadRecord,
} from "@/lib/managed/live/memory-upload";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";

export const DELETED_DOCUMENT_LABEL = "Deleted document";
export const PRIVATE_ITEM_REDACTED_OUTCOME = "Private item (details omitted)";

export type ResolvedAuditDocumentInfo = {
  readonly title: string;
  readonly erased: boolean;
  readonly visibility: "org" | "private";
  readonly ownerUserId: string | null;
};

export type AuditDisplayResolutionContext = {
  readonly docsByNoteId: ReadonlyMap<string, ResolvedAuditDocumentInfo>;
  readonly privateThreadOwnerBySessionId: ReadonlyMap<string, string>;
};

const DOCUMENT_AUDIT_ACTIONS = new Set([
  "document.upload",
  "document.erase",
  "memory.upload",
  "memory.upload_local_only",
  "memory.erase",
  "memory.visibility.change",
  "memory.private.delete",
  "agent_chat.save_to_memory",
]);

function extractNoteId(record: {
  readonly action: string;
  readonly outcome: string;
  readonly noteId?: string;
  readonly details?: Record<string, unknown>;
}): string | null {
  if (typeof record.noteId === "string" && record.noteId.trim()) {
    return record.noteId.trim();
  }
  const detailId = record.details?.noteId;
  if (typeof detailId === "string" && detailId.trim()) {
    return detailId.trim();
  }
  const detailUploadId = record.details?.uploadId;
  if (typeof detailUploadId === "string" && detailUploadId.trim()) {
    return detailUploadId.trim();
  }
  if (!DOCUMENT_AUDIT_ACTIONS.has(record.action)) return null;
  const noteIdMatch = /\bnoteId=([A-Za-z0-9_.:-]+)/.exec(record.outcome);
  if (noteIdMatch?.[1]) return noteIdMatch[1];
  const idMatch = /\bid=([A-Za-z0-9_.:-]+)/.exec(record.outcome);
  if (idMatch?.[1]) return idMatch[1];
  return null;
}

function extractSessionId(record: {
  readonly outcome: string;
  readonly details?: Record<string, unknown>;
}): string | null {
  const detailSession = record.details?.sessionId;
  if (typeof detailSession === "string" && detailSession.trim()) {
    return detailSession.trim();
  }
  const match = /\bsession=([A-Za-z0-9_.:-]+)/.exec(record.outcome);
  if (match?.[1]) return match[1];
  const fromMatch = /\bfrom=([A-Za-z0-9_.:-]+)/.exec(record.outcome);
  if (fromMatch?.[1]) return fromMatch[1];
  const parentMatch = /\bparent=([A-Za-z0-9_.:-]+)/.exec(record.outcome);
  if (parentMatch?.[1]) return parentMatch[1];
  return null;
}

async function scanMarkdownNotesIntoMap(
  vaultRoot: string,
  dir: string,
  relPrefix: string,
  docsByNoteId: Map<string, ResolvedAuditDocumentInfo>
): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const abs = join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await scanMarkdownNotesIntoMap(vaultRoot, abs, rel, docsByNoteId);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    try {
      const md = await readFile(abs, "utf8");
      const access = noteAccessFromMarkdown(md);
      const noteId = await opaqueNoteIdForVaultPath({ vault: vaultRoot, path: rel });
      if (!docsByNoteId.has(noteId)) {
        const headingMatch = /^#\s+(.+)$/m.exec(md);
        const title = headingMatch?.[1]?.trim() || basename(entry.name, ".md");
        docsByNoteId.set(noteId, {
          title,
          erased: false,
          visibility: access.visibility === "org" ? "org" : "private",
          ownerUserId: access.ownerUserId ?? null,
        });
      }
    } catch {
      // Ignore unreadable individual notes.
    }
  }
}

export const loadAuditDisplayResolutionContextEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AuditDisplayResolutionContext> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    const docsByNoteId = new Map<string, ResolvedAuditDocumentInfo>();
    const privateThreadOwnerBySessionId = new Map<string, string>();
    if (!orgId) {
      return { docsByNoteId, privateThreadOwnerBySessionId };
    }

    const vault = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.catch(() => Effect.succeed(null as string | null))
    );

    const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env }).pipe(
      Effect.catch(() => Effect.succeed([] as ManagedMemoryUploadRecord[]))
    );

    yield* Effect.tryPromise({
      try: async () => {
        for (const upload of uploads) {
          const info: ResolvedAuditDocumentInfo = {
            title: upload.file,
            erased: upload.erased === true,
            visibility: upload.visibility === "private" ? "private" : "org",
            ownerUserId: upload.uploaderUserId?.trim() || null,
          };
          if (upload.id) docsByNoteId.set(upload.id, info);
          if (vault && upload.notePath) {
            const opaque = await opaqueNoteIdForVaultPath({
              vault,
              path: upload.notePath,
            }).catch(() => null);
            if (opaque) docsByNoteId.set(opaque, info);
          }
        }
        if (vault) {
          await scanMarkdownNotesIntoMap(vault, join(vault, "Memory"), "Memory", docsByNoteId);
        }
      },
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.void));

    const sessions = yield* listAgentChatSessionsEffect({ orgId, env }).pipe(
      Effect.catch(() => Effect.succeed([]))
    );
    const ownerBySessionId = new Map<string, string>();
    for (const session of sessions) {
      const owner = session.createdByUserId?.trim() || "";
      if (owner) ownerBySessionId.set(session.id, owner);
      if (session.usedPrivateNote === true && owner) {
        privateThreadOwnerBySessionId.set(session.id, owner);
      }
    }

    if (vault) {
      const privateMap = yield* Effect.tryPromise({
        try: () => readJsonObjectFile(join(vault, "Dashboard", PRIVATE_THREAD_FILE), env),
        catch: () => null,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      const rawSessions =
        privateMap && typeof privateMap.sessions === "object" && privateMap.sessions
          ? (privateMap.sessions as Record<string, unknown>)
          : {};
      for (const [sessionId, row] of Object.entries(rawSessions)) {
        if (
          row &&
          typeof row === "object" &&
          (row as { usedPrivateNote?: unknown }).usedPrivateNote === true
        ) {
          const owner = ownerBySessionId.get(sessionId) || "__other_private_owner__";
          privateThreadOwnerBySessionId.set(sessionId, owner);
        }
      }
    }

    return { docsByNoteId, privateThreadOwnerBySessionId };
  });

export type ResolvedAuditDisplayEntry = {
  readonly id: string;
  readonly time: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly documentTitle?: string;
  readonly privateRedacted?: boolean;
  readonly decryptionFailed?: boolean;
};

/**
 * Resolve `noteId` -> current document title or `"Deleted document"`, and
 * apply T43 redaction for other users' private items when `requesterUserId` is set.
 */
export function resolveAuditEntryForDisplay(
  entry: Pick<
    ManagedAuditChainRecord,
    | "id"
    | "time"
    | "actor"
    | "action"
    | "outcome"
    | "tone"
    | "noteId"
    | "privateOwnerUserId"
    | "privateItem"
    | "details"
    | "cryptoShredded"
    | "temporarilyUnavailable"
    | "decryptionFailed"
  >,
  ctx: AuditDisplayResolutionContext,
  requesterUserId?: string | null
): ResolvedAuditDisplayEntry {
  if (entry.cryptoShredded || entry.temporarilyUnavailable || entry.decryptionFailed) {
    return {
      id: entry.id,
      time: entry.time,
      actor: entry.actor,
      action: entry.action,
      outcome: entry.outcome,
      tone: entry.tone,
      ...(entry.decryptionFailed ? { decryptionFailed: true } : {}),
    };
  }

  const requester = requesterUserId?.trim() || "";
  const noteId = extractNoteId(entry);
  const doc = noteId ? ctx.docsByNoteId.get(noteId) : undefined;
  const sessionId = extractSessionId(entry);
  const privateThreadOwner = sessionId
    ? ctx.privateThreadOwnerBySessionId.get(sessionId)
    : undefined;

  // T43: omit details about another user's private document or private chat thread.
  const isPrivateDoc =
    entry.privateItem === true ||
    entry.action === "memory.private.delete" ||
    doc?.visibility === "private" ||
    entry.details?.visibility === "private";
  const docOwner =
    entry.privateOwnerUserId?.trim() ||
    (typeof entry.details?.ownerUserId === "string" ? entry.details.ownerUserId.trim() : "") ||
    doc?.ownerUserId?.trim() ||
    "";

  const otherUsersPrivateDoc =
    Boolean(requester) && isPrivateDoc && (!docOwner || docOwner !== requester);
  const otherUsersPrivateThread =
    Boolean(requester) && Boolean(privateThreadOwner) && privateThreadOwner !== requester;

  if (otherUsersPrivateDoc || otherUsersPrivateThread) {
    return {
      id: entry.id,
      time: entry.time,
      actor: "Private",
      action: entry.action,
      outcome: PRIVATE_ITEM_REDACTED_OUTCOME,
      tone: entry.tone,
      privateRedacted: true,
    };
  }

  if (noteId && DOCUMENT_AUDIT_ACTIONS.has(entry.action)) {
    const resolvedTitle = doc && !doc.erased ? doc.title : DELETED_DOCUMENT_LABEL;
    let outcome = entry.outcome;
    if (outcome.includes(`(noteId=${noteId})`)) {
      outcome = outcome.replace(`(noteId=${noteId})`, resolvedTitle);
    } else if (outcome.includes(`noteId=${noteId}`)) {
      outcome = outcome.replace(`noteId=${noteId}`, resolvedTitle);
    } else if (outcome.includes(`id=${noteId}`)) {
      outcome = outcome.replace(`id=${noteId}`, `document=${resolvedTitle}`);
    } else if (!outcome.includes(resolvedTitle)) {
      outcome = `${outcome} (${resolvedTitle})`;
    }
    return {
      id: entry.id,
      time: entry.time,
      actor: entry.actor,
      action: entry.action,
      outcome,
      tone: entry.tone,
      documentTitle: resolvedTitle,
    };
  }

  return {
    id: entry.id,
    time: entry.time,
    actor: entry.actor,
    action: entry.action,
    outcome: entry.outcome,
    tone: entry.tone,
  };
}
