/**
 * T43 console actions: change visibility, admin private inventory, member removal.
 */
import { Effect } from "effect";

import {
  findPrivateNotePathById,
  listPrivateNoteMetaForAdmin,
  listPrivateNoteRecordsForAdmin,
  opaqueNoteIdForVaultPath,
} from "clawql-memory/visibility/admin-private";
import { changeNoteVisibilityEffect } from "clawql-memory/visibility/change-visibility";
import { executeMemoryEraseCore } from "clawql-memory/erase/erase";
import { runWithVaultRoot } from "clawql-memory/vault/config";
import { readVaultTextFile, writeVaultTextFileAtomic } from "clawql-memory/vault/utils";
import { getOrg } from "clawql-payments";

import { hasActiveDocumentJobForHashEffect } from "@/lib/managed/live/document-job-hash-guard";
import {
  deleteDocumentJobRecordsEffect,
  listPrivateDocumentJobsForOwnerEffect,
  reassignPrivateDocumentJobsEffect,
  setDocumentJobVisibilityEffect,
} from "@/lib/managed/live/document-jobs";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  markManagedMemoryUploadErasedEffect,
  readManagedMemoryUploadRecordsEffect,
  setManagedMemoryUploadAccessEffect,
} from "@/lib/managed/live/memory-upload";
import {
  assertSessionBillingAdminEffect,
  memberTenantIdFromPersonId,
} from "@/lib/managed/live/team";
import { resolveOrgMemoryRootEffect } from "@/lib/managed/live/memory-vault";
import { resolveOrgMemberAliasesEffect } from "@/lib/managed/org-actor";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

async function sessionIsBillingAdmin(input: {
  readonly session: ManagedSession;
  readonly env: NodeJS.ProcessEnv;
}): Promise<boolean> {
  try {
    await Effect.runPromise(
      assertSessionBillingAdminEffect({
        orgId: input.session.orgId,
        session: input.session,
        env: input.env,
      })
    );
    return true;
  } catch {
    return false;
  }
}

