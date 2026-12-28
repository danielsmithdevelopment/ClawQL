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
import { readVaultTextFile, writeVaultTextFileAtomic } from "clawql-memory/vault/utils";
import { getOrg } from "clawql-payments";

import {
  deleteDocumentJobRecordsEffect,
  listPrivateDocumentJobsForOwnerEffect,
  reassignPrivateDocumentJobsEffect,
  setDocumentJobVisibilityEffect,
} from "@/lib/managed/live/document-jobs";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { eraseManagedMemorySubjectEffect } from "@/lib/managed/live/memory";
import {
  markManagedMemoryUploadErasedEffect,
  readManagedMemoryUploadRecordsEffect,
  setManagedMemoryUploadAccessEffect,
} from "@/lib/managed/live/memory-upload";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import { resolveOrgMemoryRootEffect } from "@/lib/managed/live/memory-vault";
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
        privateOwnerUserId:
          input.visibility === "private" ? input.session.userId : undefined,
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
    readonly items: readonly { id: string; sizeBytes: number; ownerUserId: string | null }[];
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
    return { count: items.length, items };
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

async function assertTransferTargetIsMember(input: {
  readonly orgId: string;
  readonly transferToUserId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const org = await getOrg(input.orgId, input.env);
  if (!org) throw new Error("transfer_target_not_member");
  const member = org.members.find(
    (m) => m.memberTenantId === input.transferToUserId && m.status === "active"
  );
  if (!member) throw new Error("transfer_target_not_member");
}

/**
 * How many private items a person has: notes, documents, and files that are still waiting to be
 * read or that failed. The admin must choose what happens to them before the person is removed.
 */
export const countMemberPrivateItemsEffect = (input: {
  readonly orgId: string;
  readonly memberUserId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId: input.orgId, env });
    const notes = yield* Effect.tryPromise({
      try: () => listPrivateNoteMetaForAdmin({ memoryRoot, ownerUserId: input.memberUserId }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const jobs = yield* listPrivateDocumentJobsForOwnerEffect({
      orgId: input.orgId,
      ownerUserId: input.memberUserId,
      env,
    });
    return notes.length + jobs.filter((job) => !job.notePath).length;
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
    const listNotes = Effect.tryPromise({
      try: () => listPrivateNoteRecordsForAdmin({ memoryRoot, ownerUserId: input.memberUserId }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    if (input.disposition === "transfer") {
      const to = input.transferToUserId?.trim() || "";
      if (!to) return yield* Effect.fail(new Error("transfer_target_required"));
      if (to === input.memberUserId) {
        return yield* Effect.fail(new Error("transfer_target_invalid"));
      }
      yield* Effect.tryPromise({
        try: () => assertTransferTargetIsMember({ orgId, transferToUserId: to, env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      // Jobs first: a file that finishes reading before this step is then in the note list.
      yield* reassignPrivateDocumentJobsEffect({
        orgId,
        fromUserId: input.memberUserId,
        toUserId: to,
        env,
      });
      const items = yield* listNotes;
      for (const item of items) {
        const raw = yield* Effect.tryPromise({
          try: () => readVaultTextFile(home, item.path),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* Effect.tryPromise({
          try: () => writeVaultTextFileAtomic(home, item.path, rewriteOwner(raw, to)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* setManagedMemoryUploadAccessEffect({
          orgId,
          notePath: item.path,
          visibility: "private",
          ownerUserId: to,
          env,
        });
      }
      return { deleted: 0, transferred: items.length };
    }

    const jobs = yield* listPrivateDocumentJobsForOwnerEffect({
      orgId,
      ownerUserId: input.memberUserId,
      env,
    });
    for (const job of jobs) {
      yield* deleteDocumentJobRecordsEffect({ orgId, jobId: job.id, env });
    }
    const items = yield* listNotes;
    for (const item of items) {
      yield* eraseManagedMemorySubjectEffect({
        session: input.session,
        subject: item.path,
        actor: input.session.displayName || input.session.email,
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId,
        env,
        auditAction: "memory.private.delete",
      });
    }
    // A private upload whose note is already gone still holds a file name and an original.
    const uploads = yield* readManagedMemoryUploadRecordsEffect({ orgId, env });
    for (const upload of uploads) {
      if (upload.visibility !== "private" || upload.uploaderUserId !== input.memberUserId) continue;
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
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId: input.session.orgId, env });
    const path = yield* Effect.tryPromise({
      try: () => findPrivateNotePathById({ memoryRoot, id: input.id }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!path) return yield* Effect.fail(new Error("not_found"));
    yield* eraseManagedMemorySubjectEffect({
      session: input.session,
      subject: path,
      actor: input.session.displayName || input.session.email,
      acceptIrreversible: true,
      acceptAuditKept: true,
      orgId: input.session.orgId,
      env,
      auditAction: "memory.private.delete",
    });
    yield* deleteDocumentJobRecordsEffect({ orgId: input.session.orgId, notePath: path, env });
    return { ok: true as const };
  });
