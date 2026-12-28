/**
 * The org record decides what a person may do. The role in the sign-in token is a copy
 * that can be stale (the identity service was down, or never got the change), so it can
 * name an admin differently but can never make someone an admin.
 */
import { getOrg, type OrgMemberRole, type OrgRecord } from "clawql-payments";
import { Effect } from "effect";

import { isHostedMultiTenant } from "@/lib/managed/hosted-mode";
import { resolveOrgMemberAliasesEffect } from "@/lib/managed/org-actor";

type OrgMember = OrgRecord["members"][number];

const ROLE_RANK: Record<OrgMemberRole, number> = { member: 0, manager: 1, billing_admin: 2 };

/** The active member this person is, by any of their stored ids. Highest role if listed twice. */
export function activeOrgMember(
  org: Pick<OrgRecord, "members">,
  aliases: readonly string[]
): OrgMember | undefined {
  return org.members
    .filter((m) => m.status === "active" && aliases.includes(m.memberTenantId))
    .sort((a, b) => ROLE_RANK[b.orgRole] - ROLE_RANK[a.orgRole])[0];
}

/**
 * Role to put on the session of an active member.
 *
 * The org record has no approver role, so an approver named by an operator in the identity
 * service keeps that right until an admin sets a role in the console. From then on only the
 * org record counts.
 */
export function sessionRoleFromOrgMember(
  member: Pick<OrgMember, "orgRole" | "roleChangedAt">,
  tokenRole: string
): string {
  const named = tokenRole.trim();
  if (member.orgRole === "billing_admin") {
    return /admin|owner/i.test(named) ? named : "Billing admin";
  }
  if (!member.roleChangedAt && /^(approver|operator)$/i.test(named)) return named;
  return member.orgRole === "manager" ? "Manager" : "Member";
}

/** Without an org record there is nothing to back an admin claim. Hosted mode refuses it. */
export function sessionRoleWithoutOrgRecord(
  tokenRole: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return isHostedMultiTenant(env) && /admin|owner/i.test(tokenRole) ? "Member" : tokenRole;
}

/**
 * Is this person still an org admin right now? For work that outlives the request that
 * checked the session: open streams and queued messages. Fails closed when unreadable.
 */
export const isStillOrgAdminEffect = (input: {
  readonly orgId: string;
  readonly userId: string | null | undefined;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const org = yield* Effect.tryPromise(() => getOrg(input.orgId, env));
    if (!org) return !isHostedMultiTenant(env);
    const { aliases } = yield* resolveOrgMemberAliasesEffect(input.userId ?? "", env);
    return activeOrgMember(org, aliases)?.orgRole === "billing_admin";
  }).pipe(Effect.catch(() => Effect.succeed(false)));
