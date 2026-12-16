/**
 * Resolve a console session to the stable org actor ids.
 * Membership matches the Supabase subject or the ClawQL user derived from it.
 */
import { IdentityStoreService, identityStoreLiveLayer } from "clawql-auth";
import { Effect } from "effect";

import type { ManagedSession } from "@/lib/managed/session";

export type ManagedOrgActor = {
  readonly stableId: string;
  readonly aliases: readonly string[];
  readonly emailVerified: boolean;
};

export async function resolveManagedOrgActor(
  session: ManagedSession,
  env: NodeJS.ProcessEnv = process.env
): Promise<ManagedOrgActor> {
  const subject = session.userId.trim();
  const aliases = new Set<string>();
  if (subject) aliases.add(subject);
  let stableId = subject;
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
    } catch {
      stableId = subject;
    }
  }
  return {
    stableId,
    aliases: [...aliases],
    emailVerified: session.emailVerified === true,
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
