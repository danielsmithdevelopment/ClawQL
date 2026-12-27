import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOrg, inviteOrgMember, removeOrgMember, resetOrgCreditsForTests } from "./org.js";
import { resetCreditsLedgerForTests } from "./ledger.js";
import {
  acceptTeamInvite,
  assertInviteRoleWithinCeiling,
  createTeamInvite,
  hashTeamInviteToken,
  listTeamInvites,
  parseOrgMemberRole,
  resetOrgTeamInvitesForTests,
  resolveTeamInviteAcceptOrigin,
  revokeTeamInvite,
  teamInviteTokensEqual,
  TEAM_INVITE_MAX_TTL_MS,
} from "./team-invites.js";

describe("org team invites", () => {
  let home: string;
  let prevConsoleOrigin: string | undefined;
  let prevNodeEnv: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-team-inv-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    prevConsoleOrigin = process.env.CLAWQL_CONSOLE_ORIGIN;
    prevNodeEnv = process.env.NODE_ENV;
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://cloud.ontologiql.com";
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
    if (prevConsoleOrigin === undefined) delete process.env.CLAWQL_CONSOLE_ORIGIN;
    else process.env.CLAWQL_CONSOLE_ORIGIN = prevConsoleOrigin;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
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
  });

  it("rejects billing-admin rights granted by email alone", async () => {
    const { isOrgBillingAdmin } = await import("./team-invites.js");
    const org = await (await import("./org.js")).getOrg("acme", process.env);
    expect(org).toBeTruthy();
    expect(isOrgBillingAdmin(org!, { userId: "user_checkout_owner", email: "cfo@acme.com" })).toBe(
      false
    );
    await expect(
      createTeamInvite(
        {
          orgId: "acme",
          actorTenantId: "user_checkout_owner",
          actorEmail: "cfo@acme.com",
          email: "owner-invite@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/not_billing_admin/);
  });

  it("accepts an invite after the checkout owner member id is bound to the Supabase subject", async () => {
    const { bindOrgMemberUserId, createOrg } = await import("./org.js");
    await createOrg(
      {
        orgId: "bindco",
        billingAdminTenantId: "bindco:cfo",
        billingAdminEmail: "cfo@bindco.com",
        planId: "team",
        allowedEmailDomains: ["bindco.com"],
      },
      process.env
    );
    await bindOrgMemberUserId(
      {
        orgId: "bindco",
        fromMemberTenantId: "bindco:cfo",
        toMemberTenantId: "user_checkout_owner",
      },
      process.env
    );
    const created = await createTeamInvite(
      {
        orgId: "bindco",
        actorTenantId: "user_checkout_owner",
        actorEmail: "cfo@bindco.com",
        email: "owner-invite@bindco.com",
      },
      process.env
    );
    const ok = await acceptTeamInvite(
      {
        token: created.token,
        inviteId: created.invite.inviteId,
        acceptorTenantId: "user_invitee",
        acceptorEmail: "owner-invite@bindco.com",
      },
      process.env
    );
    expect(ok.invite.status).toBe("accepted");
    expect(
      ok.org.members.some((m) => m.email === "owner-invite@bindco.com" && m.status === "active")
    ).toBe(true);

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

  it("builds accept URLs from CLAWQL_CONSOLE_ORIGIN and ignores forged Host outside development", async () => {
    process.env.NODE_ENV = "production";
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://cloud.ontologiql.com";
    const forged = "https://evil.example";
    expect(resolveTeamInviteAcceptOrigin(process.env, { acceptBaseUrl: forged })).toBe(
      "https://cloud.ontologiql.com"
    );

    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        email: "phish@acme.com",
        acceptBaseUrl: forged,
      },
      process.env
    );
    expect(created.acceptUrl.startsWith("https://cloud.ontologiql.com/invite?")).toBe(true);
    expect(created.acceptUrl).not.toContain("evil.example");

    delete process.env.CLAWQL_CONSOLE_ORIGIN;
    expect(() => resolveTeamInviteAcceptOrigin(process.env, { acceptBaseUrl: forged })).toThrow(
      /CLAWQL_CONSOLE_ORIGIN required/
    );
    await expect(
      createTeamInvite(
        {
          orgId: "acme",
          actorTenantId: "cfo",
          email: "missing-origin@acme.com",
          acceptBaseUrl: forged,
        },
        process.env
      )
    ).rejects.toThrow(/CLAWQL_CONSOLE_ORIGIN required/);
  });

  it("allows acceptBaseUrl only in non-production when CLAWQL_CONSOLE_ORIGIN is unset", () => {
    process.env.NODE_ENV = "development";
    delete process.env.CLAWQL_CONSOLE_ORIGIN;
    expect(
      resolveTeamInviteAcceptOrigin(process.env, { acceptBaseUrl: "http://localhost:3000" })
    ).toBe("http://localhost:3000");
  });

  it("serializes concurrent creates so no invite is dropped", async () => {
    const results = await Promise.all([
      createTeamInvite(
        {
          orgId: "acme",
          actorTenantId: "cfo",
          email: "a@acme.com",
        },
        process.env
      ),
      createTeamInvite(
        {
          orgId: "acme",
          actorTenantId: "cfo",
          email: "b@acme.com",
        },
        process.env
      ),
    ]);
    expect(results).toHaveLength(2);
    const listed = await listTeamInvites({ orgId: "acme", status: "pending" }, process.env);
    expect(listed).toHaveLength(2);
    const emails = listed.map((i) => i.email).sort();
    expect(emails).toEqual(["a@acme.com", "b@acme.com"]);
  });

  it("serializes concurrent accepts of the same link so addMember runs once", async () => {
    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        email: "race@acme.com",
      },
      process.env
    );

    const outcomes = await Promise.allSettled([
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "racer-1",
          acceptorEmail: "race@acme.com",
        },
        process.env
      ),
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "racer-2",
          acceptorEmail: "race@acme.com",
        },
        process.env
      ),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === "rejected") {
      expect(String(rejected[0].reason)).toMatch(
        /invite_already_used|invite_not_pending|invite_not_found/
      );
    }

    const org = fulfilled[0]!.status === "fulfilled" ? fulfilled[0].value.org : null;
    expect(org).not.toBeNull();
    const raceMembers = org!.members.filter(
      (m) => m.email === "race@acme.com" && m.status === "active"
    );
    expect(raceMembers).toHaveLength(1);
  });

  it("revokes pending invites when the inviter leaves the org", async () => {
    await inviteOrgMember(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        email: "coadmin@acme.com",
        memberTenantId: "coadmin",
        allocationRoleId: "employee",
        orgRole: "billing_admin",
      },
      process.env
    );

    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "coadmin",
        actorEmail: "coadmin@acme.com",
        email: "pending@acme.com",
      },
      process.env
    );
    expect(created.invite.status).toBe("pending");

    await removeOrgMember(
      { orgId: "acme", actorTenantId: "cfo", memberTenantId: "coadmin" },
      process.env
    );

    const listed = await listTeamInvites({ orgId: "acme", status: "any" }, process.env);
    const row = listed.find((i) => i.inviteId === created.invite.inviteId);
    expect(row?.status).toBe("revoked");
    await expect(
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "pending-user",
          acceptorEmail: "pending@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/invite_revoked|invite_not_pending/);
  });

  it("normalizes mixed-case emails on invite creation and acceptance", async () => {
    const created = await createTeamInvite(
      {
        orgId: "acme",
        actorTenantId: "cfo",
        actorEmail: "CFO@ACME.COM",
        email: "Alice.Smith@ACME.COM",
        orgRole: "member",
      },
      process.env
    );
    expect(created.invite.email).toBe("alice.smith@acme.com");

    const accepted = await acceptTeamInvite(
      {
        token: created.token,
        inviteId: created.invite.inviteId,
        acceptorTenantId: "alice-1",
        acceptorEmail: "ALICE.SMITH@acme.com",
      },
      process.env
    );
    expect(accepted.invite.email).toBe("alice.smith@acme.com");
    expect(accepted.invite.status).toBe("accepted");

    // Reusing the same invite link fails with invite_already_used.
    await expect(
      acceptTeamInvite(
        {
          token: created.token,
          inviteId: created.invite.inviteId,
          acceptorTenantId: "alice-1",
          acceptorEmail: "alice.smith@acme.com",
        },
        process.env
      )
    ).rejects.toThrow(/invite_already_used/);
  });

  it("blocks disposable email domains and enforces invite-spam caps", async () => {
    await createOrg(
      {
        orgId: "openorg",
        billingAdminTenantId: "owner-1",
        billingAdminEmail: "owner@openorg.io",
        planId: "team",
      },
      process.env
    );

    await expect(
      createTeamInvite(
        {
          orgId: "openorg",
          actorTenantId: "owner-1",
          actorEmail: "owner@openorg.io",
          email: "spammer@MAILINATOR.COM",
        },
        process.env
      )
    ).rejects.toThrow(/disposable_email_blocked/);

    const spamEnv = {
      ...process.env,
      CLAWQL_TEAM_INVITE_MAX_PENDING: "2",
    };
    await createTeamInvite(
      {
        orgId: "openorg",
        actorTenantId: "owner-1",
        email: "one@openorg.io",
      },
      spamEnv
    );
    await createTeamInvite(
      {
        orgId: "openorg",
        actorTenantId: "owner-1",
        email: "two@openorg.io",
      },
      spamEnv
    );
    await expect(
      createTeamInvite(
        {
          orgId: "openorg",
          actorTenantId: "owner-1",
          email: "three@openorg.io",
        },
        spamEnv
      )
    ).rejects.toThrow(/invite_spam_limit/);
  });

  it("derives pending invite cap from org plan seat limit so a 100-seat plan allows >25 pending invites while keeping hourly spam protection", async () => {
    await createOrg(
      {
        orgId: "bigco",
        billingAdminTenantId: "owner-big",
        billingAdminEmail: "owner@bigco.io",
        planId: "team",
        seatLimit: 100,
      },
      process.env
    );

    // Send 30 (>25) pending invites without hitting a hardcoded 25-invite cap.
    for (let i = 1; i <= 30; i += 1) {
      const res = await createTeamInvite(
        {
          orgId: "bigco",
          actorTenantId: "owner-big",
          email: `member${i}@bigco.io`,
        },
        process.env
      );
      expect(res.invite.status).toBe("pending");
    }

    const pending = await listTeamInvites({ orgId: "bigco", status: "pending" }, process.env);
    expect(pending).toHaveLength(30);

    // Hourly invite-spam rate limit remains enforced even on large plans.
    await expect(
      createTeamInvite(
        {
          orgId: "bigco",
          actorTenantId: "owner-big",
          email: "member31@bigco.io",
        },
        { ...process.env, CLAWQL_TEAM_INVITE_ORG_MAX_PER_HOUR: "30" }
      )
    ).rejects.toThrow(/invite_spam_limit/);
  });
});
