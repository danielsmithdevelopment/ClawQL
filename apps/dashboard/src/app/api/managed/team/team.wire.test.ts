/**
 * Team rows of the launch test plan, through the real routes: people join by accepting
 * an invite, so every id on the org record is the one the product really stores.
 */
import path from "node:path";

import { createIssuedApiKeyStore, resetAbuseProtectionStateForTests } from "clawql-auth";
import { createOrg, resetOrgCreditsForTests, resetOrgTeamInvitesForTests } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  listSupportAuditRuntimeEffect,
  resetImpersonationForTestsEffect,
} from "@/lib/managed/live/impersonation";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import { makeClawqlHome } from "@/test-utils/d6b-wire-harness";
import {
  startSupabaseAuthFake,
  type FakeAuthUser,
  type SupabaseAuthFake,
} from "@/test-utils/supabase-auth-fake";

const ORIGIN = "https://cloud.ontologiql.com";
const ORG_A = "org_team_a";
const ORG_B = "org_team_b";

const COMPUTER = {
  agents: [{ id: "claude", label: "Claude", available: true, reason: null }],
  projects: [{ id: "proj_1", name: "App" }],
  sandbox: "none",
  localModel: null,
  runnerVersion: "0.1.0",
  protocolVersion: 1,
};

type Person = { readonly user: FakeAuthUser; readonly token: string };

