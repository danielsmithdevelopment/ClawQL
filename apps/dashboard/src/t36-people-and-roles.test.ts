/**
 * T36 area 2 — an ordinary member, and a former admin, on every admin route.
 *
 * The admin routes are found from the source: any handler that asks for an admin or an
 * approver. A route or action that starts asking for one and has no entry here fails.
 * Each request is sent by the admin first, so a refusal for the member means something.
 */
import { readFileSync } from "node:fs";

import { getOrg } from "clawql-payments";
import {
  decidePendingExecution,
  loadPendingExecution,
  parkMandateExecute,
  tryConsumeApprovedMandate,
} from "clawql-api";
import { Effect } from "effect";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";
import { holdManagedAuditChainAppendForTests } from "@/lib/managed/live/audit-chain";
import { issueManagedKeyEffect } from "@/lib/managed/live/keys";
import {
  enqueueDocumentConversionJobEffect,
  readDocumentJobsEffect,
} from "@/lib/managed/live/document-jobs";
import { createSoftAuthenticator } from "@/test-utils/soft-webauthn";
import {
  ALPHA_BODY,
  ORG_A,
  PEOPLE,
  snapshotChanges,
  startTwoCompanyWorld,
  type PersonKey,
  type RouteRequest,
  type RouteResult,
  type TwoCompanyWorld,
} from "@/test-utils/two-company-world";

import { holdAuditAppendLock } from "../../../scripts/testing/postgres-state/state-store.mjs";

const CHAT = "api/managed/agent-chat";
const get = (query: Record<string, string> = {}): RouteRequest => ({ method: "GET", query });
const post = (body: Record<string, unknown>): RouteRequest => ({ method: "POST", body });

type AdminCase = {
  readonly name: string;
  readonly request: (w: TwoCompanyWorld) => Promise<RouteRequest> | RouteRequest;
  /** Default: anything but 401 and 403, because some requests need a computer or Stripe. */
  readonly adminWorks?: (res: RouteResult) => boolean;
};

let seq = 0;

async function key(w: TwoCompanyWorld): Promise<string> {
  await w.call("api/managed/keys", "a.admin", post({ name: `key ${(seq += 1)}` }));
  const listed = await w.call("api/managed/keys", "a.admin", get());
  return (listed.json.keys as Array<{ id: string }>)[0]!.id;
}

async function connection(w: TwoCompanyWorld): Promise<string> {
  const res = await w.call(
    "api/managed/connections",
    "a.admin",
    post({ action: "add_account", providerId: "github", secret: "ghp_abcdefgh0001", handle: "h" })
  );
  expect(res.status, res.text).toBe(200);
  return (res.json.account as { id: string }).id;
}

async function repository(w: TwoCompanyWorld): Promise<string> {
  const res = await w.call(
    CHAT,
    "a.admin",
    post({ action: "add_repository", fullName: `acme/app-${(seq += 1)}` })
  );
  expect(res.status, res.text).toBe(200);
  return (res.json.repository as { id: string }).id;
}

async function parked(w: TwoCompanyWorld): Promise<string> {
  const change = await parkMandateExecute({
    operationId: "patchItem",
    args: { id: `${(seq += 1)}` },
    risk: { level: "HIGH", policy: "mandate", source: "spec-default", reason: "t36" },
    home: join(w.home, "orgs", ORG_A),
    orgId: ORG_A,
  });
  return change.executionId;
}

const pendingChange = (w: TwoCompanyWorld, id: string) =>
  loadPendingExecution(id, join(w.home, "orgs", ORG_A), ORG_A);

/** Leaves a change the way a crash between "run" and "record" does. */
async function loseOutcome(w: TwoCompanyWorld, id: string): Promise<void> {
  const home = join(w.home, "orgs", ORG_A);
  await decidePendingExecution(id, "approve", {
    home,
    approvedBy: { kind: "operator", id: PEOPLE["a.admin"].userId },
  });
  const { argsHash } = (await loadPendingExecution(id, home))!;
  await tryConsumeApprovedMandate({ executionId: id, argsHash, home, consumedBy: "crashed" });
}

async function passkey(as: PersonKey) {
  const soft = createSoftAuthenticator();
  await Effect.runPromise(
    enrollApproveCredentialEffect({
      subjectId: PEOPLE[as].userId,
      orgId: ORG_A,
      credentialId: soft.credentialId,
      publicKeyBase64Url: soft.publicKeyCoseBase64Url,
      counter: 0,
      transports: ["internal"],
      canApprove: true,
      label: as,
    })
  );
  return soft;
}

