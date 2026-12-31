/**
 * AUD-01 in small: do every kind of change the console offers, through its routes, and compare
 * what was done with what the audit log says. Each change must leave exactly one entry, in the
 * right org, with the right person, action and outcome.
 * Also AUD-02 to AUD-04 and AUD-07 at the route.
 */
import { join } from "node:path";

import {
  readAuditLogText,
  rewriteAuditLog,
} from "../../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { parkMandateExecute, resetPendingSqliteCacheForTests } from "clawql-api";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadManagedAuditChainRecordsEffect } from "@/lib/managed/live/audit-chain";
import { resetImpersonationForTestsEffect } from "@/lib/managed/live/impersonation";
import {
  enrollWirePasskey,
  startWireWorld,
  WIRE_ORIGIN,
  wireJson,
  wireRequest,
  type WirePerson,
  type WireWorld,
} from "@/test-utils/wire-org";

const ORG = "org_wire_reconcile";
const OTHER = "org_wire_reconcile_other";

type Entry = {
  readonly id: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly writtenAt?: string;
  readonly privateRedacted?: boolean;
};
type AuditBody = {
  readonly entries: readonly Entry[];
  readonly chain: {
    readonly status: string;
    readonly verifiedAt: string | null;
    readonly entries: number;
    readonly detail?: string;
    readonly failedEntryId?: string;
  };
};

