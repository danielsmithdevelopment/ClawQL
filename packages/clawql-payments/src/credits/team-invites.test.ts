import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOrg, resetOrgCreditsForTests } from "./org.js";
import { resetCreditsLedgerForTests } from "./ledger.js";
import {
  acceptTeamInvite,
  assertInviteRoleWithinCeiling,
  createTeamInvite,
  hashTeamInviteToken,
  listTeamInvites,
  parseOrgMemberRole,
  resetOrgTeamInvitesForTests,
  revokeTeamInvite,
  teamInviteTokensEqual,
  TEAM_INVITE_MAX_TTL_MS,
} from "./team-invites.js";

describe("org team invites", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-team-inv-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    await resetCreditsLedgerForTests(process.env);
    await resetOrgCreditsForTests(process.env);
    await resetOrgTeamInvitesForTests(process.env);
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "cfo",
        billingAdminEmail: "cfo@acme.com",
        planId: "team",
        allowedEmailDomains: ["acme.com"],
      },
      process.env
    );
  });

  afterEach(async () => {
    delete process.env.CLAWQL_HOME;
    delete process.env.CLAWQL_CREDITS_ENABLED;
    delete process.env.CLAWQL_MANAGED_HOSTING;
    delete process.env.CLAWQL_TEAM_INVITE_TTL_MS;
    await rm(home, { recursive: true, force: true });
  });

  it("stores only a hash of the invite token", async () => {
    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        actorEmail: "cfo@acme.com",
        email: "intern@acme.com",
        orgRole: "member",
      },
      process.env
    );
    expect(created.token.length).toBeGreaterThan(20);
    expect(created.invite).not.toHaveProperty("tokenHash");
    expect(hashTeamInviteToken(created.token)).toMatch(/^[a-f0-9]{64}$/);
    expect(
      teamInviteTokensEqual(hashTeamInviteToken(created.token), hashTeamInviteToken(created.token))
    ).toBe(true);

    const listed = await listTeamInvites({ orgId: "acme", status: "pending" }, process.env);
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty("tokenHash");
    expect(JSON.stringify(listed)).not.toContain(created.token);
  });

  it("caps invite TTL at 7 days and rejects expired tokens", async () => {
    process.env.CLAWQL_TEAM_INVITE_TTL_MS = String(TEAM_INVITE_MAX_TTL_MS * 2);
    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        email: "soon@acme.com",
      },
      process.env
    );
    const expires = Date.parse(created.invite.expiresAt);
    const createdAt = Date.parse(created.invite.createdAt);
    expect(expires - createdAt).toBeLessThanOrEqual(TEAM_INVITE_MAX_TTL_MS);
    expect(expires - createdAt).toBeGreaterThan(TEAM_INVITE_MAX_TTL_MS - 5_000);

    // Force expiry in the store (token hash unchanged).
    const { readFile, writeFile } = await import("node:fs/promises");
    const { resolveOrgTeamInvitesPath } = await import("../config/paths.js");
    const path = resolveOrgTeamInvitesPath(process.env);
    const raw = JSON.parse(await readFile(path, "utf8")) as {
      invites: Record<string, { expiresAt: string; status: string }>;
    };
    raw.invites[created.invite.inviteId]!.expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(path, JSON.stringify(raw), "utf8");

    await expect(
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "intern1",
          acceptorEmail: "soon@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/invite_expired/);
  });

  it("requires acceptor email to match the invite", async () => {
    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        email: "match@acme.com",
      },
      process.env
    );
    await expect(
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "wrong",
          acceptorEmail: "other@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/email_mismatch/);

    const ok = await acceptTeamInvite(
      {
        token: created.token,
        inviteId: created.invite.inviteId,
        acceptorTenantId: "ok-user",
        acceptorEmail: "Match@acme.com",
      },
      process.env
    );
    expect(ok.invite.status).toBe("accepted");
    expect(ok.org.members.some((m) => m.email === "match@acme.com" && m.status === "active")).toBe(
      true
    );

    await expect(
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "again",
          acceptorEmail: "match@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/invite_already_used|invite_not_pending|invite_not_found/);
  });

  it("enforces role ceiling vs inviter", () => {
    expect(() => assertInviteRoleWithinCeiling("member", "manager")).toThrow(/higher/);
    expect(() => assertInviteRoleWithinCeiling("manager", "billing_admin")).toThrow(/higher/);
    expect(() => assertInviteRoleWithinCeiling("billing_admin", "manager")).not.toThrow();
    expect(parseOrgMemberRole("Org admin")).toBe("billing_admin");
    expect(parseOrgMemberRole("billing_admin")).toBe("billing_admin");
    expect(parseOrgMemberRole("Manager")).toBe("manager");
  });

  it("refuses non-billing-admin creators and supports revoke", async () => {
    await expect(
      createTeamInvite(
        {
          orgId: "acme",
          actorTenantId: "intern",
          actorEmail: "intern@acme.com",
          email: "x@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/not_billing_admin/);

    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        email: "revoke-me@acme.com",
      },
      process.env
    );
    const revoked = await revokeTeamInvite(
      {
        orgId: "acme",
        inviteId: created.invite.inviteId,
        actorTenantId: "cfo",
        actorEmail: "cfo@acme.com",
      },
      process.env
    );
    expect(revoked.status).toBe("revoked");
    await expect(
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "u1",
          acceptorEmail: "revoke-me@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/invite_revoked|invite_not_pending/);
  });
});
