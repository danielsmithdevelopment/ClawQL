/**
 * A role change takes effect on the person's next request, whatever the identity
 * service does with its copy. Everything here goes through the real routes, for people
 * who joined by invite and for the person who signed the company up.
 */
import { join } from "node:path";

import { resetAbuseProtectionStateForTests, defaultIdentitiesPathEffect } from "clawql-auth";
import { createOrg, resetOrgCreditsForTests, resetOrgTeamInvitesForTests } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";
import {
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  listSupportAuditRuntimeEffect,
  resetImpersonationForTestsEffect,
} from "@/lib/managed/live/impersonation";
import { waitForOrgExportJobForTests } from "@/lib/managed/live/org-export";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  damageState,
  plantFile,
  readStateText,
} from "../../../../../../../scripts/testing/postgres-state/state-store.mjs";
import { resolveManagedSession } from "@/lib/managed/session";
import { makeClawqlHome, parkHighRiskChange } from "@/test-utils/d6b-wire-harness";
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";
import {
  startSupabaseAuthFake,
  type FakeAuthUser,
  type SupabaseAuthFake,
} from "@/test-utils/supabase-auth-fake";

const ORIGIN = "https://cloud.ontologiql.com";
const ORG = "org_role_change";
const IDENTITY_FAILURES = [404, 500, "hang"] as const;

type Person = { readonly user: FakeAuthUser; readonly token: string };
type Reply = { readonly status: number; readonly body: Record<string, unknown> };
type Handler = (req: Request, ctx?: unknown) => Promise<Response> | Response;

