import { getOrgUnifiedSpendSummaryEffect } from "clawql-payments";
import { Effect, Ref } from "effect";

import {
  managedOrgId,
  managedTenantId,
  readManagedDataSource,
  resolveWithFallbackEffect,
} from "@/lib/managed/data-source";
import {
  TEAM_APPROVERS,
  TEAM_GROUPS,
  TEAM_PEOPLE,
  TEAM_ROLES,
} from "@/lib/managed/fixtures-ops";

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
  const groups = person.groups.split(",").map((g) => g.trim()).filter(Boolean);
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

function fixturePeopleWithInvites(
  invites: readonly ManagedTeamPerson[],
): ManagedTeamPerson[] {
  const base = TEAM_PEOPLE.map(mapFixturePerson);
  const seen = new Set(base.map((p) => p.email.toLowerCase()));
  const extra = invites.filter((p) => !seen.has(p.email.toLowerCase()));
  return [...base, ...extra];
}

export type ManagedTeamGroup = (typeof TEAM_GROUPS)[number];
export type ManagedTeamRole = (typeof TEAM_ROLES)[number];
export type ManagedTeamApprover = (typeof TEAM_APPROVERS)[number];

export const listManagedTeamEffect = (
  input: {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Effect.Effect<{
  readonly people: readonly ManagedTeamPerson[];
  readonly groups: readonly ManagedTeamGroup[];
  readonly roles: readonly ManagedTeamRole[];
  readonly approvers: readonly ManagedTeamApprover[];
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
        if (summary.members.length === 0) {
          return [] as ManagedTeamPerson[];
        }
        const people: ManagedTeamPerson[] = summary.members.map((m) => {
          const email = m.email?.trim() || `${m.memberTenantId}@org.local`;
          const name = m.displayName?.trim() || email;
          return {
            id: `member_${m.memberTenantId}`,
            name,
            email,
            role: "Member",
            groups: ["Org"],
            canApprove: false,
            keysReady: false,
            lastActive: "Live org member",
            canApproveSummary: "From org spend roster",
          };
        });
        return people;
      }),
    });

    const liveEmptyExtras = resolved.source === "live";
    return {
      people: resolved.data,
      groups: liveEmptyExtras ? ([] as ManagedTeamGroup[]) : [...TEAM_GROUPS],
      roles: liveEmptyExtras ? ([] as ManagedTeamRole[]) : [...TEAM_ROLES],
      approvers: liveEmptyExtras ? ([] as ManagedTeamApprover[]) : [...TEAM_APPROVERS],
      source: resolved.source,
    };
  });

/**
 * Console team invites are fixture / e2e-harness only for launch.
 * Live managed production must fail closed (no roster-add without email accept).
 */
export function allowManagedTeamInvite(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLAWQL_E2E_HARNESS === "1") return true;
  return readManagedDataSource(env) === "fixture";
}

export const inviteManagedTeamPersonEffect = (
  input: ManagedTeamInviteInput & {
    readonly orgId?: string | null;
    readonly env?: NodeJS.ProcessEnv;
  },
): Effect.Effect<{ readonly person: ManagedTeamPerson; readonly source: "fixture" }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!allowManagedTeamInvite(env)) {
      return yield* Effect.fail(new Error("coming_soon"));
    }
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
        new Error("acceptCanApprove, acceptSecurityKeys, and acceptAuditRecorded are required"),
      );
    }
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
    return { person, source: "fixture" as const };
  });

export const resetManagedTeamInvitesEffect = (): Effect.Effect<void> =>
  Ref.set(invitesByOrgRef, new Map());
