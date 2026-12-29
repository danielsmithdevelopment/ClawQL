import { createIssuedApiKeyStore, offboardSubjectEffect } from "clawql-auth";
import {
  acceptTeamInviteEffect,
  changeOrgMemberRoleEffect,
  countActiveSeats,
  createTeamInviteEffect,
  getOrg,
  isOrgBillingAdmin,
  listTeamInvitesEffect,
  parseOrgMemberRole,
  removeOrgMemberEffect,
  resolveOrgSeatLimit,
  revokeTeamInviteEffect,
  sendTeamInviteEmailEffect,
  shouldSendTeamInviteEmail,
  type OrgMemberRole,
} from "clawql-payments";
import { getOrgUnifiedSpendSummaryEffect } from "clawql-payments";
import {
  matchingOrgActorId,
  resolveManagedOrgActor,
  resolveOrgMemberAliasesEffect,
} from "@/lib/managed/org-actor";
import { Effect, Ref } from "effect";

import {
  managedOrgId,
  managedTenantId,
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import { TEAM_APPROVERS, TEAM_GROUPS, TEAM_PEOPLE, TEAM_ROLES } from "@/lib/managed/fixtures-ops";
import { endAllConsoleSessionsForUserEffect } from "@/lib/managed/live/console-sessions";
import { revokeRunnersForUserEffect } from "@/lib/managed/live/runners";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type ManagedTeamPerson = {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly role: string;
  readonly groups: readonly string[];
  readonly canApprove: boolean;
  readonly keysReady: boolean;
  readonly lastActive: string;
  readonly invitePending?: boolean;
  readonly inviteId?: string;
  readonly canApproveSummary?: string;
  readonly keysLabel?: string;
};

export type ManagedTeamInviteInput = {
  readonly email: string;
  readonly name?: string;
  readonly role?: string;
  readonly acceptCanApprove?: boolean;
  readonly acceptSecurityKeys?: boolean;
  readonly acceptAuditRecorded?: boolean;
};

/** Per-org invite scratch (fixture path) — never shared across orgs. */
const invitesByOrgRef = Ref.makeUnsafe<Map<string, ManagedTeamPerson[]>>(new Map());

function mapFixturePerson(person: (typeof TEAM_PEOPLE)[number]): ManagedTeamPerson {
  const groups = person.groups
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
  return {
    id: person.id,
    name: person.name,
    email: person.email,
    role: person.role,
    groups,
    canApprove: person.canApprove !== "Nothing",
    keysReady: person.keysTone === "ok",
    lastActive: person.lastActive,
    invitePending: person.keysTone === "neutral",
    canApproveSummary: person.canApprove,
    keysLabel: person.keys,
  };
}

function fixturePeopleWithInvites(invites: readonly ManagedTeamPerson[]): ManagedTeamPerson[] {
  const base = TEAM_PEOPLE.map(mapFixturePerson);
  const seen = new Set(base.map((p) => p.email.toLowerCase()));
  const extra = invites.filter((p) => !seen.has(p.email.toLowerCase()));
  return [...base, ...extra];
}

export type ManagedTeamGroup = (typeof TEAM_GROUPS)[number];
export type ManagedTeamRole = (typeof TEAM_ROLES)[number];
export type ManagedTeamApprover = (typeof TEAM_APPROVERS)[number];

export type ManagedTeamSeatInfo = {
  readonly used: number;
  readonly pendingInvites: number;
  readonly limit: number | null;
  readonly planId: string;
  readonly unlimited: boolean;
};

function consoleRoleLabel(role: OrgMemberRole | string): string {
  if (role === "billing_admin") return "Billing admin";
  if (role === "manager") return "Manager";
  return "Member";
}

export const listManagedTeamEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Effect.Effect<{
  readonly people: readonly ManagedTeamPerson[];
  readonly groups: readonly ManagedTeamGroup[];
  readonly roles: readonly ManagedTeamRole[];
  readonly approvers: readonly ManagedTeamApprover[];
  readonly seats?: ManagedTeamSeatInfo;
  readonly source: "live" | "fixture";
}> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgKey = (input.orgId ?? managedOrgId(env) ?? "").trim();
    const inviteMap = yield* Ref.get(invitesByOrgRef);
    const invites = orgKey ? (inviteMap.get(orgKey) ?? []) : [];
    const fixturePeople = fixturePeopleWithInvites(invites);

    const resolved = yield* resolveWithFallbackEffect<ManagedTeamPerson[]>({
      source: readManagedDataSource(env),
      fixture: fixturePeople,
      empty: [],
      env,
      isLiveUseful: (people) => people.length > 0 && people[0]?.id.startsWith("member_") === true,
      live: Effect.gen(function* () {
        const orgId = orgKey;
        if (!orgId) {
          // Empty live roster — never invent Acme members (audit 8.03).
          return [] as ManagedTeamPerson[];
        }
        const summary = yield* getOrgUnifiedSpendSummaryEffect({
          orgId,
          actorTenantId: managedTenantId(env),
          includeWormSpend: false,
        });
        const pending = yield* listTeamInvitesEffect({ orgId, status: "pending" }, env).pipe(
          Effect.catch(() => Effect.succeed([]))
        );
        const people: ManagedTeamPerson[] = summary.members
          .filter((m) => m.status === "active")
          .map((m) => {
            const email = m.email?.trim() || `${m.memberTenantId}@org.local`;
            const name = m.displayName?.trim() || email;
            return {
              id: `member_${m.memberTenantId}`,
              name,
              email,
              role: consoleRoleLabel(m.orgRole),
              groups: ["Org"],
              canApprove: m.orgRole === "billing_admin" || m.orgRole === "manager",
              keysReady: false,
              lastActive: "Live org member",
              canApproveSummary: "From org spend roster",
            };
          });
        for (const inv of pending) {
          if (people.some((p) => p.email.toLowerCase() === inv.email.toLowerCase())) continue;
          people.push({
            id: `invite_${inv.inviteId}`,
            name: inv.displayName?.trim() || inv.email.split("@")[0] || inv.email,
            email: inv.email,
            role: consoleRoleLabel(inv.orgRole),
            groups: ["Invited"],
            canApprove: false,
            keysReady: false,
            lastActive: "Invite sent",
            invitePending: true,
            inviteId: inv.inviteId,
            canApproveSummary: "Nothing yet",
            keysLabel: `Invite sent, expires ${inv.expiresAt.slice(0, 10)}`,
          });
        }
        return people;
      }),
    });

    let seats: ManagedTeamSeatInfo | undefined;
    if (orgKey && resolved.source === "live") {
      const org = yield* Effect.tryPromise({
        try: () => getOrg(orgKey, env),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (org) {
        const pendingInvites = (yield* listTeamInvitesEffect(
          { orgId: orgKey, status: "pending" },
          env
        ).pipe(Effect.catch(() => Effect.succeed([])))).length;
        const limit = resolveOrgSeatLimit(org);
        seats = {
          used: countActiveSeats(org),
          pendingInvites,
          limit: Number.isFinite(limit) ? limit : null,
          planId: org.planId ?? "team",
          unlimited: !Number.isFinite(limit),
        };
      }
    }

    const liveEmptyExtras = resolved.source === "live";
    return {
      people: resolved.data,
      groups: liveEmptyExtras ? ([] as ManagedTeamGroup[]) : [...TEAM_GROUPS],
      roles: liveEmptyExtras ? ([] as ManagedTeamRole[]) : [...TEAM_ROLES],
      approvers: liveEmptyExtras ? ([] as ManagedTeamApprover[]) : [...TEAM_APPROVERS],
      seats,
      source: resolved.source,
    };
  });

/**
 * Fixture / e2e harness may still use the in-memory invite scratch pad.
 * Live managed invites use hashed org-team-invites storage (no 501).
 */
export function allowManagedTeamInvite(env: NodeJS.ProcessEnv = process.env): boolean {
  // Always allowed — live path is real invites; fixture keeps demo scratch.
  void env;
  return true;
}

function mapInviteError(msg: string): Error {
  return new Error(msg);
}

export const inviteManagedTeamPersonEffect = (
  input: ManagedTeamInviteInput & {
    readonly orgId?: string | null;
    readonly session?: ManagedSession;
    readonly actorTenantId?: string;
    readonly actorEmail?: string;
    readonly acceptBaseUrl?: string;
    readonly sendEmail?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  }
): Effect.Effect<
  {
    readonly person: ManagedTeamPerson;
    readonly source: "live" | "fixture";
    readonly acceptUrl?: string;
    readonly emailDryRun?: boolean;
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgKey = (input.orgId ?? managedOrgId(env) ?? "").trim();
    if (!orgKey) {
      return yield* Effect.fail(new Error("orgId required"));
    }
    const email = input.email.trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return yield* Effect.fail(new Error("valid email required"));
    }
    if (!input.acceptCanApprove || !input.acceptSecurityKeys || !input.acceptAuditRecorded) {
      return yield* Effect.fail(
        new Error("acceptCanApprove, acceptSecurityKeys, and acceptAuditRecorded are required")
      );
    }

    const useFixture = readManagedDataSource(env) === "fixture" || env.CLAWQL_E2E_HARNESS === "1";

    if (useFixture && readManagedDataSource(env) === "fixture") {
      const existing = yield* listManagedTeamEffect({
        orgId: orgKey,
        env: { ...env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      });
      if (existing.people.some((p) => p.email.toLowerCase() === email)) {
        return yield* Effect.fail(new Error("already_invited"));
      }
      const local = email.split("@")[0] || "invitee";
      const person: ManagedTeamPerson = {
        id: `invite_${Date.now().toString(36)}`,
        name: (input.name ?? local).trim() || local,
        email,
        role: (input.role ?? "Member").trim() || "Member",
        groups: ["Invited"],
        canApprove: false,
        keysReady: false,
        lastActive: "Invite sent",
        invitePending: true,
        canApproveSummary: "Nothing yet",
        keysLabel: "Invite sent, expires in 7 days",
      };
      yield* Ref.update(invitesByOrgRef, (map) => {
        const next = new Map(map);
        const rows = next.get(orgKey) ?? [];
        next.set(orgKey, [...rows, person]);
        return next;
      });
      yield* appendManagedAuditRuntimeEffect({
        orgId: orgKey,
        actor: input.session?.displayName || input.actorEmail || "admin",
        action: "team.invite",
        outcome: `Invited ${email} (fixture)`,
        tone: "ok",
      });
      return { person, source: "fixture" as const };
    }

    const sessionActor = input.session
      ? yield* Effect.promise(() => resolveManagedOrgActor(input.session!, env))
      : undefined;
    const inviteOrg = sessionActor
      ? yield* Effect.tryPromise({
          try: () => getOrg(orgKey, env),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        })
      : undefined;
    const actorTenantId =
      input.actorTenantId?.trim() ||
      (sessionActor && inviteOrg ? matchingOrgActorId(inviteOrg, sessionActor) : "") ||
      input.session?.userId?.trim() ||
      managedTenantId(env) ||
      "";
    if (!actorTenantId) {
      return yield* Effect.fail(new Error("actorTenantId required"));
    }
    const actorEmail = input.actorEmail ?? input.session?.email;

    const created = yield* createTeamInviteEffect(
      {
        orgId: orgKey,
        email,
        actorTenantId,
        actorTenantIds: sessionActor?.aliases,
        actorEmail,
        orgRole: parseOrgMemberRole(input.role),
        displayName: input.name,
        acceptBaseUrl: input.acceptBaseUrl,
      },
      env
    ).pipe(Effect.mapError((e) => mapInviteError(e.message)));

    let emailDryRun: boolean | undefined;
    if (shouldSendTeamInviteEmail({ sendEmail: input.sendEmail }, env)) {
      const org = yield* Effect.tryPromise({
        try: () => getOrg(orgKey, env),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.succeed(undefined)));
      const sent = yield* sendTeamInviteEmailEffect(
        {
          toEmail: email,
          acceptUrl: created.acceptUrl,
          orgId: orgKey,
          orgName: org?.displayName || input.session?.orgName || orgKey,
          invitedByLabel: input.session?.displayName || actorEmail || "A teammate",
          orgRole: created.invite.orgRole,
          expiresAt: created.invite.expiresAt,
          inviteToken: created.token,
        },
        env
      ).pipe(Effect.mapError((e) => mapInviteError(e.message)));
      emailDryRun = sent.dryRun;
      if (!sent.ok) {
        yield* revokeTeamInviteEffect(
          {
            orgId: orgKey,
            inviteId: created.invite.inviteId,
            actorTenantId,
            actorTenantIds: sessionActor?.aliases,
            actorEmail,
          },
          env
        ).pipe(Effect.catch(() => Effect.void));
        return yield* Effect.fail(
          new Error(
            `email_send_failed: Could not send invite email to ${email} (${sent.error || "email provider unavailable"}).`
          )
        );
      }
    } else {
      // Still attempt dry-run preview delivery so operators see the link in logs/CLI.
      const sent = yield* sendTeamInviteEmailEffect(
        {
          toEmail: email,
          acceptUrl: created.acceptUrl,
          orgId: orgKey,
          orgName: input.session?.orgName || orgKey,
          invitedByLabel: input.session?.displayName || actorEmail || "A teammate",
          orgRole: created.invite.orgRole,
          expiresAt: created.invite.expiresAt,
          inviteToken: created.token,
        },
        env,
        { dryRun: true }
      ).pipe(Effect.mapError((e) => mapInviteError(e.message)));
      emailDryRun = sent.dryRun;
    }

    yield* appendManagedAuditRuntimeEffect({
      orgId: orgKey,
      actor: input.session?.displayName || actorEmail || actorTenantId,
      action: "team.invite",
      outcome: `Invited ${email} as ${created.invite.orgRole}`,
      tone: "ok",
    });

    const person: ManagedTeamPerson = {
      id: `invite_${created.invite.inviteId}`,
      name: created.invite.displayName?.trim() || email.split("@")[0] || email,
      email,
      role: consoleRoleLabel(created.invite.orgRole),
      groups: ["Invited"],
      canApprove: false,
      keysReady: false,
      lastActive: "Invite sent",
      invitePending: true,
      inviteId: created.invite.inviteId,
      canApproveSummary: "Nothing yet",
      keysLabel: `Invite sent, expires ${created.invite.expiresAt.slice(0, 10)}`,
    };
    return {
      person,
      source: "live" as const,
      acceptUrl: created.acceptUrl,
      emailDryRun,
    };
  });