const repositoryAction = (action: string, extra: Record<string, unknown> = {}): AdminCase => ({
  name: action,
  request: async (w) => post({ action, repositoryId: await repository(w), ...extra }),
});

const HOSTED_REFUSED = "Refused for everyone on a hosted console, before roles are checked.";

/** Every route that asks for an admin, by how its handler asks. */
const ADMIN_ROUTES: Readonly<Record<string, readonly AdminCase[]>> = {
  "api/managed/agent-chat/automations": [
    {
      name: "create an automation",
      request: async (w) =>
        post({
          kind: "webhook",
          name: "n",
          repositoryId: await repository(w),
          providerId: "claude",
          modelId: "Agent default",
          prompt: "hi",
        }),
    },
    { name: "run schedules now", request: () => post({ action: "tick" }) },
  ],
  "api/managed/billing/portal": [{ name: "open billing", request: () => post({}) }],
  "api/managed/connections": [
    { name: "enable a provider", request: () => post({ action: "enable", providerId: "github" }) },
    {
      name: "add a connection",
      request: () =>
        post({ action: "add_account", providerId: "github", secret: "ghp_abcdefgh0002" }),
    },
    {
      name: "remove a connection",
      request: async (w) => ({ method: "DELETE", body: { accountId: await connection(w) } }),
    },
  ],
  "api/managed/connections/oauth/callback": [
    { name: "finish a connection", request: () => get({ code: "c", state: "s" }) },
  ],
  "api/managed/data-policy": [
    {
      name: "change the document policy",
      request: () => post({ documents: "cloud_allowed", allowedProviders: ["anthropic"] }),
    },
  ],
  "api/managed/keys": [
    { name: "list API keys", request: () => get() },
    { name: "create an API key", request: () => post({ name: "mine" }) },
    {
      name: "revoke an API key",
      request: async (w) => post({ action: "revoke", keyId: await key(w) }),
    },
    {
      name: "change an API key's provider",
      request: async (w) =>
        post({ action: "set_ai_provider", keyId: await key(w), aiProvider: "anthropic" }),
    },
  ],
  "api/managed/local-inference": [
    { name: "save the install", request: () => post({ action: "install" }) },
    { name: "join the network", request: () => post({ action: "mesh", authKey: "tskey-auth-x" }) },
    {
      name: "register an address",
      request: () => post({ action: "register", httpsUrl: "https://gpu.tail1.ts.net" }),
    },
    { name: "remove the address", request: () => post({ action: "remove" }) },
  ],
  "api/managed/passkey-recovery": [
    { name: "list recoveries", request: () => get() },
    {
      name: "ask for a recovery",
      request: () => post({ action: "request", reason: "Lost my security key" }),
    },
    { name: "cancel a recovery", request: () => post({ action: "cancel", requestId: "pkr_x" }) },
  ],
  "api/managed/secrets": [
    { name: "read the secrets manager", request: () => get() },
    ...["configure", "disconnect", "list_vaults", "list_items", "list_fields", "import"].map(
      (action) => ({ name: action, request: () => post({ action }) })
    ),
  ],
  "api/managed/settings": [
    { name: "read settings", request: () => get() },
    { name: "change settings", request: () => post({ name: "New name" }) },
  ],
  "api/managed/team": [
    { name: "list people", request: () => get() },
    {
      name: "invite a person",
      request: () =>
        post({
          email: `n${(seq += 1)}@example.test`,
          role: "Member",
          acceptCanApprove: true,
          acceptSecurityKeys: true,
          acceptAuditRecorded: true,
          sendEmail: false,
        }),
    },
    {
      name: "change a role",
      request: (w) =>
        post({
          action: "change_role",
          memberTenantId: w.memberIds["a.member"],
          role: "Member",
        }),
    },
    { name: "revoke an invitation", request: () => post({ action: "revoke", inviteId: "inv_x" }) },
    {
      name: "remove a person",
      request: () => post({ action: "remove", memberTenantId: "usr_nobody" }),
    },
  ],
  "api/managed/usage": [
    {
      name: "change the spending limit",
      request: () => post({ action: "save_limits", monthBudget: 10 }),
    },
  ],
  "org/audit/export": [{ name: "export the audit log", request: () => get({ format: "json" }) }],
  "org/delete": [
    {
      name: "delete the company",
      request: async () => {
        await passkey("a.admin");
        await passkey("a.member");
        await passkey("a.formerAdmin");
        return post({ action: "delete_challenge" });
      },
    },
  ],
  "org/export": [
    { name: "export the company", request: () => post({ scope: "org" }) },
    { name: "download the company", request: () => get({ scope: "org" }) },
  ],
  // Ask for the billing admin inside, not with `requireManagedAdminSession`.
  "api/managed/memory": [
    { name: "list private notes", request: () => get({ view: "admin-private" }) },
    {
      name: "erase a private note",
      request: async (w) => {
        await w.seedDocument("a.member2", "private");
        const listed = await w.call(
          "api/managed/memory",
          "a.admin",
          get({ view: "admin-private" })
        );
        return post({
          action: "erase_private",
          id: (listed.json.items as Array<{ id: string }>)[0]!.id,
        });
      },
    },
  ],
  "api/managed/support/impersonation": [
    {
      name: "view as a colleague",
      request: (w) =>
        post({
          action: "start",
          targetUserId: `member_${w.memberIds["a.member2"]}`,
          targetEmail: PEOPLE["a.member2"].email,
          reason: "Helping with a problem",
        }),
    },
  ],
};

