import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssuedApiKeyStore } from "clawql-auth";
import { POST as postTeamRoute } from "@/app/api/managed/team/route";
import {
  addOrgMember,
  createOrg,
  getOrg,
  resetOrgCreditsForTests,
  resetOrgTeamInvitesForTests,
} from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { damageState } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  acceptManagedTeamInviteEffect,
  changeManagedTeamMemberRoleEffect,
  inviteManagedTeamPersonEffect,
  listManagedTeamEffect,
  removeManagedTeamMemberEffect,
  resetManagedTeamInvitesEffect,
  revokeManagedTeamInviteEffect,
} from "./team";
import {
  endAllConsoleSessionsForUserEffect,
  loadOrInitConsoleSessionsEffect,
} from "./console-sessions";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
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
          CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        },
      })
    );
    expect(invited.source).toBe("live");
    expect(invited.person.invitePending).toBe(true);
    expect(invited.acceptUrl).toContain("/invite?");
    expect(invited.acceptUrl).toContain("token=");
    expect(invited.acceptUrl?.startsWith("https://cloud.ontologiql.com/invite?")).toBe(true);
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

  it("changes role with ceiling and refuses demoting the last billing admin", async () => {
    await createOrg(
      {
        orgId: "roleco",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@roleco.com",
        planId: "team",
        allowedEmailDomains: ["roleco.com"],
      },
      process.env
    );
    await addOrgMember(
      {
        orgId: "roleco",
        actorTenantId: "admin-1",
        memberTenantId: "member-1",
        email: "member@roleco.com",
        allocationRoleId: "employee",
        orgRole: "member",
      },
      process.env
    );

    const session: ManagedSession = {
      mode: "mock",
      userId: "admin-1",
      email: "admin@roleco.com",
      displayName: "Admin",
      role: "Billing admin",
      initials: "A",
      orgId: "roleco",
      orgName: "Role Co",
      planLabel: "Team plan",
    };

    const changed = await Effect.runPromise(
      changeManagedTeamMemberRoleEffect({
        orgId: "roleco",
        memberTenantId: "member-1",
        role: "manager",
        session,
      })
    );
    expect(changed.role).toBe("manager");
    const org = await getOrg("roleco", process.env);
    expect(org?.members.find((m) => m.memberTenantId === "member-1")?.orgRole).toBe("manager");

    const lastAdmin = await Effect.runPromiseExit(
      changeManagedTeamMemberRoleEffect({
        orgId: "roleco",
        memberTenantId: "admin-1",
        role: "member",
        session,
      })
    );
    expect(lastAdmin._tag).toBe("Failure");
    if (lastAdmin._tag === "Failure") {
      expect(String(lastAdmin.cause)).toMatch(/last billing admin/i);
    }
  });

  it("remove revokes API keys and ends console sessions", async () => {
    await createOrg(
      {
        orgId: "kickco",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@kickco.com",
        planId: "team",
        allowedEmailDomains: ["kickco.com"],
      },
      process.env
    );
    await addOrgMember(
      {
        orgId: "kickco",
        actorTenantId: "admin-1",
        memberTenantId: "member-1",
        email: "member@kickco.com",
        allocationRoleId: "employee",
        orgRole: "member",
      },
      process.env
    );

    const env = {
      ...process.env,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_ORG_ID: "kickco",
    };

    const keysPath = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: "kickco",
        segments: ["Auth", "api-keys.json"],
        env,
      })
    );
    const store = createIssuedApiKeyStore({ path: keysPath });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "member-1",
        orgId: "kickco",
        label: "member-bot",
        scope: ["execute"],
      })
    );

    const memberSession: ManagedSession = {
      mode: "mock",
      userId: "member-1",
      email: "member@kickco.com",
      displayName: "Member",
      role: "Member",
      initials: "M",
      orgId: "kickco",
      orgName: "Kick Co",
      planLabel: "Team plan",
    };
    const req = new Request("https://cloud.ontologiql.com/home", {
      headers: { "user-agent": "Mozilla/5.0 (Macintosh)" },
    });
    await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({
        session: memberSession,
        req,
        env,
      })
    );

    const beforeValidate = await Effect.runPromise(store.validate(issued.secret));
    expect(beforeValidate.ok).toBe(true);

    const adminSession: ManagedSession = {
      mode: "mock",
      userId: "admin-1",
      email: "admin@kickco.com",
      displayName: "Admin",
      role: "Billing admin",
      initials: "A",
      orgId: "kickco",
      orgName: "Kick Co",
      planLabel: "Team plan",
    };

    const removed = await Effect.runPromise(
      removeManagedTeamMemberEffect({
        orgId: "kickco",
        memberTenantId: "member-1",
        session: adminSession,
        env,
      })
    );
    expect(removed.revokedKeyIds).toContain(issued.record.id);
    expect(removed.endedSessions).toBeGreaterThanOrEqual(1);
    // No Supabase service role in this fixture — IdP revoke is skipped, never silent.
    expect(removed.idpSessionRevoke.status).toBe("skipped");

    const afterValidate = await Effect.runPromise(store.validate(issued.secret));
    expect(afterValidate.ok).toBe(false);
    if (!afterValidate.ok) {
      expect(afterValidate.reason).toBe("revoked");
    }

    const sessions = await Effect.runPromise(
      endAllConsoleSessionsForUserEffect({
        orgId: "kickco",
        userId: "member-1",
        actorLabel: "test",
        env,
        audit: false,
      })
    );
    // Already ended on remove — second pass finds nothing active.
    expect(sessions.ended).toBe(0);

    const org = await getOrg("kickco", process.env);
    expect(org?.members.find((m) => m.memberTenantId === "member-1")?.status).toBe("left");

    const lastAdmin = await Effect.runPromiseExit(
      removeManagedTeamMemberEffect({
        orgId: "kickco",
        memberTenantId: "admin-1",
        session: adminSession,
        env,
      })
    );
    expect(lastAdmin._tag).toBe("Failure");
    if (lastAdmin._tag === "Failure") {
      expect(String(lastAdmin.cause)).toMatch(/last billing admin/i);
    }
  });

  it("surfaces IdP admin logout 404 in remove result (no silent swallow)", async () => {
    await createOrg(
      {
        orgId: "idperr",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@idperr.com",
        planId: "team",
        allowedEmailDomains: ["idperr.com"],
      },
      process.env
    );
    await addOrgMember(
      {
        orgId: "idperr",
        actorTenantId: "admin-1",
        memberTenantId: "member-1",
        email: "member@idperr.com",
        allocationRoleId: "employee",
        orgRole: "member",
      },
      process.env
    );

    const hits: string[] = [];
    const server: Server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url ?? ""}`);
      if (req.method === "PUT" && req.url?.includes("/auth/v1/admin/users/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.method === "POST" && req.url?.includes("/logout")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no listen address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const env = {
        ...process.env,
        CLAWQL_MANAGED_DATA_SOURCE: "live",
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_MANAGED_ORG_ID: "idperr",
        CLAWQL_SUPABASE_URL: baseUrl,
        CLAWQL_SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
      };
      const adminSession: ManagedSession = {
        mode: "mock",
        userId: "admin-1",
        email: "admin@idperr.com",
        displayName: "Admin",
        role: "Billing admin",
        initials: "A",
        orgId: "idperr",
        orgName: "IdP Err",
        planLabel: "Team plan",
      };

      const removed = await Effect.runPromise(
        removeManagedTeamMemberEffect({
          orgId: "idperr",
          memberTenantId: "member-1",
          session: adminSession,
          env,
        })
      );

      expect(removed.idpSessionRevoke.status).toBe("not_found");
      if (removed.idpSessionRevoke.status === "not_found") {
        expect(removed.idpSessionRevoke.detail).toBe("idp_logout_http_404");
      }
      expect(hits.some((h) => h.includes("/logout"))).toBe(true);
      expect(
        errorSpy.mock.calls.some((args) =>
          String(args[0] ?? "").includes("session revoke at IdP failed")
        )
      ).toBe(true);
    } finally {
      errorSpy.mockRestore();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("fails member removal loudly (unit + HTTP 503 wire) when the identity store errors instead of leaving alias access active", async () => {
    await createOrg({
      orgId: "idfail",
      billingAdminTenantId: "admin-1",
      billingAdminEmail: "admin@idfail.com",
      planId: "internal",
    });
    await addOrgMember({
      orgId: "idfail",
      actorTenantId: "admin-1",
      memberTenantId: "usr_member_alias_1",
      allocationRoleId: "staff",
      orgRole: "member",
      email: "member@idfail.com",
    });

    // Inject a real identity store read error (corrupt JSON at $CLAWQL_HOME/Auth/identities.json).
    await mkdir(join(home, "Auth"), { recursive: true });
    await damageState(
      join(home, "Auth", "identities.json"),
      process.env,
      "{corrupt-identities-json"
    );

    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_ORG_ID: "idfail",
    };
    const adminSession: ManagedSession = {
      mode: "mock",
      userId: "admin-1",
      email: "admin@idfail.com",
      displayName: "Admin",
      role: "Billing admin",
      initials: "A",
      orgId: "idfail",
      orgName: "Id Fail",
      planLabel: "Internal plan",
    };

    // 1. Unit check: removeManagedTeamMemberEffect fails loudly and leaves member active.
    const exit = await Effect.runPromiseExit(
      removeManagedTeamMemberEffect({
        orgId: "idfail",
        memberTenantId: "usr_member_alias_1",
        session: adminSession,
        env,
      })
    );
    expect(exit._tag).toBe("Failure");
    const orgAfterUnit = await getOrg("idfail", env);
    const memberStillActive = orgAfterUnit?.members.find(
      (m) => m.memberTenantId === "usr_member_alias_1"
    );
    expect(memberStillActive?.status).toBe("active");

    // A role change needs the same lookup, so it must also leave the member as they were.
    const roleExit = await Effect.runPromiseExit(
      changeManagedTeamMemberRoleEffect({
        orgId: "idfail",
        memberTenantId: "usr_member_alias_1",
        role: "manager",
        session: adminSession,
        env,
      })
    );
    expect(roleExit._tag).toBe("Failure");
    const orgAfterRole = await getOrg("idfail", env);
    expect(
      orgAfterRole?.members.find((m) => m.memberTenantId === "usr_member_alias_1")?.orgRole
    ).toBe("member");

    // 2. Wire check: POST /api/managed/team { action: "remove" } returns HTTP 503 and does NOT report removal.
    const prevSurface = process.env.CLAWQL_CONSOLE_SURFACE;
    const prevDataSource = process.env.CLAWQL_MANAGED_DATA_SOURCE;
    const prevOrgId = process.env.CLAWQL_MANAGED_ORG_ID;
    const prevMock = process.env.CLAWQL_MANAGED_AUTH_MOCK;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevSupaAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const stubServer = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/auth/v1/user") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "admin-1",
            email: "admin@idfail.com",
            email_verified: true,
            app_metadata: { org_id: "idfail", org_name: "Id Fail", role: "Billing admin" },
            user_metadata: { full_name: "Admin" },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
    const stubAddr = stubServer.address();
    if (!stubAddr || typeof stubAddr === "string") throw new Error("no stub addr");
    try {
      process.env.CLAWQL_CONSOLE_SURFACE = "managed";
      process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
      process.env.CLAWQL_MANAGED_ORG_ID = "idfail";
      process.env.CLAWQL_MANAGED_AUTH_MOCK = "0";
      process.env.NODE_ENV = "test";
      process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${stubAddr.port}`;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon";

      const req = new Request("http://127.0.0.1:3040/api/managed/team", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3040",
          authorization: "Bearer tok-admin-idfail",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "remove",
          memberTenantId: "usr_member_alias_1",
        }),
      });
      const res = await postTeamRoute(req);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { ok?: boolean; error?: string };
      expect(body.ok).not.toBe(true);
      expect(body.error).toBe("identity_store_unavailable");

      const orgAfterWire = await getOrg("idfail", env);
      expect(
        orgAfterWire?.members.find((m) => m.memberTenantId === "usr_member_alias_1")?.status
      ).toBe("active");
    } finally {
      if (prevSurface === undefined) delete process.env.CLAWQL_CONSOLE_SURFACE;
      else process.env.CLAWQL_CONSOLE_SURFACE = prevSurface;
      if (prevDataSource === undefined) delete process.env.CLAWQL_MANAGED_DATA_SOURCE;
      else process.env.CLAWQL_MANAGED_DATA_SOURCE = prevDataSource;
      if (prevOrgId === undefined) delete process.env.CLAWQL_MANAGED_ORG_ID;
      else process.env.CLAWQL_MANAGED_ORG_ID = prevOrgId;
      if (prevMock === undefined) delete process.env.CLAWQL_MANAGED_AUTH_MOCK;
      else process.env.CLAWQL_MANAGED_AUTH_MOCK = prevMock;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevSupaUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupaUrl;
      if (prevSupaAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupaAnon;
      await new Promise<void>((resolve, reject) =>
        stubServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