export const revokeManagedTeamInviteEffect = (input: {
  readonly orgId: string;
  readonly inviteId: string;
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly inviteId: string; readonly status: string }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const actor = yield* Effect.promise(() => resolveManagedOrgActor(input.session, env));
    const org = yield* Effect.tryPromise({
      try: () => getOrg(input.orgId, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const revoked = yield* revokeTeamInviteEffect(
      {
        orgId: input.orgId,
        inviteId: input.inviteId,
        actorTenantId: org ? matchingOrgActorId(org, actor) : actor.stableId,
        actorTenantIds: actor.aliases,
        actorEmail: input.session.email,
      },
      env
    ).pipe(Effect.mapError((e) => mapInviteError(e.message)));
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.session.displayName || input.session.email,
        action: "team.invite.revoke",
        outcome: `Revoked invite ${input.inviteId} (${revoked.email})`,
        tone: "warn",
      },
      input.env
    );
    return { inviteId: revoked.inviteId, status: revoked.status };
  });

export const acceptManagedTeamInviteEffect = (input: {
  readonly token: string;
  readonly inviteId?: string;
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly orgId: string; readonly role: string; readonly email: string },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const acceptor = yield* Effect.promise(() => resolveManagedOrgActor(input.session, env));
    const accepted = yield* acceptTeamInviteEffect(
      {
        token: input.token,
        inviteId: input.inviteId,
        acceptorTenantId: acceptor.stableId,
        acceptorEmail: input.session.email,
      },
      env
    ).pipe(Effect.mapError((e) => mapInviteError(e.message)));

    yield* bindSupabaseOrgMembershipEffect({
      userId: input.session.userId,
      orgId: accepted.invite.orgId,
      orgName: accepted.org.displayName || accepted.invite.orgId,
      role: accepted.invite.orgRole,
      planLabel: accepted.org.planId ? `${accepted.org.planId} plan` : "Team plan",
      env,
    }).pipe(Effect.catch(() => Effect.void));

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: accepted.invite.orgId,
        actor: input.session.displayName || input.session.email,
        action: "team.invite.accept",
        outcome: `Accepted invite as ${accepted.invite.orgRole}`,
        tone: "ok",
      },
      input.env
    );

    return {
      orgId: accepted.invite.orgId,
      role: accepted.invite.orgRole,
      email: accepted.invite.email,
    };
  });

