"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { SupportViewAsButton } from "@/components/managed/SupportViewAsButton";
import { TabBar } from "@/components/managed/TabBar";
import { fetchManagedTeam } from "@/lib/managed/client";
import type { ManagedTeamPerson } from "@/lib/managed/live/team";
import { cn } from "@/lib/utils";

type Tab = "people" | "groups" | "roles";

type TeamGroup = { id: string; name: string; people: string; role: string; usedIn: string };
type TeamRole = {
  id: string;
  name: string;
  people: string;
  console: string;
  connections: string;
  policies: string;
  peopleManage: string;
  exportAudit: string;
  billing: string;
};
type TeamApprover = { id: string; title: string; summary: string; people: string; rule: string };

function actorCanViewAs(role: string): boolean {
  const r = role.trim().toLowerCase();
  return (
    r === "owner" ||
    r === "admin" ||
    r === "org admin" ||
    r === "orgadmin" ||
    r.includes("owner") ||
    (r.includes("admin") && !r.includes("billing"))
  );
}

export function TeamPage() {
  const session = useManagedSession();
  const showViewAs = actorCanViewAs(session.role);
  const [tab, setTab] = useState<Tab>("people");
  const [people, setPeople] = useState<ManagedTeamPerson[]>([]);
  const [groups, setGroups] = useState<TeamGroup[]>([]);
  const [roles, setRoles] = useState<TeamRole[]>([]);
  const [approvers, setApprovers] = useState<TeamApprover[]>([]);
  const [source, setSource] = useState<"live" | "fixture" | "loading">("loading");

  useEffect(() => {
    let cancelled = false;
    void fetchManagedTeam()
      .then((res) => {
        if (cancelled) return;
        setPeople([...res.people]);
        setGroups([...(res.groups as TeamGroup[])]);
        setRoles([...(res.roles as TeamRole[])]);
        setApprovers([...(res.approvers as TeamApprover[])]);
        setSource(res.source);
      })
      .catch(() => {
        if (cancelled) return;
        setPeople([]);
        setGroups([]);
        setRoles([]);
        setApprovers([]);
        setSource("live");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const orgName = session.orgName || "your organization";
  const description =
    tab === "groups"
      ? "Groups appear here when directory sync is available. Use them to grant roles and to say who answers or approves what."
      : tab === "roles"
        ? "Roles decide what people can do in the console. Approval areas sit on top, set per rule in Review."
        : `Who's in ${orgName}, what they can do, and who can approve what agents ask for.`;

  return (
    <PageChrome
      crumbs={tab === "people" ? ["Team"] : ["Team", tab === "groups" ? "Groups" : "Roles"]}
      title="Team"
      description={description}
      actions={
        tab === "people" ? (
          <DisabledAction
            reason="Coming soon"
            data-testid="team-invite-people"
          >
            Invite people
          </DisabledAction>
        ) : undefined
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="team-data-source">
        Team source:{" "}
        {source === "loading" ? "…" : source === "live" ? "Org roster" : "Demo fixture"}
      </p>
      {tab === "people" ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3 text-sm text-slate-700">
          <p>
            Roster shows people who have already signed into this org. Console email invites and
            directory sync are not self-serve yet — contact sales for SSO setup when you need it.
            Approvals still require registered security keys.
          </p>
          <Link href="/settings" className="font-medium text-sky-700 hover:underline">
            Sign-in settings
          </Link>
        </div>
      ) : null}

      <TabBar
        testIdPrefix="team-tab"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "people", label: "People", count: people.length },
          { id: "groups", label: "Groups", count: groups.length },
          { id: "roles", label: "Roles", count: roles.length },
        ]}
      />

      {tab === "groups" ? <GroupsPanel groups={groups} /> : null}
      {tab === "roles" ? <RolesPanel roles={roles} /> : null}

      {tab === "people" ? (
        <>
          {people.length === 0 && source !== "loading" ? (
            <p
              className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
              data-testid="team-empty"
            >
              No people in this org yet. Console invites are coming soon — people appear here after
              they sign in.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
              <table className="w-full min-w-[56rem] text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Person</th>
                    <th className="px-4 py-3 font-medium">Role</th>
                    <th className="px-4 py-3 font-medium">Groups</th>
                    <th className="px-4 py-3 font-medium">Can approve</th>
                    <th className="px-4 py-3 font-medium">Security keys</th>
                    <th className="px-4 py-3 font-medium">Last active</th>
                    <th className="px-4 py-3 font-medium" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {people.map((person) => (
                    <tr key={person.id}>
                      <td className="px-4 py-3">
                        <p className="font-medium text-slate-900">{person.name}</p>
                        <p className="text-xs text-slate-500">{person.email}</p>
                      </td>
                      <td className="px-4 py-3 text-slate-700">{person.role}</td>
                      <td className="px-4 py-3 text-slate-600">{person.groups.join(", ")}</td>
                      <td className="px-4 py-3 text-slate-600">
                        {person.canApproveSummary ?? (person.canApprove ? "Yes" : "Nothing")}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={cn(
                            "rounded-md px-1.5 py-0.5 text-[11px] font-semibold",
                            person.keysReady
                              ? "bg-emerald-100 text-emerald-800"
                              : person.invitePending
                                ? "bg-slate-200 text-slate-700"
                                : "bg-amber-100 text-amber-900"
                          )}
                        >
                          {person.keysLabel ?? (person.keysReady ? "Ready" : "Needs setup")}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-slate-600">{person.lastActive}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center justify-end gap-3">
                          {showViewAs &&
                          person.role !== "Org admin" &&
                          person.role !== "Owner" &&
                          person.id !== session.userId ? (
                            <SupportViewAsButton
                              targetUserId={person.id}
                              targetEmail={person.email}
                              targetDisplayName={person.name}
                            />
                          ) : null}
                          <DisabledAction
                            asLink
                            reason="Coming soon"
                            className="text-sky-400"
                            data-testid={`team-manage-${person.id}`}
                          >
                            Manage
                          </DisabledAction>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <section className="mt-6 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Approvers</h2>
                <p className="mt-1 text-sm text-slate-500">
                  Who can approve what agents ask for. The rules themselves live in Review, Approval
                  policies.
                </p>
              </div>
              <DisabledAction
                variant="outline"
                size="sm"
                reason="Edit approver areas under Review → Approval policies"
                data-testid="team-edit-approvers"
              >
                Edit approvers
              </DisabledAction>
            </div>
            {approvers.length === 0 ? (
              <p className="mt-4 text-sm text-slate-500" data-testid="team-approvers-empty">
                No approver areas configured yet.
              </p>
            ) : (
              <ul className="mt-4 space-y-3">
                {approvers.map((rule) => (
                  <li key={rule.id} className="rounded-lg border border-slate-200 px-3 py-3">
                    <p className="text-sm font-semibold text-slate-900">{rule.title}</p>
                    <p className="text-xs text-slate-500">{rule.summary}</p>
                    <p className="mt-2 text-sm text-slate-700">
                      Approvers: {rule.people}. {rule.rule}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <p className="mt-4 text-xs text-slate-500">
            Agents aren&apos;t team members. Their access comes from keys in{" "}
            <Link href="/connections" className="text-sky-700 hover:underline">
              Connections & keys
            </Link>
            .
          </p>
        </>
      ) : null}
    </PageChrome>
  );
}

function GroupsPanel({ groups }: { groups: TeamGroup[] }) {
  if (groups.length === 0) {
    return (
      <p
        className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
        data-testid="team-groups-empty"
      >
        No groups yet. Directory sync is not self-serve in the console.
      </p>
    );
  }
  return (
    <div className="space-y-4" data-testid="team-groups">
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
        <table className="w-full min-w-[40rem] text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-3 font-medium">Group</th>
              <th className="px-4 py-3 font-medium">People</th>
              <th className="px-4 py-3 font-medium">Roles</th>
              <th className="px-4 py-3 font-medium">Used for</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {groups.map((g) => (
              <tr key={g.id}>
                <td className="px-4 py-3 font-medium text-slate-900">{g.name}</td>
                <td className="px-4 py-3 text-slate-600">{g.people}</td>
                <td className="px-4 py-3 text-slate-600">{g.role}</td>
                <td className="px-4 py-3 text-slate-600">{g.usedIn}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">
        People groups are separate from key groups. Key groups decide what agents&apos; keys can
        reach, in{" "}
        <Link href="/connections" className="text-sky-700 hover:underline">
          Connections & keys
        </Link>
        .
      </p>
    </div>
  );
}

function RolesPanel({ roles }: { roles: TeamRole[] }) {
  if (roles.length === 0) {
    return (
      <p
        className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
        data-testid="team-roles-empty"
      >
        No console roles configured yet.
      </p>
    );
  }
  return (
    <div
      className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm"
      data-testid="team-roles"
    >
      <table className="w-full min-w-[52rem] text-left text-sm">
        <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-4 py-3 font-medium">Role</th>
            <th className="px-4 py-3 font-medium">People</th>
            <th className="px-4 py-3 font-medium">Console</th>
            <th className="px-4 py-3 font-medium">Connections</th>
            <th className="px-4 py-3 font-medium">Edit approval policies</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {roles.map((role) => (
            <tr key={role.id}>
              <td className="px-4 py-3">
                <p className="font-medium text-slate-900">{role.name}</p>
                <p className="text-xs text-slate-500">{role.people}</p>
              </td>
              <td className="px-4 py-3 text-slate-600">{role.console}</td>
              <td className="px-4 py-3 text-slate-600">{role.connections}</td>
              <td className="px-4 py-3 text-slate-600">{role.policies}</td>
              <td className="px-4 py-3 text-slate-600">{role.peopleManage}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