describe("console audit log", () => {
  let world: WireWorld;
  let ana: WirePerson;
  let max: WirePerson;

  beforeEach(async () => {
    resetPendingSqliteCacheForTests();
    await Effect.runPromise(resetImpersonationForTestsEffect());
    world = await startWireWorld({
      orgIds: [ORG, OTHER],
      env: {
        CLAWQL_CONSOLE_RATE_LIMIT_MEMORY_PER_MIN: "100",
        CLAWQL_CONSOLE_RATE_LIMIT_MEMORY_IP_PER_MIN: "100",
      },
    });
    ana = await world.addPerson({
      orgId: ORG,
      userId: "user-ana",
      name: "Ana Admin",
      role: "Org admin",
      orgRole: "billing_admin",
    });
    max = await world.addPerson({ orgId: ORG, userId: "user-max", name: "Max", role: "Member" });
  });

  afterEach(async () => {
    resetPendingSqliteCacheForTests();
    await world.close();
  });

  const chainFile = () => join(world.home, "orgs", ORG, "Dashboard", "audit-chain.jsonl");

  async function records(orgId: string) {
    return Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env: process.env }));
  }

  async function audit(person: WirePerson): Promise<AuditBody> {
    const { GET } = await import("./route");
    const res = await GET(wireRequest(person, "/api/managed/audit"));
    expect(res.status).toBe(200);
    return (await res.json()) as AuditBody;
  }

  async function verifyNow(person: WirePerson): Promise<AuditBody["chain"]> {
    const { POST } = await import("./route");
    const res = await POST(wireJson(person, "/api/managed/audit", { action: "verify_chain" }));
    expect(res.status).toBe(200);
    return ((await res.json()) as AuditBody).chain;
  }

  async function ok(response: Promise<Response>): Promise<Record<string, unknown>> {
    const res = await response;
    const text = await res.text();
    expect(res.status, text).toBeLessThan(300);
    return JSON.parse(text) as Record<string, unknown>;
  }

  async function upload(person: WirePerson, name: string, visibility = "org"): Promise<string> {
    const { POST } = await import("@/app/api/managed/memory/route");
    const form = new FormData();
    form.set("visibility", visibility);
    form.set("file", new File([`text of ${name}`], name, { type: "text/plain" }));
    const saved = await ok(
      POST(wireRequest(person, "/api/managed/memory", { method: "POST", body: form }))
    );
    return saved.notePath as string;
  }

  it("AUD-01: every kind of change leaves exactly one correct entry, and refused changes leave none", async () => {
    const memory = await import("@/app/api/managed/memory/route");
    const documents = await import("@/app/api/managed/documents/route");
    const keys = await import("@/app/api/managed/keys/route");
    const policy = await import("@/app/api/managed/data-policy/route");
    const settings = await import("@/app/api/managed/settings/route");
    const usage = await import("@/app/api/managed/usage/route");
    const team = await import("@/app/api/managed/team/route");
    const review = await import("@/app/api/managed/review/route");
    const runners = await import("@/app/api/managed/runners/route");
    const connections = await import("@/app/api/managed/connections/route");
    const exports = await import("@/app/org/export/route");
    const passkey = await enrollWirePasskey(ana);

    const post = (
      route: { POST: (req: Request) => Promise<Response> },
      person: WirePerson,
      path: string,
      body: unknown
    ) => ok(route.POST(wireJson(person, path, body)));
    const park = (id: string) =>
      parkMandateExecute({
        operationId: "crm.contacts.update",
        args: { id },
        risk: { level: "MEDIUM", policy: "mandate", source: "spec-default", reason: "HTTP PATCH" },
        home: join(world.home, "orgs", ORG),
        requester: { scope: '["session","agent-session-1"]' },
      });

    let note = "";
    let keyId = "";
    let accountId = "";
    const approveId = (await park("c1")).executionId;
    const declineId = (await park("c2")).executionId;
    const blockId = (await park("c3")).executionId;

    const steps: readonly {
      readonly action: string;
      readonly by: WirePerson;
      readonly outcome: RegExp;
      readonly run: () => Promise<unknown>;
    }[] = [
      {
        action: "memory.upload",
        by: max,
        outcome: /upload/i,
        run: async () => (note = await upload(max, "plan.txt")),
      },
      {
        action: "memory.upload_local_only",
        by: max,
        outcome: /localOnly=true/,
        run: () =>
          post(memory, max, "/api/managed/memory", {
            action: "set_upload_local_only",
            notePath: note,
            localOnly: true,
          }),
      },
      {
        action: "memory.visibility.change",
        by: max,
        outcome: /visibility=org/,
        run: () =>
          post(memory, max, "/api/managed/memory", {
            action: "set_visibility",
            path: note,
            visibility: "org",
          }),
      },
      {
        action: "memory.erase",
        by: ana,
        outcome: /Erased document/,
        run: () =>
          ok(
            documents.DELETE(wireJson(ana, "/api/managed/documents", { notePath: note }, "DELETE"))
          ),
      },
      {
        action: "key.issue",
        by: ana,
        outcome: /Created key ci-bot/,
        run: async () => {
          const made = await post(keys, ana, "/api/managed/keys", { name: "ci-bot" });
          keyId = (made.key as { id: string }).id;
        },
      },
      {
        action: "api_key.ai_provider",
        by: ana,
        outcome: /aiProvider=anthropic/,
        run: () =>
          post(keys, ana, "/api/managed/keys", {
            action: "set_ai_provider",
            keyId,
            aiProvider: "anthropic",
          }),
      },
      {
        action: "key.revoke",
        by: ana,
        outcome: /Revoked key ci-bot/,
        run: () => post(keys, ana, "/api/managed/keys", { action: "revoke", keyId }),
      },
      {
        action: "data_policy.update",
        by: ana,
        outcome: /documents=cloud_allowed/,
        run: () =>
          post(policy, ana, "/api/managed/data-policy", {
            documents: "cloud_allowed",
            allowedProviders: ["anthropic"],
          }),
      },
      {
        action: "settings.update",
        by: ana,
        outcome: /./,
        run: () =>
          post(settings, ana, "/api/managed/settings", { securityContact: "sec@wire.example" }),
      },
      {
        action: "billing.limits",
        by: ana,
        outcome: /./,
        run: () =>
          post(usage, ana, "/api/managed/usage", { action: "save_limits", monthBudget: 250 }),
      },
      {
        action: "connection.add",
        by: ana,
        outcome: /./,
        run: () =>
          post(connections, ana, "/api/managed/connections", {
            action: "enable",
            providerId: "slack",
          }),
      },
      {
        action: "connection.add_account",
        by: ana,
        outcome: /./,
        run: async () => {
          const made = await post(connections, ana, "/api/managed/connections", {
            action: "add_account",
            providerId: "slack",
            secret: "xoxb-wire-0123456789",
          });
          accountId = (made.account as { id: string }).id;
        },
      },
      {
        action: "connection.remove_account",
        by: ana,
        outcome: /./,
        run: () =>
          ok(
            connections.DELETE(wireJson(ana, "/api/managed/connections", { accountId }, "DELETE"))
          ),
      },
      {
        action: "runner.issue",
        by: max,
        outcome: /pairing code/,
        run: () => post(runners, max, "/api/managed/runners", { action: "issue_code" }),
      },
      {
        action: "review.change_approve",
        by: ana,
        outcome: new RegExp(`${approveId}:approve`),
        run: async () => {
          const body = { id: approveId, kind: "change", decision: "approve" };
          const issued = await post(review, ana, "/api/managed/review", {
            ...body,
            action: "approve_challenge",
          });
          const response = passkey.signAssertion({
            challenge: issued.challenge as string,
            rpId: "localhost",
            origin: WIRE_ORIGIN,
            counter: 1,
          });
          await post(review, ana, "/api/managed/review", {
            ...body,
            approvalProof: { method: "webauthn", response },
          });
        },
      },
      {
        action: "review.change_decline",
        by: ana,
        outcome: new RegExp(`${declineId}:decline`),
        run: () =>
          post(review, ana, "/api/managed/review", {
            id: declineId,
            kind: "change",
            decision: "decline",
          }),
      },
      {
        action: "review.change_decline_block",
        by: ana,
        outcome: new RegExp(`${blockId}:decline`),
        run: () =>
          post(review, ana, "/api/managed/review", {
            id: blockId,
            kind: "change",
            decision: "decline_block",
          }),
      },
      {
        action: "review.change_unblock",
        by: ana,
        outcome: new RegExp(`${blockId}:unblock`),
        run: () =>
          post(review, ana, "/api/managed/review", {
            id: blockId,
            kind: "change",
            decision: "unblock",
          }),
      },
      {
        action: "org.export",
        by: ana,
        outcome: /Exported org data zip/,
        run: async () => {
          const res = await exports.GET(wireRequest(ana, "/org/export"));
          expect(res.status).toBe(200);
          await res.arrayBuffer();
        },
      },
      {
        action: "team.member.role",
        by: ana,
        outcome: /user-max to manager/,
        run: () =>
          post(team, ana, "/api/managed/team", {
            action: "change_role",
            memberTenantId: max.userId,
            role: "manager",
          }),
      },
      {
        action: "team.member.remove",
        by: ana,
        outcome: /Removed user-max/,
        run: () =>
          post(team, ana, "/api/managed/team", { action: "remove", memberTenantId: max.userId }),
      },
    ];

    const refusals: readonly [string, () => Promise<Response>][] = [
      [
        "a member making a key",
        () => keys.POST(wireJson(max, "/api/managed/keys", { name: "nope" })),
      ],
      [
        "a member changing the data policy",
        () =>
          policy.POST(wireJson(max, "/api/managed/data-policy", { documents: "cloud_allowed" })),
      ],
      [
        "a member erasing someone else's note",
        () =>
          memory.POST(
            wireJson(max, "/api/managed/memory", {
              action: "erase",
              subject: "Memory/uploads/other.md",
              acceptIrreversible: true,
              acceptAuditKept: true,
            })
          ),
      ],
    ];
    for (const [what, attempt] of refusals) {
      const before = (await records(ORG)).length;
      expect((await attempt()).status, what).toBeGreaterThanOrEqual(400);
      expect((await records(ORG)).length, what).toBe(before);
    }

    for (const step of steps) {
      const before = (await records(ORG)).length;
      await step.run();
      const added = (await records(ORG)).slice(before);
      expect(
        added.map((row) => row.action),
        `${step.action} must leave one entry`
      ).toEqual([step.action]);
      const [entry] = added;
      expect(entry!.orgId).toBe(ORG);
      expect([step.by.name, step.by.userId, step.by.email], step.action).toContain(entry!.actor);
      expect(entry!.outcome, step.action).toMatch(step.outcome);
    }

    expect(await records(OTHER)).toEqual([]);
    const shown = (await audit(ana)).entries;
    expect(shown.map((row) => row.action).reverse()).toEqual(steps.map((step) => step.action));
    expect((await verifyNow(ana)).status).toBe("verified");
  }, 90_000);

  it("AUD-03: Verify chain now runs a new check and moves the time forward", async () => {
    await upload(ana, "one.txt");
    const first = await verifyNow(ana);
    await upload(ana, "two.txt");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await verifyNow(ana);
    expect([first.status, first.entries]).toEqual(["verified", 1]);
    expect([second.status, second.entries]).toEqual(["verified", 2]);
    expect(Date.parse(second.verifiedAt!)).toBeGreaterThan(Date.parse(first.verifiedAt!));
  }, 40_000);

  it("AUD-04: after one entry is edited, the check fails and names that entry", async () => {
    for (const name of ["a.txt", "b.txt", "c.txt"]) await upload(ana, name);
    const chain = { path: chainFile(), orgId: ORG, env: process.env };
    const clean = await readAuditLogText(chain);
    const lines = clean.trim().split("\n");
    const edited = JSON.parse(lines[1]!) as { id: string; action: string };
    const others = lines.filter((_, i) => i !== 1).map((l) => (JSON.parse(l) as Entry).id);

    lines[1] = JSON.stringify({ ...edited, action: "memory.erase" });
    await rewriteAuditLog(chain, `${lines.join("\n")}\n`);
    const failed = await verifyNow(ana);
    expect(failed).toMatchObject({ status: "failed", failedEntryId: edited.id });
    expect(failed.detail).toContain(edited.id);
    for (const id of others) expect(failed.detail).not.toContain(id);

    lines[1] = lines[1]!.slice(0, 20);
    await rewriteAuditLog(chain, `${lines.join("\n")}\n`);
    const damaged = await verifyNow(ana);
    expect(damaged).toMatchObject({ status: "failed" });
    expect(damaged.detail).toContain("Entry number 2");

    await rewriteAuditLog(chain, clean);
    expect((await verifyNow(ana)).status).toBe("verified");
  }, 40_000);

  it("AUD-07 and AUD-08: a member sees the org's log without other people's private items, and nothing from another org", async () => {
    await upload(ana, "company-file.txt");
    await upload(ana, "ana-secret-file.txt", "private");
    await upload(max, "max-secret-file.txt", "private");
    const outsider = await world.addPerson({
      orgId: OTHER,
      userId: "user-olga",
      name: "Olga",
      role: "Org admin",
      orgRole: "billing_admin",
    });
    await upload(outsider, "olga-file.txt");

    const seen = await audit(max);
    expect(seen.entries.map((row) => row.privateRedacted === true)).toEqual([false, true, false]);
    expect(seen.entries[1]!.actor).toBe("Private");
    const text = JSON.stringify(seen);
    expect(text).toContain("company-file");
    expect(text).toContain("max-secret-file");
    expect(text).not.toContain("ana-secret-file");
    expect(text).not.toContain("olga");

    const { GET } = await import("@/app/org/audit/export/route");
    expect((await GET(wireRequest(max, "/org/audit/export"))).status).toBe(403);

    const other = await audit(outsider);
    expect(other.entries).toHaveLength(1);
    expect(JSON.stringify(other)).not.toMatch(/company-file|secret-file|Ana Admin/);
  }, 40_000);
});