/** The identity service must not hold up, or appear to hold up, a change already made here. */
const IDENTITY_SERVICE_TIMEOUT_MS = 5_000;

/**
 * Copy org and role to Supabase app_metadata. Access follows the org record; this copy is
 * what the identity service shows. Any refusal is an error, including an unknown user id.
 */
const bindSupabaseOrgMembershipEffect = (input: {
  readonly userId: string;
  readonly orgId: string;
  readonly orgName: string;
  readonly role: OrgMemberRole;
  readonly planLabel: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: async () => {
      const url =
        input.env.CLAWQL_SUPABASE_URL?.trim() || input.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
      const serviceKey = input.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY?.trim();
      if (!url) return;
      if (!serviceKey) throw new Error("no service role key configured");
      const roleLabel =
        input.role === "billing_admin"
          ? "Billing admin"
          : input.role === "manager"
            ? "Manager"
            : "Member";
      const res = await fetch(
        `${url.replace(/\/$/, "")}/auth/v1/admin/users/${encodeURIComponent(input.userId)}`,
        {
          method: "PUT",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "content-type": "application/json",
          },
          signal: AbortSignal.timeout(IDENTITY_SERVICE_TIMEOUT_MS),
          body: JSON.stringify({
            app_metadata: {
              org_id: input.orgId,
              org_name: input.orgName,
              role: roleLabel,
              plan: input.planLabel,
              plan_label: input.planLabel,
            },
          }),
        }
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`supabase bind HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ""}`);
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Outcome of identity-provider session revoke (admin logout). Never silent. */
export type IdpSessionRevokeResult =
  | { readonly status: "ok" }
  | { readonly status: "skipped" }
  | { readonly status: "failed"; readonly detail: string }
  | { readonly status: "not_found"; readonly detail: string };

/**
 * Clear org membership from Supabase app_metadata + sign out all refresh tokens.
 * Metadata clear failures still throw (caller may fail-open after local revoke).
 * Admin logout failures are returned (and logged) so ops can see IdP revoke miss —
 * remove itself already committed key revoke + console session end.
 */
const clearSupabaseOrgMembershipEffect = (input: {
  readonly userId: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<IdpSessionRevokeResult, Error> =>
  Effect.tryPromise({
    try: async () => {
      const url =
        input.env.CLAWQL_SUPABASE_URL?.trim() || input.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
      const serviceKey = input.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY?.trim();
      if (!url || !serviceKey) return { status: "skipped" as const };
      const base = url.replace(/\/$/, "");
      const headers = {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "content-type": "application/json",
      };
      const clear = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(input.userId)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          app_metadata: {
            org_id: null,
            org_name: null,
            role: null,
            plan: null,
            plan_label: null,
          },
        }),
      });
      if (!clear.ok && clear.status !== 404) {
        const text = await clear.text().catch(() => "");
        throw new Error(
          `supabase clear HTTP ${clear.status}${text ? `: ${text.slice(0, 160)}` : ""}`
        );
      }

      let logoutRes: Response;
      try {
        logoutRes = await fetch(
          `${base}/auth/v1/admin/users/${encodeURIComponent(input.userId)}/logout`,
          {
            method: "POST",
            headers,
          }
        );
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        console.error(
          `[managed-team] Identity provider session revoke failed for user ${input.userId}: network error (${detail.slice(0, 160)})`
        );
        return {
          status: "failed" as const,
          detail: `idp_logout_network: ${detail.slice(0, 160)}`,
        };
      }

      if (logoutRes.ok || logoutRes.status === 204) {
        return { status: "ok" as const };
      }
      if (logoutRes.status === 404) {
        console.error(
          `[managed-team] Identity provider session revoke failed for user ${input.userId}: endpoint 404 — session revoke at IdP failed`
        );
        return { status: "not_found" as const, detail: "idp_logout_http_404" };
      }
      console.error(
        `[managed-team] Identity provider session revoke failed for user ${input.userId}: HTTP ${logoutRes.status}`
      );
      return {
        status: "failed" as const,
        detail: `idp_logout_http_${logoutRes.status}`,
      };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Team page rows are named `member_<id>`; the API accepts either form. */
export function memberTenantIdFromPersonId(personId: string): string {
  const raw = personId.trim();
  if (raw.startsWith("member_")) return raw.slice("member_".length);
  return raw;
}

/** Whether the identity service recorded a role change that is already in effect here. */
export type IdentityRoleSync = "ok" | "failed";

export const changeManagedTeamMemberRoleEffect = (input: {
  readonly orgId: string;
  readonly memberTenantId: string;
  readonly role: string;
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly memberTenantId: string;
    readonly role: OrgMemberRole;
    readonly identitySync: IdentityRoleSync;
    readonly source: "live";
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const memberTenantId = memberTenantIdFromPersonId(input.memberTenantId);
    if (!memberTenantId) {
      return yield* Effect.fail(new Error("member_required"));
    }
    yield* assertSessionBillingAdminEffect({
      orgId: input.orgId,
      session: input.session,
      env,
    });
    const actor = yield* Effect.promise(() => resolveManagedOrgActor(input.session, env));
    const current = yield* Effect.tryPromise({
      try: () => getOrg(input.orgId, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    // Before the change: a failure here must leave the role as it was.
    const { supabaseUserId } = yield* resolveOrgMemberAliasesEffect(memberTenantId, env).pipe(
      Effect.mapError((err) => new Error(`identity_store_unavailable: ${err.message}`))
    );
    const org = yield* changeOrgMemberRoleEffect(
      {
        orgId: input.orgId,
        memberTenantId,
        actorTenantId: current ? matchingOrgActorId(current, actor) : actor.stableId,
        actorEmail: input.session.email,
        orgRole: parseOrgMemberRole(input.role),
      },
      env
    ).pipe(Effect.mapError((e) => mapInviteError(e.message)));

    const member = org.members.find((m) => m.memberTenantId === memberTenantId);
    const role = member?.orgRole ?? parseOrgMemberRole(input.role);

    let identitySync: IdentityRoleSync = "ok";
    yield* bindSupabaseOrgMembershipEffect({
      userId: supabaseUserId ?? memberTenantId,
      orgId: input.orgId,
      orgName: input.session.orgName || input.orgId,
      role,
      planLabel: input.session.planLabel || "Team plan",
      env,
    }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          identitySync = "failed";
          console.error(
            `[managed-team] Identity service did not record the role change for ${memberTenantId}: ${cause.message.slice(0, 160)}`
          );
        })
      )
    );

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.session.displayName || input.session.email,
        action: "team.member.role",
        outcome:
          identitySync === "ok"
            ? `Changed role of ${memberTenantId} to ${role}`
            : `Changed role of ${memberTenantId} to ${role}; the identity service did not record it`,
        tone: identitySync === "ok" ? "ok" : "warn",
      },
      env
    );

    return { memberTenantId, role, identitySync, source: "live" as const };
  });

export type RunnerRevokeResult =
  | { readonly status: "ok"; readonly revoked: number }
  | { readonly status: "failed"; readonly detail: string };

export const removeManagedTeamMemberEffect = (input: {
  readonly orgId: string;
  readonly memberTenantId: string;
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
  /** T43: required when the member owns private notes. */
  readonly privateItems?: "delete" | "transfer";
  readonly transferToUserId?: string;
}): Effect.Effect<
  {
    readonly memberTenantId: string;
    readonly revokedKeyIds: readonly string[];
    readonly endedSessions: number;
    readonly idpSessionRevoke: IdpSessionRevokeResult;
    readonly runnerRevoke: RunnerRevokeResult;
    readonly source: "live";
  },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const memberTenantId = memberTenantIdFromPersonId(input.memberTenantId);
    if (!memberTenantId) {
      return yield* Effect.fail(new Error("member_required"));
    }
    yield* assertSessionBillingAdminEffect({
      orgId: input.orgId,
      session: input.session,
      env,
    });

    const actor = yield* Effect.promise(() => resolveManagedOrgActor(input.session, env));
    const current = yield* Effect.tryPromise({
      try: () => getOrg(input.orgId, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    // Fail closed BEFORE removing the member if identity aliases cannot be read,
    // so credentials/runners/sessions under a linked alias can never stay active silently.
    const { aliases: memberAliases, supabaseUserId } = yield* resolveOrgMemberAliasesEffect(
      memberTenantId,
      env
    ).pipe(Effect.mapError((err) => new Error(`identity_store_unavailable: ${err.message}`)));
    const { listPrivateNoteMetaForAdmin } = yield* Effect.promise(
      () => import("clawql-memory/visibility/admin-private")
    );
    const { resolveOrgMemoryRootEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/memory-vault")
    );
    const memoryRoot = yield* resolveOrgMemoryRootEffect({ orgId: input.orgId, env });
    const privateItemsNested = yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          memberAliases.map((aliasId) =>
            listPrivateNoteMetaForAdmin({
              memoryRoot,
              ownerUserId: aliasId,
            })
          )
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const privateItems = privateItemsNested.flat();
    if (
      privateItems.length > 0 &&
      input.privateItems !== "delete" &&
      input.privateItems !== "transfer"
    ) {
      return yield* Effect.fail(new Error("private_items_choice_required"));
    }
    if (input.privateItems === "transfer") {
      const to = memberTenantIdFromPersonId(input.transferToUserId ?? "");
      if (!to) return yield* Effect.fail(new Error("transfer_target_required"));
      if (memberAliases.includes(to)) {
        return yield* Effect.fail(new Error("transfer_target_invalid"));
      }
      const target = current?.members.find((m) => m.memberTenantId === to && m.status === "active");
      if (!target) return yield* Effect.fail(new Error("transfer_target_not_member"));
    }

    yield* removeOrgMemberEffect(
      {
        orgId: input.orgId,
        memberTenantId,
        actorTenantId: current ? matchingOrgActorId(current, actor) : actor.stableId,
      },
      env
    ).pipe(Effect.mapError((e) => mapInviteError(e.message)));

    if (
      privateItems.length > 0 ||
      input.privateItems === "delete" ||
      input.privateItems === "transfer"
    ) {
      const { applyRemovedMemberPrivateItemsEffect } = yield* Effect.promise(
        () => import("@/lib/managed/live/memory-visibility")
      );
      for (const aliasId of memberAliases) {
        yield* applyRemovedMemberPrivateItemsEffect({
          orgId: input.orgId,
          memberUserId: aliasId,
          disposition: input.privateItems === "transfer" ? "transfer" : "delete",
          transferToUserId: input.transferToUserId,
          env,
        });
      }
    }

    const keysPath = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Auth", "api-keys.json"],
      overrideEnvKey: "CLAWQL_API_KEYS_PATH",
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    const store = createIssuedApiKeyStore({ path: keysPath, env });
    const revokedKeyIdSet = new Set<string>();
    for (const aliasId of memberAliases) {
      const res = yield* offboardSubjectEffect(store, {
        orgId: input.orgId,
        subjectId: aliasId,
      }).pipe(Effect.mapError((e) => new Error(e.reason ?? "key_revoke_failed")));
      for (const id of res.revokedKeyIds) revokedKeyIdSet.add(id);
    }
    const offboard = { revokedKeyIds: [...revokedKeyIdSet] };

    let endedSessionCount = 0;
    for (const aliasId of memberAliases) {
      const res = yield* endAllConsoleSessionsForUserEffect({
        orgId: input.orgId,
        userId: aliasId,
        actorLabel: input.session.displayName || input.session.email,
        env,
        audit: false,
      }).pipe(Effect.catch(() => Effect.succeed({ ended: 0 })));
      endedSessionCount += res.ended;
    }
    const sessions = { ended: endedSessionCount };

    const runnerRevoke: RunnerRevokeResult = yield* revokeRunnersForUserEffect({
      orgId: input.orgId,
      ownerUserIds: memberAliases,
      env,
    }).pipe(
      Effect.map((revoked) => ({ status: "ok" as const, revoked })),
      Effect.catch((cause): Effect.Effect<RunnerRevokeResult> => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        console.error(
          `[managed-team] runner revoke failed for user ${memberTenantId}: ${detail.slice(0, 160)}`
        );
        return Effect.succeed({
          status: "failed",
          detail: detail.slice(0, 160),
        });
      })
    );

    // Fail-open for remove after local key/session revoke: surface IdP failures in result + audit.
    const idpSessionRevoke: IdpSessionRevokeResult = yield* clearSupabaseOrgMembershipEffect({
      userId: supabaseUserId ?? memberTenantId,
      env,
    }).pipe(
      Effect.catch((cause): Effect.Effect<IdpSessionRevokeResult> => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        console.error(
          `[managed-team] Supabase org clear / IdP revoke failed for user ${memberTenantId}: ${detail.slice(0, 160)}`
        );
        return Effect.succeed({
          status: "failed",
          detail: detail.slice(0, 160),
        });
      })
    );

    let idpAudit: string;
    if (idpSessionRevoke.status === "ok") {
      idpAudit = "; IdP session revoke ok";
    } else if (idpSessionRevoke.status === "skipped") {
      idpAudit = "; IdP session revoke skipped (no service role)";
    } else {
      idpAudit = `; IdP session revoke ${idpSessionRevoke.status}: ${idpSessionRevoke.detail}`;
    }

    const runnerAudit =
      runnerRevoke.status === "ok"
        ? `; runner revoke ok (${runnerRevoke.revoked})`
        : `; runner revoke failed: ${runnerRevoke.detail}`;

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.session.displayName || input.session.email,
        action: "team.member.remove",
        outcome: `Removed ${memberTenantId} (revoked ${offboard.revokedKeyIds.length} key${
          offboard.revokedKeyIds.length === 1 ? "" : "s"
        }, ended ${sessions.ended} session${sessions.ended === 1 ? "" : "s"}${idpAudit}${runnerAudit})`,
        tone: "warn",
      },
      input.env
    );

    return {
      memberTenantId,
      revokedKeyIds: offboard.revokedKeyIds,
      endedSessions: sessions.ended,
      idpSessionRevoke,
      runnerRevoke,
      source: "live" as const,
    };
  });

export function assertSessionBillingAdminEffect(input: {
  readonly orgId: string;
  readonly session: ManagedSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const org = yield* Effect.tryPromise({
      try: () => getOrg(input.orgId, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!org) {
      // Fixture / missing org-credits: fall back to console admin role string.
      if (/billing|owner|admin/i.test(input.session.role)) return;
      return yield* Effect.fail(new Error("not_billing_admin"));
    }
    const actor = yield* Effect.promise(() => resolveManagedOrgActor(input.session, env));
    if (
      !isOrgBillingAdmin(org, {
        userId: actor.stableId,
        userIds: actor.aliases,
      })
    ) {
      if (actor.lookupFailed) {
        return yield* Effect.fail(new Error("identity_store_unavailable"));
      }
      return yield* Effect.fail(new Error("not_billing_admin"));
    }
  });
}

export const resetManagedTeamInvitesEffect = (): Effect.Effect<void> =>
  Ref.set(invitesByOrgRef, new Map());