/** Agent Chat actions that ask for an admin or an approver. */
const ADMIN_CHAT_ACTIONS: Readonly<Record<string, AdminCase | string>> = {
  register_acp_agent: HOSTED_REFUSED,
  ensure_repository_base: HOSTED_REFUSED,
  evict_repository_base: HOSTED_REFUSED,
  add_repository: {
    name: "add_repository",
    request: () => post({ action: "add_repository", fullName: `acme/new-${(seq += 1)}` }),
  },
  set_repository_commands: repositoryAction("set_repository_commands", { startCommand: "x" }),
  set_repository_include_paths: repositoryAction("set_repository_include_paths", {
    includePaths: ["src"],
  }),
  set_repository_mcp: repositoryAction("set_repository_mcp", { mcpServers: [] }),
  remove_repository: repositoryAction("remove_repository"),
};

/** Refuse a former admin already, because they check the company record. */
const READS_COMPANY_RECORD: ReadonlySet<string> = new Set([
  "api/managed/connections: enable a provider",
  "api/managed/connections: add a connection",
  "api/managed/connections: remove a connection",
  "api/managed/team: invite a person",
  "api/managed/team: change a role",
  "api/managed/team: revoke an invitation",
  "api/managed/team: remove a person",
  "org/audit/export: export the audit log",
  "api/managed/memory: list private notes",
  "api/managed/memory: erase a private note",
]);

