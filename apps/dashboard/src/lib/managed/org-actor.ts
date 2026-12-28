/**
 * Resolve a console session to the stable org actor ids.
 * Membership matches the Supabase subject or the ClawQL user derived from it.
 */
import { IdentityStoreService, identityStoreLiveLayer } from "clawql-auth";
import { Data, Effect } from "effect";

import type { ManagedSession } from "@/lib/managed/session";

export class IdentityAliasLookupError extends Data.TaggedError("IdentityAliasLookupError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type ManagedOrgActor = {
  readonly stableId: string;
  readonly aliases: readonly string[];
  readonly emailVerified: boolean;
  /**
   * The identity store could not be read, so `aliases` may be incomplete. A caller
   * about to refuse access must answer "try again" (503), not "not a member".
   */
  readonly lookupFailed: boolean;
};

export async function resolveManagedOrgActor(
  session: ManagedSession,
  env: NodeJS.ProcessEnv = process.env
): Promise<ManagedOrgActor> {
  const subject = session.userId.trim();
  const aliases = new Set<string>();
  if (subject) aliases.add(subject);
  let stableId = subject;
  let lookupFailed = false;
  if (session.mode === "supabase" && subject) {
    try {
      const user = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* IdentityStoreService;
          return yield* store.getOrCreateFromLinkedIdentity({
            provider: "supabase",
            subject,
            email: session.email,
          });
        }).pipe(Effect.provide(identityStoreLiveLayer(env)))
      );
      stableId = user.userId;
      aliases.add(user.userId);
      for (const identity of user.identities) {
        const id = identity.subject.trim();
        if (id) aliases.add(id);
      }
    } catch (cause) {
      stableId = subject;
      lookupFailed = true;
      const detail = cause instanceof Error ? cause.message : String(cause);
      console.error(`[managed-auth] Identity store lookup failed: ${detail.slice(0, 160)}`);
    }
  }
  return {
    stableId,
    aliases: [...aliases],
    emailVerified: session.emailVerified === true,
    lookupFailed,
  };
}

/** Prefer an alias that already appears on the org record. */
export function matchingOrgActorId(
  org: {
    readonly billingAdminTenantIds: readonly string[];
    readonly members: readonly { readonly memberTenantId: string; readonly status: string }[];
  },
  actor: ManagedOrgActor
): string {
  const match = actor.aliases.find(
    (id) =>
      org.billingAdminTenantIds.includes(id) ||
      org.members.some((m) => m.memberTenantId === id && m.status === "active")
  );
  return match ?? actor.stableId;
}

/**
 * Resolve every stored identifier for an org member (both their `usr_*` ClawQL
 * identity and any linked Supabase subject UUID) so runner pairing, ownership
 * checks, and member offboarding always match regardless of which ID was recorded.
 *
 * Fails loudly with {@link IdentityAliasLookupError} when the identity store
 * cannot be read — callers must NEVER silently swallow store failures, or a
 * removed member's credentials under an alias could remain active.
 */
export const resolveOrgMemberAliasesEffect = (
  memberId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<
  { readonly aliases: readonly string[]; readonly supabaseUserId: string | null },
  IdentityAliasLookupError
> =>
  Effect.gen(function* () {
    const id = memberId.trim();
    const aliases = new Set<string>();
    if (id) aliases.add(id);
    let supabaseUserId: string | null = null;
    if (!id) return { aliases: [], supabaseUserId };

    const record = yield* Effect.gen(function* () {
      const store = yield* IdentityStoreService;
      const byUser = yield* store.getByUserId(id);
      if (byUser) return byUser;
      return yield* store.getByLinkedIdentity("supabase", id);
    }).pipe(
      Effect.provide(identityStoreLiveLayer(env)),
      Effect.mapError((cause) => new IdentityAliasLookupError({ message: cause.reason, cause }))
    );

    if (record) {
      if (record.userId.trim()) aliases.add(record.userId.trim());
      for (const linked of record.identities) {
        const sub = linked.subject.trim();
        if (!sub) continue;
        aliases.add(sub);
        if (linked.provider === "supabase" && !supabaseUserId) {
          supabaseUserId = sub;
        }
      }
    }

    return { aliases: [...aliases], supabaseUserId };
  });
