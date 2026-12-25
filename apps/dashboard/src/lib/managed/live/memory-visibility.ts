/**
 * T43 console actions: change visibility, admin private inventory, member removal.
 */
import { Effect } from "effect";

import { listPrivateNoteMetaForAdmin } from "clawql-memory/visibility/admin-private";
import { changeNoteVisibilityEffect } from "clawql-memory/visibility/change-visibility";
import { executeMemoryEraseCore } from "clawql-memory/erase/erase";
import { runWithVaultRoot } from "clawql-memory/vault/config";
import { readVaultTextFile, writeVaultTextFileAtomic } from "clawql-memory/vault/utils";
import { splitFrontmatter } from "clawql-memory/okf";

import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { assertSessionBillingAdminEffect } from "@/lib/managed/live/team";
import { resolveOrgMemoryRootEffect } from "@/lib/managed/live/memory-vault";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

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
    const result = yield* changeNoteVisibilityEffect({
      vault: home,
      path: input.path,
      requesterUserId: input.session.userId,
      visibility: input.visibility,
    });
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "memory.visibility.change",
      outcome: `path=${input.path}; visibility=${input.visibility}`,
      tone: "neutral",
    });
    return result;
  });

export const listAdminPrivateNotesEffect = (input: {
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly count: number;
    readonly items: readonly { path: string; sizeBytes: number; ownerUserId: string | null }[];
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
  const { frontmatter, body } = splitFrontmatter(markdown);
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
      Effect.mapError((e) => new Error(e.detail ?? e.reason)),
    );
    const items = yield* Effect.tryPromise({
      try: () =>
        listPrivateNoteMetaForAdmin({
          memoryRoot,
          ownerUserId: input.memberUserId,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (input.disposition === "transfer") {
      const to = input.transferToUserId?.trim() || "";
      if (!to) return yield* Effect.fail(new Error("transfer_target_required"));
      if (to === input.memberUserId) {
        return yield* Effect.fail(new Error("transfer_target_invalid"));
      }
      for (const item of items) {
        const raw = yield* Effect.tryPromise({
          try: () => readVaultTextFile(home, item.path),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* Effect.tryPromise({
          try: () => writeVaultTextFileAtomic(home, item.path, rewriteOwner(raw, to)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }
      return { deleted: 0, transferred: items.length };
    }
    for (const item of items) {
      yield* Effect.tryPromise({
        try: () =>
          runWithVaultRoot(home, () => executeMemoryEraseCore({ path: item.path })),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
    return { deleted: items.length, transferred: 0 };
  });

export const eraseAdminPrivateNoteEffect = (input: {
  readonly session: ManagedSession;
  readonly path: string;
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
    yield* Effect.tryPromise({
      try: () => runWithVaultRoot(home, () => executeMemoryEraseCore({ path: input.path })),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "memory.private.delete",
      outcome: `path=${input.path}`,
      tone: "warn",
    });
    return { ok: true as const };
  });
