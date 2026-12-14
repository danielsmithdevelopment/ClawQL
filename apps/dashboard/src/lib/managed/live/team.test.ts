import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrg, resetOrgCreditsForTests, resetOrgTeamInvitesForTests } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  acceptManagedTeamInviteEffect,
  inviteManagedTeamPersonEffect,
  listManagedTeamEffect,
  resetManagedTeamInvitesEffect,
  revokeManagedTeamInviteEffect,
} from "./team";
import type { ManagedSession } from "@/lib/managed/session";

describe("managed team live layer", () => {
  let home: string;

  beforeEach(async () => {
    await Effect.runPromise(resetManagedTeamInvitesEffect());
    home = await mkdtemp(join(tmpdir(), "clawql-dash-team-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    await resetOrgCreditsForTests(process.env);
    await resetOrgTeamInvitesForTests(process.env);
  });

  afterEach(async () => {
    delete process.env.CLAWQL_HOME;
    delete process.env.CLAWQL_CREDITS_ENABLED;
    delete process.env.CLAWQL_MANAGED_HOSTING;
    await rm(home, { recursive: true, force: true });
  });

  it("lists fixture people, groups, and roles", async () => {
    const listed = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "org_acme",
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(listed.source).toBe("fixture");
    expect(listed.people.some((p) => p.id === "dana")).toBe(true);
    expect(listed.groups.length).toBeGreaterThan(0);
    expect(listed.roles.some((r) => r.id === "admin")).toBe(true);
  });

  it("returns an empty live roster when org id is unset (no Acme fixture)", async () => {
    const listed = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "",
        env: {
          ...process.env,
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_MANAGED_ORG_ID: "",
          NODE_ENV: "production",
        },
      })
    );
    expect(listed.source).toBe("live");
    expect(listed.people).toEqual([]);
  });

  it("requires acceptance checkboxes before invite", async () => {
    const exit = await Effect.runPromiseExit(
      inviteManagedTeamPersonEffect({
        email: "new@acme.example",
        orgId: "org_acme",
        acceptCanApprove: true,
        acceptSecurityKeys: false,
        acceptAuditRecorded: true,
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("invites a person once acceptance is complete (fixture only)", async () => {
    const invited = await Effect.runPromise(
      inviteManagedTeamPersonEffect({
        email: "alex@acme.example",
        name: "Alex Rivera",
        role: "Member",
        orgId: "org_acme",
        acceptCanApprove: true,
        acceptSecurityKeys: true,
        acceptAuditRecorded: true,
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(invited.person.email).toBe("alex@acme.example");
    expect(invited.person.invitePending).toBe(true);
    const listed = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "org_acme",
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(listed.people.some((p) => p.email === "alex@acme.example")).toBe(true);

    // Org B does not see org A's invite.
    const other = await Effect.runPromise(
      listManagedTeamEffect({
        orgId: "org_other",
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(other.people.some((p) => p.email === "alex@acme.example")).toBe(false);
  });

  it("creates hashed live invites, enforces email match, and supports revoke", async () => {
    await createOrg(
      {
        orgId: "liveco",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@liveco.com",
        planId: "team",
        allowedEmailDomains: ["liveco.com"],
      },
      process.env
    );

    const session: ManagedSession = {
      mode: "mock",
      userId: "admin-1",
      email: "admin@liveco.com",
      displayName: "Admin",
      role: "Billing admin",
      initials: "A",
      orgId: "liveco",
      orgName: "Live Co",
      planLabel: "Team plan",
    };

    const invited = await Effect.runPromise(
      inviteManagedTeamPersonEffect({
        email: "joiner@liveco.com",
        role: "member",
        orgId: "liveco",
        session,
        acceptCanApprove: true,
        acceptSecurityKeys: true,
        acceptAuditRecorded: true,
        sendEmail: false,
        env: {
          ...process.env,
          CLAWQL_MANAGED_DATA_SOURCE: "live",
          CLAWQL_E2E_HARNESS: "",
          NODE_ENV: "production",
          CLAWQL_CONSOLE_ORIGIN: "https://cloud.clawql.com",
        },
      })
    );
    expect(invited.source).toBe("live");
    expect(invited.person.invitePending).toBe(true);
    expect(invited.acceptUrl).toContain("/invite?");
    expect(invited.acceptUrl).toContain("token=");
    expect(invited.acceptUrl?.startsWith("https://cloud.clawql.com/invite?")).toBe(true);
    expect(invited.acceptUrl).not.toContain("evil.example");

    const token = new URL(invited.acceptUrl!).searchParams.get("token")!;
    const inviteId = invited.person.inviteId!;

    const wrong = await Effect.runPromiseExit(
      acceptManagedTeamInviteEffect({
        token,
        inviteId,
        session: { ...session, userId: "other", email: "other@liveco.com" },
      })
    );
    expect(wrong._tag).toBe("Failure");
    if (wrong._tag === "Failure") {
      expect(String(wrong.cause)).toMatch(/email_mismatch/);
    }

    await Effect.runPromise(
      revokeManagedTeamInviteEffect({
        orgId: "liveco",
        inviteId,
        session,
      })
    );

    const afterRevoke = await Effect.runPromiseExit(
      acceptManagedTeamInviteEffect({
        token,
        inviteId,
        session: { ...session, userId: "joiner-1", email: "joiner@liveco.com" },
      })
    );
    expect(afterRevoke._tag).toBe("Failure");
  });
});