describe("a role change takes effect on the next request", { timeout: 30_000 }, () => {
  const savedEnv = { ...process.env };
  let auth: SupabaseAuthFake;
  let home: string;
  /** Signed the company up: listed under a placeholder id until the first sign-in. */
  let ana: Person;

  beforeEach(async () => {
    resetManagedRateLimitBucketsForTests();
    resetAbuseProtectionStateForTests();
    await Effect.runPromise(resetImpersonationForTestsEffect());
    auth = await startSupabaseAuthFake();
    home = await makeClawqlHome("clawql-role-change-");
    Object.assign(process.env, {
      NODE_ENV: "development",
      CLAWQL_HOME: home,
      CLAWQL_OBSIDIAN_VAULT_PATH: home,
      CLAWQL_CONSOLE_SURFACE: "managed",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_PENDING_STORE: "sqlite",
      CLAWQL_WORM_ENABLED: "1",
      CLAWQL_WORM_LOCAL: "memory",
      CLAWQL_WORM_REMOTE: "memory",
      CLAWQL_WORM_RECONCILE_MS: "0",
      CLAWQL_CONSOLE_ORIGIN: ORIGIN,
      CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
      CLAWQL_DASHBOARD_ALLOWED_HOSTS: "cloud.ontologiql.com",
      CLAWQL_RATE_LIMIT_HMAC_SECRET: "role-change-hmac-secret-0123456789abcdef",
      CLAWQL_CONSOLE_RATE_LIMIT_TEAM_INVITE_PER_MIN: "100",
      NEXT_PUBLIC_SUPABASE_URL: auth.baseUrl,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: auth.anonKey,
      CLAWQL_SUPABASE_SERVICE_ROLE_KEY: auth.serviceKey,
    });
    for (const k of [
      "CLAWQL_E2E_HARNESS",
      "CLAWQL_MANAGED_AUTH_MOCK",
      "CLAWQL_MANAGED_ORG_ID",
      "CLAWQL_DESKTOP_MODE",
    ]) {
      delete process.env[k];
    }
    await resetOrgCreditsForTests(process.env);
    await resetOrgTeamInvitesForTests(process.env);
    await createOrg(
      {
        orgId: ORG,
        billingAdminTenantId: `${ORG}:ana`,
        billingAdminEmail: "ana@team.test",
        planId: "internal",
      },
      process.env
    );
    ana = signIn(
      auth.addUser({
        email: "ana@team.test",
        app_metadata: { org_id: ORG, org_name: "Team", role: "Billing admin" },
        user_metadata: { full_name: "Ana Admin" },
      })
    );
    expect((await team(ana)).status).toBe(200);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    await auth.close();
  });

  function signIn(user: FakeAuthUser): Person {
    return { user, token: auth.signIn(user.id).accessToken };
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

  async function call(handler: Handler, path: string, who: Person, body?: unknown): Promise<Reply> {
    const res = await handler(request(path, who, body));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function team(who: Person, body?: unknown): Promise<Reply> {
    const route = await import("./route");
    return call(body === undefined ? route.GET : route.POST, "/api/managed/team", who, body);
  }

  async function joinByInvite(admin: Person, email: string, role: string): Promise<Person> {
    const invited = await team(admin, {
      email,
      role,
      acceptCanApprove: true,
      acceptSecurityKeys: true,
      acceptAuditRecorded: true,
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    const person = signIn(auth.addUser({ email, user_metadata: { full_name: email } }));
    const { POST } = await import("./accept/route");
    const url = new URL(String(invited.body.acceptUrl));
    const accepted = await call(POST, "/api/managed/team/accept", person, {
      token: url.searchParams.get("token"),
      inviteId: url.searchParams.get("invite_id"),
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    return person;
  }

  async function memberId(admin: Person, email: string): Promise<string> {
    const people = (await team(admin)).body.people as { id: string; email: string }[];
    return people.find((p) => p.email === email)!.id;
  }

  async function setRole(admin: Person, email: string, role: string): Promise<Reply> {
    const id = await memberId(admin, email);
    const changed = await team(admin, { action: "change_role", memberTenantId: id, role });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    return changed;
  }

  async function enrollKey(who: Person) {
    const key = createSoftAuthenticator();
    await Effect.runPromise(
      enrollApproveCredentialEffect({
        subjectId: who.user.id,
        credentialId: key.credentialId,
        publicKeyBase64Url: key.publicKeyCoseBase64Url,
        counter: 0,
        orgId: ORG,
      })
    );
    return key;
  }

  const roleAudit = async () =>
    (await Effect.runPromise(listSupportAuditRuntimeEffect(ORG))).filter(
      (e) => e.action === "team.member.role"
    );

  /** Every admin surface named in the launch plan, one request each. */
  async function adminSurfaces(who: Person): Promise<Record<string, number>> {
    const [exportRoute, deleteRoute, auditExport, usage, portal, settings, keys, secrets, memory] =
      await Promise.all([
        import("@/app/org/export/route"),
        import("@/app/org/delete/route"),
        import("@/app/org/audit/export/route"),
        import("@/app/api/managed/usage/route"),
        import("@/app/api/managed/billing/portal/route"),
        import("@/app/api/managed/settings/route"),
        import("@/app/api/managed/keys/route"),
        import("@/app/api/managed/secrets/route"),
        import("@/app/api/managed/memory/route"),
      ]);
    const status = async (handler: Handler, path: string, body?: unknown) =>
      (await handler(request(path, who, body))).status;
    return {
      "team list": await status((await import("./route")).GET, "/api/managed/team"),
      "team invite": await status((await import("./route")).POST, "/api/managed/team", {
        email: `probe-${Math.random()}@team.test`,
        acceptCanApprove: true,
        acceptSecurityKeys: true,
        acceptAuditRecorded: true,
      }),
      "company export": await status(exportRoute.POST, "/org/export", { scope: "org" }),
      "company delete": await status(deleteRoute.POST, "/org/delete", {
        action: "delete_challenge",
      }),
      "audit export": await status(auditExport.GET, "/org/audit/export"),
      "spending limit": await status(usage.POST, "/api/managed/usage", {
        action: "save_limits",
        monthBudget: 5,
      }),
      "billing portal": await status(portal.POST, "/api/managed/billing/portal", {}),
      "settings read": await status(settings.GET, "/api/managed/settings"),
      "settings save": await status(settings.POST, "/api/managed/settings", { name: "Renamed" }),
      "keys list": await status(keys.GET, "/api/managed/keys"),
      "secrets list": await status(secrets.GET, "/api/managed/secrets"),
      "private item inventory": await status(memory.GET, "/api/managed/memory?view=admin-private"),
    };
  }

  const refusedEverywhere = (surfaces: Record<string, number>) =>
    Object.entries(surfaces).filter(([, status]) => status !== 403);

  for (const joined of ["invite", "sign-up"] as const) {
    for (const identity of ["ok", ...IDENTITY_FAILURES] as const) {
      it(`demotes an admin who joined by ${joined}, with the identity service answering ${identity}`, async () => {
        const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
        const [admin, subject] = joined === "invite" ? [ana, amy] : [amy, ana];
        await enrollKey(subject);
        const secondConsole = signIn(subject.user);
        for (const device of [subject, secondConsole]) {
          const refused = Object.entries(await adminSurfaces(device)).filter(([, s]) => s === 403);
          expect(refused, "is an admin first").toEqual([]);
          resetManagedRateLimitBucketsForTests();
        }
        const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);

        auth.adminUpdates = identity;
        const changed = await setRole(admin, subject.user.email, "member");
        expect(changed.body.identitySync).toBe(identity === "ok" ? "ok" : "failed");
        // The stale copy is what makes this test worth having.
        expect(auth.user(subject.user.id)?.app_metadata.role).toBe(
          identity === "ok" ? "Member" : "Billing admin"
        );

        for (const device of [subject, secondConsole]) {
          expect(refusedEverywhere(await adminSurfaces(device))).toEqual([]);
          resetManagedRateLimitBucketsForTests();
        }
        const again = await team(subject, {
          action: "change_role",
          memberTenantId: subject.user.id,
          role: "billing_admin",
        });
        expect(again.status).toBe(403);

        const [entry, ...older] = await roleAudit();
        expect(older).toEqual([]);
        expect(entry?.outcome).toMatch(/ to member(; the identity service did not record it)?$/);
        expect(/did not record/.test(entry!.outcome)).toBe(identity !== "ok");
        expect(entry?.tone).toBe(identity === "ok" ? "ok" : "warn");
        expect(quiet.mock.calls.some((c) => /did not record/.test(String(c[0])))).toBe(
          identity !== "ok"
        );
      });
    }
  }

  for (const identity of ["ok", 500] as const) {
    it(`promotes a member on the next request, with the identity service answering ${identity}`, async () => {
      const max = await joinByInvite(ana, "max@team.test", "member");
      expect((await team(max)).status).toBe(403);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      auth.adminUpdates = identity;
      await setRole(ana, "max@team.test", "billing_admin");
      expect((await team(max)).status).toBe(200);
    });
  }

  it("does not wait for the identity service before the change applies", async () => {
    const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    auth.adminUpdates = "hang";
    let answered = false;
    const change = setRole(ana, "amy@team.test", "member").then(() => {
      answered = true;
    });
    await vi.waitFor(async () => expect((await team(amy)).status).toBe(403), { timeout: 3_000 });
    expect(answered).toBe(false);
    await change;
  });

  it("records the change at the identity service under the person's own id", async () => {
    const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
    await setRole(ana, "amy@team.test", "manager");
    expect(auth.user(amy.user.id)?.app_metadata.role).toBe("Manager");
    expect(auth.user(ana.user.id)?.app_metadata.role).toBe("Billing admin");
  });

  it("refuses an approval that was already being confirmed when the approver was demoted", async () => {
    const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
    const key = await enrollKey(amy);
    const orgHome = join(home, "orgs", ORG);
    const { POST } = await import("@/app/api/managed/review/route");
    const { loadPendingExecution } = await import("clawql-api");

    async function approve(id: string, demoteFirst: boolean): Promise<Reply> {
      const challenged = await call(POST, "/api/managed/review", amy, {
        action: "approve_challenge",
        id,
        kind: "change",
        decision: "approve",
      });
      expect(challenged.status, JSON.stringify(challenged.body)).toBe(200);
      if (demoteFirst) await setRole(ana, "amy@team.test", "member");
      return call(POST, "/api/managed/review", amy, {
        id,
        kind: "change",
        decision: "approve",
        approvalProof: {
          method: "webauthn",
          response: key.signAssertion({
            challenge: String(challenged.body.challenge),
            rpId: "cloud.ontologiql.com",
            origin: ORIGIN,
            counter: demoteFirst ? 2 : 1,
          }),
        },
      });
    }

    const first = await parkHighRiskChange(orgHome);
    expect((await approve(first, false)).status).toBe(200);
    const second = await parkHighRiskChange(orgHome);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    auth.adminUpdates = 500;
    expect((await approve(second, true)).status).toBe(403);
    expect((await loadPendingExecution(second, orgHome))?.status).toBe("pending");
  });

  it("refuses to hand over a finished company export after the person is demoted", async () => {
    const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
    const { POST } = await import("@/app/org/export/route");
    const { GET } = await import("@/app/org/export/[exportId]/route");
    const started = await call(POST, "/org/export", amy, { scope: "org" });
    expect(started.status).toBe(202);
    const exportId = String(started.body.exportId);
    await waitForOrgExportJobForTests(exportId);
    const open = (query: string) =>
      GET(request(`/org/export/${exportId}${query}`, amy), {
        params: Promise.resolve({ exportId }),
      });
    const before = await open("?download=1");
    expect(before.status).toBe(200);
    await before.body?.cancel();

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    auth.adminUpdates = 500;
    await setRole(ana, "amy@team.test", "member");
    expect((await open("?download=1")).status).toBe(403);
    expect((await open("")).status).toBe(403);
    // Their own data is still theirs.
    expect((await call(POST, "/org/export", amy, { scope: "self" })).status).toBe(202);
  });

  async function threadOwnedBy(user: FakeAuthUser) {
    return Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (sessions) => {
          const next = createAgentChatSession({
            title: "Release plan",
            codingAgent: null,
            createdByUserId: user.id,
          });
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
  }

  async function say(sessionId: string, text: string): Promise<void> {
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (sessions) => {
          const current = sessions.find((s) => s.id === sessionId)!;
          return {
            sessions: replaceAgentChatSession(
              sessions,
              appendAgentChatMessage(current, "agent", text)
            ),
            result: null,
          };
        },
      })
    );
  }

  it("ends an open live view of someone else's thread before anything new is shown", async () => {
    const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
    const max = await joinByInvite(ana, "max@team.test", "member");
    const thread = await threadOwnedBy(max.user);
    const { GET } = await import("@/app/api/managed/agent-chat/stream/route");
    const res = await GET(request(`/api/managed/agent-chat/stream?sessionId=${thread.id}`, amy));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const readUntil = async (text: string) => {
      while (!seen.includes(text)) {
        const { done, value } = await reader.read();
        if (done) return false;
        seen += decoder.decode(value);
      }
      return true;
    };
    await say(thread.id, "said-while-admin");
    expect(await readUntil("said-while-admin")).toBe(true);

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    auth.adminUpdates = 500;
    await setRole(ana, "amy@team.test", "member");
    await say(thread.id, "said-after-demotion");
    expect(await readUntil("said-after-demotion")).toBe(false);
    expect(seen).not.toContain("said-after-demotion");
  });

  it.each(["console", "paired computer"])(
    "does not send a message queued as an admin once the sender is demoted (%s)",
    async (host) => {
      const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
      const max = await joinByInvite(ana, "max@team.test", "member");
      const thread = await threadOwnedBy(max.user);
      const queued = {
        ...thread,
        providerId: "claude",
        providerLabel: "Claude Code",
        modelId: "Agent default",
        status: "idle" as const,
        queued: [
          {
            id: "q_1",
            text: "queued-as-admin",
            at: new Date().toISOString(),
            senderUserId: amy.user.id,
            senderIsAdmin: true,
          },
        ],
      };
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      auth.adminUpdates = 500;
      await setRole(ana, "amy@team.test", "member");
      await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: ORG,
          env: process.env,
          mutate: (sessions) => ({
            sessions: replaceAgentChatSession(sessions, queued),
            result: null,
          }),
        })
      );
      const { drainHostedQueuedPromptEffect, drainQueuedPrompt } = {
        ...(await import("@/lib/managed/live/agent-chat-turn")),
        ...(await import("@/lib/managed/live/agent-chat-turn/send")),
      };
      await Effect.runPromise(
        host === "console"
          ? drainQueuedPrompt(queued, { orgId: ORG, actor: "amy@team.test" })
          : drainHostedQueuedPromptEffect({ orgId: ORG, sessionId: thread.id })
      );
      const after = await Effect.runPromise(
        getAgentChatSessionEffect({ id: thread.id, orgId: ORG })
      );
      const messages = after?.messages ?? [];
      expect(messages.at(-1)?.text).toMatch(/^Queued message did not start: .*(access|no longer)/i);
      expect(after?.status).not.toBe("working");
      expect(after?.queued ?? []).toEqual([]);
    }
  );

  it("shows pages with the role from the org record", async () => {
    const { managedPageSession } = await import("@/lib/api-auth");
    const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
    const page = async () =>
      (await managedPageSession(await resolveManagedSession({ accessToken: amy.token }))).role;
    expect(await page()).toBe("Billing admin");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    auth.adminUpdates = 500;
    await setRole(ana, "amy@team.test", "manager");
    expect(await page()).toBe("Manager");
    await team(ana, {
      action: "remove",
      memberTenantId: await memberId(ana, "amy@team.test"),
      privateItems: "delete",
    });
    expect(await page()).toBe("Member");
  });

  it("changes nothing, and says to try again, while people's linked ids cannot be read", async () => {
    const amy = await joinByInvite(ana, "amy@team.test", "billing_admin");
    const id = await memberId(ana, "amy@team.test");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = Effect.runSync(defaultIdentitiesPathEffect(process.env));
    const saved = await readStateText(store, process.env);
    await damageState(store, process.env, "not json");
    const refused = await team(ana, { action: "change_role", memberTenantId: id, role: "member" });
    expect(refused.status).toBe(503);
    await plantFile(store, saved, process.env);
    expect((await team(amy)).status).toBe(200);
    expect(await roleAudit()).toEqual([]);
  });

  it("treats approver, manager and owner separately", async () => {
    const { requireManagedOrgSession, sessionCanApprove, sessionIsAdmin } =
      await import("@/lib/api-auth");
    const access = async (who: Person) => {
      const checked = await requireManagedOrgSession(request("/api/managed/review", who));
      if (!checked.ok) return checked.response.status;
      const { session } = checked;
      return [session.role, sessionIsAdmin(session), sessionCanApprove(session)];
    };
    const max = await joinByInvite(ana, "max@team.test", "manager");
    expect(await access(max)).toEqual(["Manager", false, false]);

    // No role in the identity service makes a member an owner or admin.
    for (const claim of ["Owner", "Org admin", "Admin", "Billing admin", "approver admin"]) {
      max.user.app_metadata.role = claim;
      expect(await access(max), claim).toEqual(["Manager", false, false]);
    }
    // An approver named by an operator keeps that, and only that, until an admin sets a role.
    max.user.app_metadata.role = "Approver";
    expect(await access(max)).toEqual(["Approver", false, true]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    auth.adminUpdates = 500;
    await setRole(ana, "max@team.test", "member");
    expect(max.user.app_metadata.role).toBe("Approver");
    expect(await access(max)).toEqual(["Member", false, false]);

    // An admin in the org record keeps the name the identity service uses for them.
    ana.user.app_metadata.role = "Owner";
    expect(await access(ana)).toEqual(["Owner", true, true]);
    ana.user.app_metadata.role = "Member";
    expect(await access(ana)).toEqual(["Billing admin", true, true]);
  });

  it("never makes someone an admin when the company has no org record", async () => {
    const stray = signIn(
      auth.addUser({
        email: "stray@nowhere.test",
        app_metadata: { org_id: "org_without_record", role: "Org admin" },
      })
    );
    const { POST } = await import("@/app/org/export/route");
    const exportCompany = () => call(POST, "/org/export", stray, { scope: "org" });
    expect((await exportCompany()).status).toBe(403);
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_MANAGED_HOSTING;
    expect((await exportCompany()).status, "self-hosted works without a record").toBe(202);
  });
});