describe("team routes: invites, roles and removal", () => {
  const savedEnv = { ...process.env };
  let auth: SupabaseAuthFake;
  let home: string;
  let ana: Person;

  beforeEach(async () => {
    resetManagedRateLimitBucketsForTests();
    resetAbuseProtectionStateForTests();
    await Effect.runPromise(resetImpersonationForTestsEffect());
    auth = await startSupabaseAuthFake();
    home = await makeClawqlHome("clawql-team-wire-");
    Object.assign(process.env, {
      NODE_ENV: "development",
      CLAWQL_HOME: home,
      CLAWQL_OBSIDIAN_VAULT_PATH: home,
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_WORM_ENABLED: "1",
      CLAWQL_WORM_LOCAL: "memory",
      CLAWQL_WORM_REMOTE: "memory",
      CLAWQL_WORM_RECONCILE_MS: "0",
      CLAWQL_CONSOLE_ORIGIN: ORIGIN,
      CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
      CLAWQL_DASHBOARD_ALLOWED_HOSTS: "cloud.ontologiql.com",
      CLAWQL_RATE_LIMIT_HMAC_SECRET: "team-wire-hmac-secret-0123456789abcdef",
      CLAWQL_CONSOLE_RATE_LIMIT_TEAM_INVITE_PER_MIN: "100",
      NEXT_PUBLIC_SUPABASE_URL: auth.baseUrl,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: auth.anonKey,
      CLAWQL_SUPABASE_SERVICE_ROLE_KEY: auth.serviceKey,
    });
    delete process.env.CLAWQL_E2E_HARNESS;
    delete process.env.CLAWQL_MANAGED_AUTH_MOCK;
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    delete process.env.CLAWQL_DESKTOP_MODE;
    await resetOrgCreditsForTests(process.env);
    await resetOrgTeamInvitesForTests(process.env);
    ana = await newOrg(ORG_A, "ana@team-a.test", "Ana Admin");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    await auth.close();
  });

  function signIn(user: FakeAuthUser): Person {
    return { user, token: auth.signIn(user.id).accessToken };
  }

  async function newOrg(
    orgId: string,
    email: string,
    name: string,
    opts: { planId?: string; seatLimit?: number } = {}
  ): Promise<Person> {
    const user = auth.addUser({
      email,
      app_metadata: { org_id: orgId, org_name: orgId, role: "Billing admin" },
      user_metadata: { full_name: name },
    });
    await createOrg(
      {
        orgId,
        billingAdminTenantId: user.id,
        billingAdminEmail: email,
        planId: opts.planId ?? "internal",
        ...(opts.seatLimit ? { seatLimit: opts.seatLimit } : {}),
      } as Parameters<typeof createOrg>[0],
      process.env
    );
    return signIn(user);
  }

  function request(path: string, who: Person, body?: unknown): Request {
    return new Request(`${ORIGIN}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        host: "cloud.ontologiql.com",
        origin: ORIGIN,
        "content-type": "application/json",
        authorization: `Bearer ${who.token}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  type Reply = { status: number; body: Record<string, unknown> };
  async function reply(res: Response): Promise<Reply> {
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function team(who: Person, body?: unknown): Promise<Reply> {
    const route = await import("./route");
    const req = request("/api/managed/team", who, body);
    return reply(body === undefined ? await route.GET(req) : await route.POST(req));
  }

  const invite = (who: Person, email: string, role = "member") =>
    team(who, {
      email,
      role,
      acceptCanApprove: true,
      acceptSecurityKeys: true,
      acceptAuditRecorded: true,
    });

  async function accept(who: Person, acceptUrl: unknown): Promise<Reply> {
    const { POST } = await import("./accept/route");
    const url = new URL(String(acceptUrl));
    return reply(
      await POST(
        request("/api/managed/team/accept", who, {
          token: url.searchParams.get("token"),
          inviteId: url.searchParams.get("invite_id"),
        })
      )
    );
  }

  /** Invite a new person, sign them in, and accept as they would. */
  async function join(
    admin: Person,
    email: string,
    role = "member",
    name = email.split("@")[0]!
  ): Promise<Person> {
    const invited = await invite(admin, email, role);
    expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    const person = signIn(auth.addUser({ email, user_metadata: { full_name: name } }));
    const accepted = await accept(person, invited.body.acceptUrl);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    return person;
  }

  type Row = { id: string; email: string; role: string; invitePending?: boolean };
  async function rows(who: Person): Promise<Row[]> {
    const listed = await team(who);
    expect(listed.status).toBe(200);
    return listed.body.people as Row[];
  }
  const rowFor = async (who: Person, email: string) =>
    (await rows(who)).find((row) => row.email === email);

  /** Real email provider calls, stopped at the network. */
  function captureInviteEmails() {
    Object.assign(process.env, {
      CLAWQL_TEAM_INVITE_EMAIL: "1",
      CLAWQL_TEAM_INVITE_EMAIL_DRY_RUN: "0",
      CLAWQL_TEAM_INVITE_EMAIL_PROVIDER: "resend",
      CLAWQL_TEAM_INVITE_EMAIL_RESEND_API_KEY: "re_test",
    });
    const sent: { to: string[]; text: string; html: string }[] = [];
    const network = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== "https://api.resend.com/emails") return network(input, init);
      const body = JSON.parse(String(init?.body)) as { to: string | string[] };
      sent.push({ ...body, to: [body.to].flat() } as (typeof sent)[number]);
      return Response.json({ id: "re_1" });
    });
    return sent;
  }

  const auditFor = async (orgId: string, action: string) =>
    (await Effect.runPromise(listSupportAuditRuntimeEffect(orgId))).filter(
      (e) => e.action === action
    );

  it("TEAM-01: the invite email arrives with a link that works, and the invite shows as pending", async () => {
    const mail = captureInviteEmails();
    const invited = await team(ana, {
      email: "max@team-a.test",
      role: "member",
      acceptCanApprove: true,
      acceptSecurityKeys: true,
      acceptAuditRecorded: true,
      sendEmail: true,
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toEqual(["max@team-a.test"]);
    expect(await rowFor(ana, "max@team-a.test")).toMatchObject({ invitePending: true });
    expect(await auditFor(ORG_A, "team.invite")).toMatchObject([
      { actor: "Ana Admin", outcome: "Invited max@team-a.test as member" },
    ]);

    const inText = /https:\/\/\S+\/invite\?\S+/.exec(mail[0]!.text)?.[0];
    const inHtml = /href="([^"]+\/invite\?[^"]+)"/.exec(mail[0]!.html)?.[1]?.replace(/&amp;/g, "&");
    expect(inText).toBeTruthy();
    expect(inHtml).toBe(inText);
    const max = signIn(auth.addUser({ email: "max@team-a.test" }));
    expect((await accept(max, inText)).status).toBe(200);
    expect((await rowFor(ana, "max@team-a.test"))?.invitePending).toBeFalsy();
  });

  it("TEAM-07: a member's invite is refused and nothing is created", async () => {
    const max = await join(ana, "max@team-a.test");
    const mia = await join(ana, "mia@team-a.test", "manager");
    for (const who of [max, mia]) {
      expect((await invite(who, "friend@team-a.test")).status).toBe(403);
    }
    expect(await rowFor(ana, "friend@team-a.test")).toBeUndefined();
  });

  it("TEAM-08: nobody can invite someone to a role above their own", async () => {
    const mia = await join(ana, "mia@team-a.test", "manager");
    expect((await invite(mia, "boss@team-a.test", "billing_admin")).status).toBe(403);
    expect(await rowFor(ana, "boss@team-a.test")).toBeUndefined();
  });

  it("TEAM-09: an invite past the plan's seats is refused with a message about upgrading", async () => {
    const small = await newOrg(ORG_B, "bo@team-b.test", "Bo", { seatLimit: 3 });
    await join(small, "one@team-b.test");
    expect((await invite(small, "two@team-b.test")).status).toBe(200);
    const over = await invite(small, "three@team-b.test");
    expect(over).toMatchObject({ status: 400, body: { error: "seat_limit" } });
    expect(over.body.detail).toBe(
      "All 3 seats on your plan are taken, counting invites that are still open. Upgrade your plan to invite more people."
    );
    expect(await rowFor(small, "three@team-b.test")).toBeUndefined();
  });

  it("TEAM-10: two admins inviting at the same moment both get a working invite", async () => {
    const amy = await join(ana, "amy@team-a.test", "billing_admin");
    const both = await Promise.all([
      invite(ana, "first@team-a.test"),
      invite(amy, "second@team-a.test"),
    ]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(
      (await rows(ana))
        .filter((r) => r.invitePending)
        .map((r) => r.email)
        .sort()
    ).toEqual(["first@team-a.test", "second@team-a.test"]);
    for (const [i, email] of ["first@team-a.test", "second@team-a.test"].entries()) {
      const person = signIn(auth.addUser({ email }));
      expect((await accept(person, both[i]!.body.acceptUrl)).status).toBe(200);
      expect(await rowFor(ana, email)).toMatchObject({ role: "Member" });
    }
  });

  it("TEAM-13: only an admin can change a role, so nobody is raised above the person asking", async () => {
    await join(ana, "max@team-a.test");
    const mia = await join(ana, "mia@team-a.test", "manager");
    const max = (await rowFor(ana, "max@team-a.test"))!;
    for (const role of ["member", "manager", "billing_admin"]) {
      const refused = await team(mia, { action: "change_role", memberTenantId: max.id, role });
      expect(refused.status, role).toBe(403);
    }
    expect((await rowFor(ana, "max@team-a.test"))?.role).toBe("Member");
  });

  it("TEAM-16: an inviter who loses admin rights has their open invites revoked", async () => {
    const amy = await join(ana, "amy@team-a.test", "billing_admin");
    const fromAmy = await invite(amy, "guest@team-a.test");
    const fromAna = await invite(ana, "other@team-a.test");
    const amyRow = (await rowFor(ana, "amy@team-a.test"))!;
    const demoted = await team(ana, {
      action: "change_role",
      memberTenantId: amyRow.id,
      role: "member",
    });
    expect(demoted.status).toBe(200);
    expect(await rowFor(ana, "guest@team-a.test")).toBeUndefined();
    expect(await rowFor(ana, "other@team-a.test")).toMatchObject({ invitePending: true });

    const guest = signIn(auth.addUser({ email: "guest@team-a.test" }));
    expect(await accept(guest, fromAmy.body.acceptUrl)).toMatchObject({
      status: 400,
      body: { error: "invite_revoked" },
    });
    const other = signIn(auth.addUser({ email: "other@team-a.test" }));
    expect((await accept(other, fromAna.body.acceptUrl)).status).toBe(200);
  });

  describe("TEAM-14: removing a person", () => {
    let max: Person;
    let maxRow: Row;

    async function uploadPrivate(who: Person, name: string, text: string): Promise<string> {
      const { POST } = await import("../memory/route");
      const form = new FormData();
      form.set("file", new File([text], name, { type: "text/plain" }));
      form.set("visibility", "private");
      const req = request("/api/managed/memory", who, {});
      const headers = new Headers(req.headers);
      headers.delete("content-type");
      const saved = await reply(
        await POST(new Request(req.url, { method: "POST", headers, body: form }))
      );
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      return String(saved.body.notePath);
    }

    async function canOpen(who: Person, notePath: string): Promise<boolean> {
      const { GET } = await import("../memory/route");
      const res = await GET(request(`/api/managed/memory?id=${encodeURIComponent(notePath)}`, who));
      return res.status === 200;
    }

    async function documentNames(who: Person): Promise<string[]> {
      const { GET } = await import("../documents/route");
      const listed = await reply(await GET(request("/api/managed/documents", who)));
      return (listed.body.documents as { name: string }[]).map((d) => d.name);
    }

    const remove = (body: Record<string, unknown> = {}) =>
      team(ana, { action: "remove", memberTenantId: maxRow.id, ...body });

    beforeEach(async () => {
      process.env.CLAWQL_MEMORY_DB = "0";
      max = await join(ana, "max@team-a.test");
      maxRow = (await rowFor(ana, "max@team-a.test"))!;
    });

    it.each([
      ["takes them out of the company", "ok" as const, 403],
      ["is not answering", 500 as const, 401],
    ])(
      "ends the person's session, API key, computer and open invites at once when the identity service %s",
      async (_label, identity, consoleRefusal) => {
        // Max was an admin for a while: that is how a person comes to have keys and invites.
        const setRole = (role: string) =>
          team(ana, { action: "change_role", memberTenantId: maxRow.id, role });
        expect((await setRole("billing_admin")).status).toBe(200);
        const keysRoute = await import("../keys/route");
        const runnersRoute = await import("../runners/route");
        const { POST: pair } = await import("@/app/api/runner/v1/pair/route");
        const { POST: hello } = await import("@/app/api/runner/v1/hello/route");
        const { GET: documents } = await import("../documents/route");

        const issued = await reply(
          await keysRoute.POST(
            request("/api/managed/keys", max, { action: "issue", name: "Max laptop" })
          )
        );
        expect(issued.status, JSON.stringify(issued.body)).toBe(200);
        const keyWorks = async () =>
          Effect.runPromise(
            createIssuedApiKeyStore({
              path: path.join(home, "orgs", ORG_A, "Auth", "api-keys.json"),
            }).validate(String(issued.body.secret))
          ).then((r) => r.ok);

        const code = await reply(
          await runnersRoute.POST(request("/api/managed/runners", max, { action: "issue_code" }))
        );
        const paired = await reply(
          await pair(
            request("/api/runner/v1/pair", max, {
              code: code.body.code,
              label: "Max's Mac",
              platform: "darwin",
              runnerVersion: "1.0.0",
            })
          )
        );
        expect(paired.status, JSON.stringify(paired.body)).toBe(200);
        const computer: Person = { user: max.user, token: String(paired.body.token) };
        const computerAnswer = async () =>
          (await hello(request("/api/runner/v1/hello", computer, { capabilities: COMPUTER })))
            .status;
        const { POST: enforce } = await import("@/app/session/enforce/route");
        expect((await enforce(request("/session/enforce", max, {}))).status).toBe(200);
        const consoleAnswer = async () =>
          (await documents(request("/api/managed/documents", max))).status;

        const guestInvite = await invite(max, "guest@team-a.test");
        expect([await consoleAnswer(), await keyWorks(), await computerAnswer()]).toEqual([
          200,
          true,
          200,
        ]);

        vi.spyOn(console, "error").mockImplementation(() => undefined);
        auth.adminUpdates = identity;
        const removed = await remove();
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
        expect(removed.body.endedSessions).toBe(1);
        expect([await consoleAnswer(), await keyWorks(), await computerAnswer()]).toEqual([
          consoleRefusal,
          false,
          401,
        ]);
        const guest = signIn(auth.addUser({ email: "guest@team-a.test" }));
        expect((await accept(guest, guestInvite.body.acceptUrl)).body.error).toBe("invite_revoked");
        expect(await rowFor(ana, "max@team-a.test")).toBeUndefined();
        expect(max.user.app_metadata.org_id).toBe(identity === "ok" ? undefined : ORG_A);
        const entries = await auditFor(ORG_A, "team.member.remove");
        expect(entries).toHaveLength(1);
        expect(entries[0]!.actor).toBe("Ana Admin");
      }
    );

    it("asks what to do with private items, and removes nobody until that is answered", async () => {
      const note = await uploadPrivate(max, "plan.txt", "max-private-plan unique");
      const asked = await remove();
      expect(asked).toMatchObject({
        status: 409,
        body: { error: "private_items_choice_required" },
      });
      expect(await rowFor(ana, "max@team-a.test")).toBeDefined();
      expect(await canOpen(max, note)).toBe(true);
      expect(await canOpen(ana, note)).toBe(false);
    });

    it("hands private items to the person Ana names, who can then open them", async () => {
      const note = await uploadPrivate(max, "plan.txt", "max-private-plan unique");
      const mia = await join(ana, "mia@team-a.test");
      const miaRow = (await rowFor(ana, "mia@team-a.test"))!;
      const removed = await remove({ privateItems: "transfer", transferToUserId: miaRow.id });
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      expect(await canOpen(mia, note)).toBe(true);
      expect(await documentNames(mia)).toEqual(["plan.txt"]);
      expect(await documentNames(ana)).toEqual([]);
      expect(await canOpen(ana, note)).toBe(false);
    });

    it("deletes private items when Ana chooses that, and leaves company items", async () => {
      const note = await uploadPrivate(max, "plan.txt", "max-private-plan unique");
      const removed = await remove({ privateItems: "delete" });
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      const { readdir } = await import("node:fs/promises");
      const left = await readdir(path.join(home, "orgs", ORG_A, "Memory"), { recursive: true });
      expect(left.some((f) => note.endsWith(String(f)))).toBe(false);
      const stored = await readdir(path.join(home, "orgs", ORG_A, "Documents"));
      expect(stored.filter((f) => !f.startsWith("."))).toEqual([]);
    });
  });
});