/** Erase a private note with everything kept for it: upload row, stored original, job. */
const erasePrivateNoteEffect = (input: {
  readonly orgId: string;
  readonly home: string;
  readonly path: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const { orgId, env } = input;
    const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env });
    const upload = uploads.find((u) => u.notePath === input.path && !u.erased);
    const erased = yield* Effect.tryPromise({
      try: () =>
        runWithVaultRoot(input.home, () =>
          executeMemoryEraseCore({
            path: input.path,
            originalRelPath: upload?.originalPath,
            // A job still reading the same file needs it.
            isDocumentOriginalStillInUse: (_original, sha256) =>
              Effect.runPromise(hasActiveDocumentJobForHashEffect({ orgId, sha256, env })),
            env,
          })
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    // A failed private-note erase is an error. The caller sees the reason.
    if (!erased.ok) return yield* Effect.fail(new Error(erased.error ?? "erase_failed"));
    if (!upload) return;
    yield* markManagedMemoryUploadErasedEffect({ orgId, notePath: input.path, env });
    yield* deleteDocumentJobRecordsEffect({
      orgId,
      notePath: input.path,
      jobId: upload.jobId,
      uploadId: upload.id,
      env,
    });
  });

export const changeManagedNoteVisibilityEffect = (input: {
  readonly session: ManagedSession;
  readonly path: string;
  readonly visibility: "org" | "private";
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ ok: true; path: string; visibility: "org" | "private" }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const home = yield* resolveDashboardManagedHomeEffect({
      orgId: input.session.orgId,
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    const requesterIsAdmin = yield* Effect.promise(() =>
      sessionIsBillingAdmin({ session: input.session, env })
    );
    const result = yield* changeNoteVisibilityEffect({
      vault: home,
      path: input.path,
      requesterUserId: input.session.userId,
      visibility: input.visibility,
      requesterIsAdmin,
    });
    const access = {
      orgId: input.session.orgId,
      notePath: result.path,
      visibility: input.visibility,
      ...(input.visibility === "private" ? { ownerUserId: input.session.userId } : {}),
      env,
    };
    yield* setManagedMemoryUploadAccessEffect(access);
    yield* setDocumentJobVisibilityEffect(access);
    const noteId = yield* Effect.tryPromise({
      try: () => opaqueNoteIdForVaultPath({ vault: home, path: input.path }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "memory.visibility.change",
        outcome: `id=${noteId}; visibility=${input.visibility}`,
        tone: "ok",
        noteId,
        privateOwnerUserId: input.visibility === "private" ? input.session.userId : undefined,
        privateItem: input.visibility === "private" ? true : undefined,
        details: {
          noteId,
          visibility: input.visibility,
          ...(input.visibility === "private" ? { ownerUserId: input.session.userId } : {}),
        },
      },
      env
    );
    return result;
  });

export const listAdminPrivateNotesEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly count: number;
    readonly items: readonly {
      id: string;
      sizeBytes: number;
      ownerUserId: string | null;
      /** Null when no current member has that id. */
      ownerEmail: string | null;
    }[];
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    yield* assertSessionBillingAdminEffect({
      orgId: input.session.orgId,
      session: input.session,
      env,
    });
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId: input.session.orgId, env });
    const items = yield* Effect.tryPromise({
      try: () => listPrivateNoteMetaForAdmin({ memoryRoot }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const org = yield* Effect.tryPromise({
      try: () => getOrg(input.session.orgId, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const emailById = new Map<string, string>();
    for (const member of org?.members ?? []) {
      if (!member.email) continue;
      const { aliases } = yield* resolveOrgMemberAliasesEffect(member.memberTenantId, env);
      for (const id of aliases) emailById.set(id, member.email);
    }
    return {
      count: items.length,
      items: items.map((item) => ({
        ...item,
        ownerEmail: (item.ownerUserId && emailById.get(item.ownerUserId)) || null,
      })),
    };
  });

function rewriteOwner(markdown: string, ownerUserId: string): string {
  const normalized = markdown
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const start = normalized.startsWith("---\n") ? 4 : -1;
  let frontmatter: string | null = null;
  let body = normalized;
  if (start !== -1) {
    const end = normalized.indexOf("\n---\n", 4);
    if (end !== -1) {
      frontmatter = normalized.slice(4, end);
      body = normalized.slice(end + 5);
    }
  }
  const line = `ownerUserId: ${JSON.stringify(ownerUserId)}`;
  if (!frontmatter) {
    return `---\n${line}\nvisibility: "private"\n---\n${body.replace(/^\n*/, "")}`;
  }
  const nextFm = /^ownerUserId:/m.test(frontmatter)
    ? frontmatter.replace(/^ownerUserId:\s*.+$/m, line)
    : `${frontmatter.trimEnd()}\n${line}`;
  const withVis = /^visibility:/m.test(nextFm)
    ? nextFm.replace(/^visibility:\s*.+$/m, `visibility: "private"`)
    : `${nextFm.trimEnd()}\nvisibility: "private"`;
  return `---\n${withVis}\n---\n${body.replace(/^\n*/, "")}`;
}

function memberIdsEffect(memberUserId: string, env: NodeJS.ProcessEnv) {
  return resolveOrgMemberAliasesEffect(memberUserId, env).pipe(
    Effect.mapError((err) => new Error(`identity_store_unavailable: ${err.message}`))
  );
}

function ownsId(ownerUserId: string | null | undefined, aliases: ReadonlySet<string>): boolean {
  return Boolean(ownerUserId && aliases.has(ownerUserId));
}

const listPrivateNotesForOwnersEffect = (input: {
  readonly memoryRoot: string;
  readonly aliases: ReadonlySet<string>;
}): Effect.Effect<
  readonly { id: string; path: string; sizeBytes: number; ownerUserId: string | null }[],
  Error
> =>
  Effect.tryPromise({
    try: async () => {
      const rows = await listPrivateNoteRecordsForAdmin({ memoryRoot: input.memoryRoot });
      return rows.filter((row) => ownsId(row.ownerUserId, input.aliases));
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

const listPrivateJobsForOwnersEffect = (input: {
  readonly orgId: string;
  readonly aliases: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}) =>
  Effect.gen(function* () {
    const seen = new Set<string>();
    const jobs: Array<{
      readonly id: string;
      readonly notePath?: string | null;
      readonly uploadId?: string | null;
    }> = [];
    for (const ownerUserId of input.aliases) {
      const part = yield* listPrivateDocumentJobsForOwnerEffect({
        orgId: input.orgId,
        ownerUserId,
        env: input.env,
      });
      for (const job of part) {
        if (seen.has(job.id)) continue;
        seen.add(job.id);
        jobs.push(job);
      }
    }
    return jobs;
  });

async function resolveTransferRecipient(input: {
  readonly orgId: string;
  readonly transferToUserId: string;
  readonly memberAliases: ReadonlySet<string>;
  readonly env: NodeJS.ProcessEnv;
}): Promise<{ readonly memberTenantId: string; readonly ownerUserId: string }> {
  const org = await getOrg(input.orgId, input.env);
  if (!org) throw new Error("transfer_target_not_member");
  const recipient = await Effect.runPromise(memberIdsEffect(input.transferToUserId, input.env));
  const recipientIds = new Set(recipient.aliases);
  if ([...recipientIds].some((id) => input.memberAliases.has(id))) {
    throw new Error("transfer_target_invalid");
  }
  const member = org.members.find(
    (m) => m.status === "active" && recipientIds.has(m.memberTenantId)
  );
  if (!member) throw new Error("transfer_target_not_member");
  return {
    memberTenantId: member.memberTenantId,
    // Reading a private item compares its owner with the id the person signs in with.
    ownerUserId: recipient.supabaseUserId ?? member.memberTenantId,
  };
}

/**
 * How many private items a person has: notes, documents, and files that are still waiting to be
 * read or that failed. Counted under every id the member is stored under. The admin must choose
 * what happens to them before the person is removed.
 */
export const countMemberPrivateItemsEffect = (input: {
  readonly orgId: string;
  readonly memberUserId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const { aliases } = yield* memberIdsEffect(input.memberUserId, env);
    const aliasSet = new Set(aliases);
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId: input.orgId, env });
    const notes = yield* listPrivateNotesForOwnersEffect({ memoryRoot, aliases: aliasSet });
    const jobs = yield* listPrivateJobsForOwnersEffect({
      orgId: input.orgId,
      aliases,
      env,
    });
    const unfinishedJobs = jobs.filter((job) => !job.notePath);
    const notePaths = new Set(notes.map((note) => note.path));
    const unfinishedJobIds = new Set(unfinishedJobs.map((job) => job.id));
    const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId: input.orgId, env });
    const leftoverUploads = uploads.filter((upload) => {
      if (upload.erased || upload.visibility !== "private") return false;
      if (!ownsId(upload.uploaderUserId, aliasSet)) return false;
      if (notePaths.has(upload.notePath)) return false;
      if (upload.jobId && unfinishedJobIds.has(upload.jobId)) return false;
      return true;
    });
    return notes.length + unfinishedJobs.length + leftoverUploads.length;
  });

export const applyRemovedMemberPrivateItemsEffect = (input: {
  /** The admin who removes the person. Erasing checks this session's rights. */
  readonly session: ManagedSession;
  readonly orgId: string;
  readonly memberUserId: string;
  readonly disposition: "delete" | "transfer";
  readonly transferToUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ deleted: number; transferred: number }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const { orgId } = input;
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId, env });
    const home = yield* resolveDashboardManagedHomeEffect({ orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );
    const { aliases } = yield* memberIdsEffect(input.memberUserId, env);
    const aliasSet = new Set(aliases);
    const listNotes = listPrivateNotesForOwnersEffect({ memoryRoot, aliases: aliasSet });

    if (input.disposition === "transfer") {
      const to = memberTenantIdFromPersonId(input.transferToUserId ?? "");
      if (!to) return yield* Effect.fail(new Error("transfer_target_required"));
      const recipient = yield* Effect.tryPromise({
        try: () =>
          resolveTransferRecipient({
            orgId,
            transferToUserId: to,
            memberAliases: aliasSet,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      // Jobs first: a file that finishes reading before this step is then in the note list.
      for (const aliasId of aliases) {
        yield* reassignPrivateDocumentJobsEffect({
          orgId,
          fromUserId: aliasId,
          toUserId: recipient.ownerUserId,
          env,
        });
      }
      const items = yield* listNotes;
      for (const item of items) {
        const raw = yield* Effect.tryPromise({
          try: () => readVaultTextFile(home, item.path),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* Effect.tryPromise({
          try: () =>
            writeVaultTextFileAtomic(home, item.path, rewriteOwner(raw, recipient.ownerUserId)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* setManagedMemoryUploadAccessEffect({
          orgId,
          notePath: item.path,
          visibility: "private",
          ownerUserId: recipient.ownerUserId,
          env,
        });
      }
      const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env });
      for (const upload of uploads) {
        if (upload.erased || upload.visibility !== "private") continue;
        if (!ownsId(upload.uploaderUserId, aliasSet)) continue;
        yield* setManagedMemoryUploadAccessEffect({
          orgId,
          notePath: upload.notePath,
          visibility: "private",
          ownerUserId: recipient.ownerUserId,
          env,
        });
      }
      return { deleted: 0, transferred: items.length };
    }

    const jobs = yield* listPrivateJobsForOwnersEffect({ orgId, aliases, env });
    for (const job of jobs) {
      yield* deleteDocumentJobRecordsEffect({ orgId, jobId: job.id, env });
    }
    const items = yield* listNotes;
    for (const item of items) {
      yield* erasePrivateNoteEffect({ orgId, home, path: item.path, env });
    }
    // A private upload whose note is already gone still holds a file name and an original.
    const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env });
    for (const upload of uploads) {
      if (upload.erased || upload.visibility !== "private") continue;
      if (!ownsId(upload.uploaderUserId, aliasSet)) continue;
      yield* markManagedMemoryUploadErasedEffect({ orgId, notePath: upload.notePath, env });
    }
    return { deleted: items.length, transferred: 0 };
  });

export const eraseAdminPrivateNoteEffect = (input: {
  readonly session: ManagedSession;
  readonly id: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ ok: true }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    yield* assertSessionBillingAdminEffect({
      orgId: input.session.orgId,
      session: input.session,
      env,
    });
    const home = yield* resolveDashboardManagedHomeEffect({
      orgId: input.session.orgId,
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId: input.session.orgId, env });
    const path = yield* Effect.tryPromise({
      try: () => findPrivateNotePathById({ memoryRoot, id: input.id }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!path) return yield* Effect.fail(new Error("not_found"));
    yield* erasePrivateNoteEffect({ orgId: input.session.orgId, home, path, env });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "memory.private.delete",
        outcome: `id=${input.id}`,
        tone: "warn",
        noteId: input.id,
        privateItem: true,
        details: { noteId: input.id },
      },
      env
    );
    return { ok: true as const };
  });