const ASKS_FOR_ADMIN =
  /requireManagedAdminSession|sessionIsAdmin\(auth\.session\)\s*\)\s*\{\s*return|scope === "org" && !sessionIsAdmin/;

describe("T36 — member and former admin on every admin route", { timeout: 60_000 }, () => {
  let w: TwoCompanyWorld;

  beforeAll(async () => {
    w = await startTwoCompanyWorld();
  }, 60_000);

  afterAll(async () => {
    await w.close();
  });

  it("covers every route that asks for an admin", () => {
    const asking = [...w.files]
      .filter(([, file]) => ASKS_FOR_ADMIN.test(readFileSync(file, "utf8")))
      .map(([route]) => route);
    expect(asking.length).toBeGreaterThan(10);
    expect(asking.filter((route) => !(route in ADMIN_ROUTES) && route !== CHAT)).toEqual([]);
    expect(Object.keys(ADMIN_ROUTES).filter((route) => !w.files.has(route))).toEqual([]);
  });

  const everyCase: Array<readonly [string, AdminCase]> = [
    ...Object.entries(ADMIN_ROUTES).flatMap(([route, cases]) =>
      cases.map((c) => [route, c] as const)
    ),
    ...Object.values(ADMIN_CHAT_ACTIONS)
      .filter((c): c is AdminCase => typeof c !== "string")
      .map((c) => [CHAT, c] as const),
  ];

  for (const [route, c] of everyCase) {
    it(`${route}: a member cannot ${c.name}`, async () => {
      const spec = await c.request(w);
      for (const as of ["a.member", "a.approver"] as const) {
        await w.settled(ORG_A);
        const before = await w.snapshot(ORG_A);
        const res = await w.call(route, as, spec);
        expect([as, res.status], res.text).toEqual([as, 403]);
        expect(snapshotChanges(before, await w.snapshot(ORG_A))).toEqual([]);
      }
      const admin = await w.call(route, "a.admin", spec);
      expect([401, 403], admin.text).not.toContain(admin.status);
    });
  }

  it("the comparison waits for an export that company A started, however slow it is", async () => {
    await w.settled(ORG_A);
    const before = await w.snapshot(ORG_A);
    // An export's last write is its audit record. Hold that one back.
    const release = process.env.CLAWQL_STATE_DATABASE_URL
      ? await holdAuditAppendLock({ path: "", orgId: ORG_A })
      : holdManagedAuditChainAppendForTests();
    let settled = false;
    let settling: Promise<void>;
    try {
      const started = await w.call("org/export", "a.admin", post({ scope: "org" }));
      expect(started.status, started.text).toBe(202);
      settling = w.settled(ORG_A).then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(settled).toBe(false);
    } finally {
      await release();
    }
    await settling;
    expect(snapshotChanges(before, await w.snapshot(ORG_A)).join("\n")).toMatch(/audit[-_]chain/);
  });

  it("a former admin is refused everywhere, or only where Job 4's fix is still waiting", async () => {
    const open: string[] = [];
    for (const [route, c] of everyCase) {
      const spec = await c.request(w);
      const res = await w.call(route, "a.formerAdmin", spec);
      if (res.status !== 403) open.push(`${route}: ${c.name}`);
    }
    // Waiting for cursor/role-change-takes-effect-0e26, which reads the role from the
    // company record on every request. Until it merges, only the routes that already read
    // that record refuse. Delete `waiting` afterwards. A partial fix fails here.
    const waiting = everyCase
      .map(([route, c]) => `${route}: ${c.name}`)
      .filter((name) => !READS_COMPANY_RECORD.has(name));
    expect(open.length === 0 ? waiting : open).toEqual(waiting);
  });
});

describe("T36 — people in one company", { timeout: 60_000 }, () => {
  let w: TwoCompanyWorld;

  beforeEach(async () => {
    w = await startTwoCompanyWorld({ CLAWQL_SUPABASE_SERVICE_ROLE_KEY: "service-role" });
  }, 60_000);

  afterEach(async () => {
    await w.close();
  });

  it("only an approver decides a parked change, whatever the decision", async () => {
    const decide = (as: PersonKey, id: string, decision: string) =>
      w.call("api/managed/review", as, post({ id, kind: "change", decision }));
    for (const decision of ["approve", "decline", "mark_applied", "mark_not_applied"]) {
      const id = await parked(w);
      const unknown = decision.startsWith("mark_");
      if (unknown) await loseOutcome(w, id);
      const before = (await pendingChange(w, id))?.status;
      const member = await decide("a.member", id, decision);
      expect([decision, member.status], member.text).toEqual([decision, 403]);
      expect((await pendingChange(w, id))?.status).toBe(before);
      if (decision === "approve") continue;
      const approver = await decide("a.approver", id, decision);
      expect([decision, approver.status], approver.text).toEqual([decision, 200]);
      expect((await pendingChange(w, id))?.status).not.toBe(before);
    }
  });

  it("a member cannot approve their own request, even with their own passkey", async () => {
    const id = await parked(w);
    await passkey("a.member");
    await passkey("a.approver");
    const ask = (as: PersonKey) =>
      w.call(
        "api/managed/review",
        as,
        post({ action: "approve_challenge", id, kind: "change", decision: "approve" })
      );
    expect((await ask("a.member")).status).toBe(403);
    expect((await ask("a.approver")).status).toBe(200);
    expect((await pendingChange(w, id))?.status).toBe("pending");
  });

  it("a member cannot decide a permission in a colleague's thread", async () => {
    await w.seedThread("a.admin", {
      status: "waiting_approval",
      pendingPermission: {
        id: "perm_colleague",
        prompt: "Read a file",
        argumentsJson: "{}",
        argumentDigest: "d".repeat(64),
        createdAt: new Date().toISOString(),
      },
    } as never);
    for (const decision of ["allow-once", "reject-once"]) {
      const spec = post({ action: "decide_permission", permissionId: "perm_colleague", decision });
      expect((await w.call(CHAT, "a.member", spec)).status).toBe(403);
    }
    const admin = await w.call(
      CHAT,
      "a.admin",
      post({ action: "decide_permission", permissionId: "perm_colleague", decision: "reject-once" })
    );
    expect(admin.status, admin.text).toBe(200);
  });

  it("no audit page shows a colleague the name of a private document", async () => {
    const { upload } = await w.seedDocument("a.member", "private");
    for (const route of ["api/managed/audit", "audit"]) {
      const own = await w.call(route, "a.member", get());
      expect(own.text).toContain(upload.file);
      for (const as of ["a.member2", "a.admin"] as const) {
        const res = await w.call(route, as, get());
        expect(res.status).toBe(200);
        expect(res.text).toContain("memory.upload");
        expect([route, as, res.text.includes(upload.file)]).toEqual([route, as, false]);
      }
    }
  });

  it("deleting your own document does not delete a colleague's waiting job", async () => {
    const { upload } = await w.seedDocument("a.member");
    const theirs = await Effect.runPromise(
      enqueueDocumentConversionJobEffect({
        session: w.sessionOf("a.member2"),
        filename: "secret-plan.pdf",
        bytes: new TextEncoder().encode("%PDF-1.4 x"),
        visibility: "private",
      })
    );
    const jobs = () => Effect.runPromise(readDocumentJobsEffect({ orgId: ORG_A }));
    expect((await jobs()).map((job) => job.id)).toEqual([theirs.id]);
    await w.call("api/managed/documents", "a.member", {
      method: "DELETE",
      body: { notePath: upload.notePath, jobId: theirs.id },
    });
    expect((await jobs()).map((job) => job.id)).toEqual([theirs.id]);
  });

  /** Only admins can make keys now, so this one is made without the route. */
  async function keyFromWhenTheyWereAdmin(): Promise<string> {
    const { key } = await Effect.runPromise(
      issueManagedKeyEffect({
        name: "theirs",
        subjectId: PEOPLE["a.formerAdmin"].userId,
        orgId: ORG_A,
      })
    );
    return key.id;
  }

  describe("after an admin removes a person", () => {
    const remove = (extra: Record<string, unknown> = {}) =>
      w.call(
        "api/managed/team",
        "a.admin",
        post({ action: "remove", memberTenantId: w.memberIds["a.formerAdmin"], ...extra })
      );

    it("their API keys, computer and sessions stop working", async () => {
      const theirKey = await keyFromWhenTheyWereAdmin();
      const others = await w.call("api/managed/keys", "a.admin", post({ name: "someone else's" }));
      expect(others.status, others.text).toBe(200);
      const runner = await w.seedRunner("a.formerAdmin");
      const hello = () =>
        w.call("api/runner/v1/commands", "nobody", { method: "GET", bearer: runner.token });
      expect((await hello()).status).toBe(200);

      const removed = await remove();
      expect(removed.status, removed.text).toBe(200);
      expect(removed.json.revokedKeyIds).toEqual([theirKey]);
      expect(removed.json.runnerRevoke).toEqual({ status: "ok", revoked: 1 });
      const listed = await w.call("api/managed/keys", "a.admin", get());
      expect((listed.json.keys as Array<{ name: string }>).map((row) => row.name)).toEqual([
        "someone else's",
      ]);
      expect((await hello()).status).toBe(401);
      expect((await w.call("session", "a.formerAdmin", get())).status).toBe(401);
    });

    it("their private notes are not left behind: the admin must choose", async () => {
      const { notePath } = await w.seedDocument("a.formerAdmin", "private");
      const refused = await remove();
      expect(refused.text).toContain("private_items_choice_required");
      const status = (await getOrg(ORG_A))!.members.find(
        (m) => m.memberTenantId === w.memberIds["a.formerAdmin"]
      )?.status;
      expect(status).toBe("active");

      const moved = await remove({
        privateItems: "transfer",
        transferToUserId: w.memberIds["a.member"],
      });
      expect(moved.status, moved.text).toBe(200);
      const read = (as: PersonKey) => w.call("api/managed/memory", as, get({ id: notePath }));
      const newOwner = await read("a.member");
      expect(newOwner.status, newOwner.text).toBe(200);
      expect(newOwner.text).toContain(ALPHA_BODY);
      expect((await read("a.member2")).status).toBe(404);
    });
  });

  it("an ordinary member can delete their own account, and their API keys go too", async () => {
    await keyFromWhenTheyWereAdmin();
    const res = await w.call(
      "account/delete",
      "a.formerAdmin",
      post({ confirmSoleOrgDeletion: true })
    );
    expect(res.status, res.text).toBe(200);
    const members = (await getOrg(ORG_A))!.members;
    expect(members.filter((m) => m.status === "left").map((m) => m.memberTenantId)).toEqual([
      w.memberIds["a.formerAdmin"],
    ]);
    expect((await w.call("api/managed/keys", "a.admin", get())).json.keys).toEqual([]);
  });
});
