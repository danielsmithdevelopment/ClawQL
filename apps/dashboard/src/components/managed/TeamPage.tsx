"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { DisabledAction } from "@/components/managed/DisabledAction";
import { PageChrome } from "@/components/managed/PageChrome";
import {
  PageErrorState,
  PageLoadingState,
  formatActionableError,
  type PageSource,
} from "@/components/managed/PageState";
import { useManagedSession } from "@/components/managed/ManagedSessionProvider";
import { SupportViewAsButton } from "@/components/managed/SupportViewAsButton";
import { TabBar } from "@/components/managed/TabBar";
import { Button } from "@/components/ui/button";
import {
  changeManagedTeamMemberRole,
  fetchManagedTeam,
  inviteManagedTeamPerson,
  removeManagedTeamMember,
  revokeManagedTeamInvite,
} from "@/lib/managed/client";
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

type SeatInfo = {
  used: number;
  pendingInvites: number;
  limit: number | null;
  planName: string;
  unlimited: boolean;
};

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

function actorIsBillingAdmin(role: string): boolean {
  const r = role.trim().toLowerCase();
  return (
    r.includes("billing") || r === "owner" || r === "org admin" || r === "orgadmin" || r === "admin"
  );
}

export function TeamPage() {
  const session = useManagedSession();
  const showViewAs = actorCanViewAs(session.role);
  const canInvite = actorIsBillingAdmin(session.role);
  const [tab, setTab] = useState<Tab>("people");
  const [people, setPeople] = useState<ManagedTeamPerson[]>([]);
  const [groups, setGroups] = useState<TeamGroup[]>([]);
  const [roles, setRoles] = useState<TeamRole[]>([]);
  const [approvers, setApprovers] = useState<TeamApprover[]>([]);
  const [seats, setSeats] = useState<SeatInfo | null>(null);
  const [source, setSource] = useState<PageSource>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);
  const [managePersonId, setManagePersonId] = useState<string | null>(null);
  const [manageRole, setManageRole] = useState("member");
  const [manageBusy, setManageBusy] = useState(false);
  const [removingPersonId, setRemovingPersonId] = useState<string | null>(null);
  /** What to do with the person's private items: "", "delete", or the row id of who gets them. */
  const [privateItemsChoice, setPrivateItemsChoice] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  const reload = useCallback(() => {
    setSource("loading");
    setLoadError(null);
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchManagedTeam()
      .then((res) => {
        if (cancelled) return;
        setPeople([...res.people]);
        setGroups([...(res.groups as TeamGroup[])]);
        setRoles([...(res.roles as TeamRole[])]);
        setApprovers([...(res.approvers as TeamApprover[])]);
        setSeats(res.seats ?? null);
        setSource(res.source);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setPeople([]);
        setGroups([]);
        setRoles([]);
        setApprovers([]);
        setSeats(null);
        setSource("failed");
        setLoadError(
          formatActionableError(
            "Could not load team members.",
            err,
            "Check your connection and try again."
          )
        );
      });
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  const orgName = session.orgName || "your organization";
  const description =
    tab === "groups"
      ? "Groups appear here when directory sync is available. Use them to grant roles and to say who answers or approves what."
      : tab === "roles"
        ? "Roles decide what people can do in the console. Approval areas sit on top, set per rule in Review."
        : `Who's in ${orgName}, what they can do, and who can approve what agents ask for.`;

  const seatCopy = seats
    ? seats.unlimited
      ? `No seat limit (active ${seats.used}, pending invites ${seats.pendingInvites}).`
      : `${seats.planName}: ${seats.used + seats.pendingInvites} of ${seats.limit} seats in use (active ${seats.used}, pending invites ${seats.pendingInvites}).`
    : null;

  async function onInviteSubmit(e: React.FormEvent) {
    e.preventDefault();
    setInviteBusy(true);
    setInviteError(null);
    setInviteNotice(null);
    try {
      const res = await inviteManagedTeamPerson({
        email: inviteEmail,
        name: inviteName || undefined,
        role: inviteRole,
        sendEmail: true,
      });
      const normalizedEmail = inviteEmail.trim().toLowerCase();
      setInviteNotice(
        res.acceptUrl
          ? res.emailDryRun
            ? `Invite created for ${normalizedEmail}. Email delivery is in preview mode — share the invite link directly.`
            : `Invite email sent to ${normalizedEmail}. They must sign in as that email within 7 days.`
          : `Invite recorded for ${normalizedEmail}.`
      );
      setInviteEmail("");
      setInviteName("");
      setInviteOpen(false);
      reload();
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    } finally {
      setInviteBusy(false);
    }
  }

  async function onRevoke(inviteId: string) {
    setInviteError(null);
    try {
      await revokeManagedTeamInvite(inviteId);
      reload();
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    }
  }

  function openManage(person: ManagedTeamPerson) {
    setManagePersonId(person.id);
    setRemovingPersonId(null);
    const r = person.role.trim().toLowerCase();
    if (r.includes("billing")) setManageRole("billing_admin");
    else if (r.includes("manager")) setManageRole("manager");
    else setManageRole("member");
    setInviteError(null);
    setInviteNotice(null);
  }

  async function onChangeRole(person: ManagedTeamPerson) {
    setManageBusy(true);
    setInviteError(null);
    setInviteNotice(null);
    try {
      const changed = await changeManagedTeamMemberRole({
        memberTenantId: person.id,
        role: manageRole,
      });
      setInviteNotice(
        changed.identitySync === "failed"
          ? `Updated role for ${person.email}. The new role applies now, but our sign-in service did not record it. Save the role again later to retry.`
          : `Updated role for ${person.email}.`
      );
      setManagePersonId(null);
      reload();
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    } finally {
      setManageBusy(false);
    }
  }

  async function onRemoveMember(person: ManagedTeamPerson) {
    if (!privateItemsChoice) return;
    setManageBusy(true);
    setInviteError(null);
    setInviteNotice(null);
    try {
      await removeManagedTeamMember({
        memberTenantId: person.id,
        privateItems: privateItemsChoice === "delete" ? "delete" : "transfer",
        transferToUserId: privateItemsChoice === "delete" ? undefined : privateItemsChoice,
      });
      setInviteNotice(
        `Removed ${person.email}. Their sessions, API keys and computers no longer work.`
      );
      setManagePersonId(null);
      setRemovingPersonId(null);
      reload();
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    } finally {
      setManageBusy(false);
    }
  }

  return (
    <PageChrome
      crumbs={tab === "people" ? ["Team"] : ["Team", tab === "groups" ? "Groups" : "Roles"]}
      title="Team"
      description={description}
      actions={
        tab === "people" ? (
          canInvite ? (
            <Button
              type="button"
              variant="outline"
              data-testid="team-invite-people"
              onClick={() => {
                setInviteOpen((v) => !v);
                setInviteError(null);
              }}
            >
              Invite people
            </Button>
          ) : (
            <DisabledAction
              reason="Only billing admins can send invites"
              data-testid="team-invite-people"
            >
              Invite people
            </DisabledAction>
          )
        ) : undefined
      }
    >
      <p className="mb-3 text-xs text-slate-500" data-testid="team-data-source">
        Team source:{" "}
        {source === "loading"
          ? "…"
          : source === "failed"
            ? "not loaded"
            : source === "live"
              ? "Org roster"
              : "Sample data"}
      </p>
      {loadError ? (
        <PageErrorState
          title="Could not load Team"
          detail={loadError}
          nextStep="Check your connection and try again, or sign in again if your session expired."
          onRetry={reload}
          testId="team-load-error"
        />
      ) : null}
      {tab === "people" ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3 text-sm text-slate-700">
          <p>
            {seatCopy ??
              "Billing admins can invite teammates by email. Invites are single-use, expire within 7 days, and must be accepted while signed in as the invited address."}
          </p>
          <Link href="/settings" className="font-medium text-sky-700 hover:underline">
            Sign-in settings
          </Link>
        </div>
      ) : null}

      {inviteOpen && canInvite ? (
        <form
          onSubmit={(e) => void onInviteSubmit(e)}
          className="mb-4 space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
          data-testid="team-invite-form"
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block text-sm">
              <span className="text-slate-600">Email</span>
              <input
                required
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                data-testid="team-invite-email"
              />
            </label>
            <label className="block text-sm">
              <span className="text-slate-600">Name (optional)</span>
              <input
                type="text"
                value={inviteName}
                onChange={(e) => setInviteName(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
              />
            </label>
            <label className="block text-sm">
              <span className="text-slate-600">Role</span>
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                data-testid="team-invite-role"
              >
                <option value="member">Member</option>
                <option value="manager">Manager</option>
                <option value="billing_admin">Billing admin</option>
              </select>
            </label>
          </div>
          <p className="text-xs text-slate-500">
            Role cannot be higher than yours. Accepting requires the same email. Pending invites
            count toward the plan seat limit.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={inviteBusy} data-testid="team-invite-submit">
              {inviteBusy ? "Sending…" : "Send invite"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={inviteBusy}
              onClick={() => setInviteOpen(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}

      {inviteError ? (
        <PageErrorState
          title="Could not update team"
          detail={formatActionableError(inviteError)}
          nextStep="Check the email address, email delivery settings, or permissions and try again."
          onRetry={() => setInviteError(null)}
          testId="team-invite-error"
        />
      ) : null}
      {inviteNotice ? (
        <p className="mb-3 text-sm text-emerald-800" data-testid="team-invite-notice">
          {inviteNotice}
        </p>
      ) : null}

      <TabBar
        testIdPrefix="team-tab"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "people", label: "People", count: source === "failed" ? undefined : people.length },
          { id: "groups", label: "Groups", count: source === "failed" ? undefined : groups.length },
          { id: "roles", label: "Roles", count: source === "failed" ? undefined : roles.length },
        ]}
      />

      {tab === "groups" ? <GroupsPanel groups={groups} /> : null}
      {tab === "roles" ? <RolesPanel roles={roles} /> : null}

      {tab === "people" ? (
        <>
          {source === "loading" ? (
            <PageLoadingState label="Loading team members…" testId="team-loading" />
          ) : source === "failed" ? null : people.length === 0 ? (
            <p
              className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500"
              data-testid="team-empty"
            >
              No teammates listed yet. Billing admins can send an email invite — the invitee must
              sign in as that address to join.
            </p>
          ) : (
            <div
              role="region"
              aria-label="People"
              tabIndex={0}
              className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm"
            >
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
                          {person.invitePending && person.inviteId && canInvite ? (
                            <button
                              type="button"
                              className="inline-flex min-h-11 items-center text-sm font-medium text-rose-700 hover:underline"
                              data-testid={`team-revoke-${person.id}`}
                              onClick={() => void onRevoke(person.inviteId!)}
                            >
                              Revoke invite
                            </button>
                          ) : null}
                          {showViewAs &&
                          person.role !== "Org admin" &&
                          person.role !== "Owner" &&
                          person.role !== "Billing admin" &&
                          person.id !== session.userId ? (
                            <SupportViewAsButton
                              targetUserId={person.id}
                              targetEmail={person.email}
                              targetDisplayName={person.name}
                            />
                          ) : null}
                          {!person.invitePending && canInvite ? (
                            <button
                              type="button"
                              className="inline-flex min-h-11 items-center text-sm font-medium text-sky-700 hover:underline"
                              data-testid={`team-manage-${person.id}`}
                              onClick={() => openManage(person)}
                            >
                              Manage
                            </button>
                          ) : !person.invitePending ? (
                            <DisabledAction
                              asLink
                              reason="Only billing admins can manage members"
                              className="text-sky-400"
                              data-testid={`team-manage-${person.id}`}
                            >
                              Manage
                            </DisabledAction>
                          ) : null}
                        </div>
                        {managePersonId === person.id && canInvite && !person.invitePending ? (
                          <div
                            className="mt-3 space-y-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-3"
                            data-testid={`team-manage-panel-${person.id}`}
                          >
                            <label className="block text-sm">
                              <span className="text-slate-600">Role</span>
                              <select
                                value={manageRole}
                                onChange={(e) => setManageRole(e.target.value)}
                                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                                data-testid={`team-manage-role-${person.id}`}
                              >
                                <option value="member">Member</option>
                                <option value="manager">Manager</option>
                                <option value="billing_admin">Billing admin</option>
                              </select>
                            </label>
                            <p className="text-xs text-slate-500">
                              Role cannot be higher than yours. The last billing admin cannot be
                              demoted or removed.
                            </p>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                type="button"
                                size="sm"
                                disabled={manageBusy}
                                data-testid={`team-manage-save-${person.id}`}
                                onClick={() => void onChangeRole(person)}
                              >
                                {manageBusy ? "Saving…" : "Save role"}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={manageBusy}
                                className="text-rose-700"
                                data-testid={`team-manage-remove-${person.id}`}
                                onClick={() => {
                                  setPrivateItemsChoice("");
                                  setRemovingPersonId(person.id);
                                }}
                              >
                                Remove
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={manageBusy}
                                onClick={() => setManagePersonId(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                            {removingPersonId === person.id ? (
                              <fieldset
                                className="space-y-2 border-t border-slate-200 pt-3"
                                data-testid={`team-remove-panel-${person.id}`}
                              >
                                <legend className="sr-only">Remove {person.email}</legend>
                                <p className="text-sm text-slate-700">
                                  Removing {person.email} ends their sessions and stops their API
                                  keys, computers and open invites.
                                </p>
                                <label className="block text-sm">
                                  <span className="text-slate-600">
                                    What should happen to their private items?
                                  </span>
                                  <select
                                    value={privateItemsChoice}
                                    onChange={(e) => setPrivateItemsChoice(e.target.value)}
                                    className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                                    data-testid={`team-remove-private-${person.id}`}
                                  >
                                    <option value="" disabled>
                                      Choose…
                                    </option>
                                    {people
                                      .filter((p) => p.id !== person.id && !p.invitePending)
                                      .map((p) => (
                                        <option key={p.id} value={p.id}>
                                          Give them to {p.email}
                                        </option>
                                      ))}
                                    <option value="delete">Delete them</option>
                                  </select>
                                </label>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="text-rose-700"
                                  disabled={manageBusy || !privateItemsChoice}
                                  data-testid={`team-remove-confirm-${person.id}`}
                                  onClick={() => void onRemoveMember(person)}
                                >
                                  {manageBusy ? "Removing…" : "Remove from organization"}
                                </Button>
                              </fieldset>
                            ) : null}
                          </div>
                        ) : null}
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
