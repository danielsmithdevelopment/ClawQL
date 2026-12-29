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
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  assertSessionBillingAdminEffect,
  memberTenantIdFromPersonId,
} from "@/lib/managed/live/team";
import {
  markManagedMemoryUploadErasedEffect,
  readManagedMemoryUploadRecordsEffect,
  syncUploadRecordAccessEffect,
} from "@/lib/managed/live/memory-upload";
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
    if (!erased.ok) return yield* Effect.fail(new Error(erased.error ?? "erase_failed"));
    if (!upload) return;
    yield* markManagedMemoryUploadErasedEffect({ orgId, notePath: input.path, env });
    const { deleteDocumentJobRecordsEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/document-jobs")
    );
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
    // Only the owner gets this far, or an admin adopting a note that had none.
    yield* syncUploadRecordAccessEffect({
      orgId: input.session.orgId,
      notePath: input.path,
      visibility: input.visibility,
      ownerUserId: input.session.userId,
      env,
    });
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

export const applyRemovedMemberPrivateItemsEffect = (input: {
  readonly orgId: string;
  readonly memberUserId: string;
  readonly disposition: "delete" | "transfer";
  readonly transferToUserId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ deleted: number; transferred: number }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId: input.orgId, env });
    const home = yield* resolveDashboardManagedHomeEffect({ orgId: input.orgId, env }).pipe(
      Effect.mapError((e) => new Error(e.detail ?? e.reason))
    );
    const owner = yield* resolveOrgMemberAliasesEffect(input.memberUserId, env);
    const items = yield* Effect.tryPromise({
      try: async () =>
        (await listPrivateNoteRecordsForAdmin({ memoryRoot })).filter(
          (item) => item.ownerUserId !== null && owner.aliases.includes(item.ownerUserId)
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (input.disposition === "transfer") {
      const to = memberTenantIdFromPersonId(input.transferToUserId ?? "");
      if (!to) return yield* Effect.fail(new Error("transfer_target_required"));
      if (owner.aliases.includes(to)) {
        return yield* Effect.fail(new Error("transfer_target_invalid"));
      }
      yield* Effect.tryPromise({
        try: () => assertTransferTargetIsMember({ orgId: input.orgId, transferToUserId: to, env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      // Reading a private item compares its owner with the id the person signs in with.
      const recipient = yield* resolveOrgMemberAliasesEffect(to, env);
      const newOwnerId = recipient.supabaseUserId ?? to;
      for (const item of items) {
        const raw = yield* Effect.tryPromise({
          try: () => readVaultTextFile(home, item.path),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* Effect.tryPromise({
          try: () => writeVaultTextFileAtomic(home, item.path, rewriteOwner(raw, newOwnerId)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* syncUploadRecordAccessEffect({
          orgId: input.orgId,
          notePath: item.path,
          visibility: "private",
          ownerUserId: newOwnerId,
          env,
        });
      }
      return { deleted: 0, transferred: items.length };
    }
    for (const item of items) {
      yield* erasePrivateNoteEffect({ orgId: input.orgId, home, path: item.path, env });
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
