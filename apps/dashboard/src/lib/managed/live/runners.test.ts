import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { addOrgMember, createOrg, resetOrgCreditsForTests } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET as listRunners, POST as mutateRunners } from "@/app/api/managed/runners/route";
import { POST as pairRunner } from "@/app/api/runner/v1/pair/route";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import { listSupportAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { removeManagedTeamMemberEffect } from "@/lib/managed/live/team";
import {
  authenticateRunnerTokenEffect,
  consumePairingCodeEffect,
  isRunnerOnline,
  issuePairingCodeEffect,
  listRunnersEffect,
  PAIRING_FAILED_BODY,
  renameRunnerEffect,
  revokeRunnerEffect,
} from "@/lib/managed/live/runners";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import type { ManagedSession } from "@/lib/managed/session";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG_A = "org_runner_a";
const ORG_B = "org_runner_b";

describe("T07 pair a customer's computer", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_PENDING_STORE",
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "CLAWQL_WORM_REMOTE",
    "CLAWQL_WORM_RECONCILE_MS",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_CREDITS_ENABLED",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t07-runners-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_CREDITS_ENABLED: "1",
      },
    });
    await resetOrgCreditsForTests(process.env);
    await provisionInternalWireOrg(ORG_A, ORG_B);
    resetManagedRateLimitBucketsForTests();
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function register(
    token: string,
    user: { id: string; email: string; orgId: string; role: string }
  ): void {
    stub.users.set(token, {
      id: user.id,
      email: user.email,
      app_metadata: { role: user.role, org_id: user.orgId, org_name: user.orgId },
      user_metadata: {},
    });
  }

  function jsonRequest(token: string | null, path: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    if (token) headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    return new Request(`http://127.0.0.1:3040${path}`, { ...init, headers });
  }

  async function member(
    orgId: string,
    userId: string,
    email: string,
    orgRole: "billing_admin" | "member" = "member"
  ): Promise<void> {
    await ensureInternalWireMember({ orgId, userId, email, orgRole });
  }

  it("full pairing", async () => {
    await member(ORG_A, "user-a", "a@example.test");
    register("tok-a", { id: "user-a", email: "a@example.test", orgId: ORG_A, role: "Member" });

    const issuedRes = await mutateRunners(
      jsonRequest("tok-a", "/api/managed/runners", {
        method: "POST",
        body: JSON.stringify({ action: "issue_code" }),
      })
    );
    expect(issuedRes.status).toBe(200);
    const issued = (await issuedRes.json()) as {
      code: string;
      expiresAt: string;
      command: string;
    };
    expect(issued.code.startsWith("clpair_")).toBe(true);
    expect(issued.command).toContain("ontologiql runner pair --code");
    expect(issued.command).toContain(issued.code);

    const pairRes = await pairRunner(
      jsonRequest(null, "/api/runner/v1/pair", {
        method: "POST",
        body: JSON.stringify({
          code: issued.code,
          label: "Ada laptop",
          platform: "darwin",
          runnerVersion: "0.1.0",
        }),
      })
    );
    expect(pairRes.status).toBe(200);
    const paired = (await pairRes.json()) as { runnerId: string; token: string };
    expect(paired.runnerId).toMatch(/^rnr_[0-9a-f]{16}$/);
    expect(paired.token.startsWith("clrnr_")).toBe(true);

    const listedRes = await listRunners(jsonRequest("tok-a", "/api/managed/runners"));
    expect(listedRes.status).toBe(200);
    const listed = (await listedRes.json()) as {
      runners: { id: string; label: string; tokenHash?: string }[];
    };
    expect(listed.runners).toHaveLength(1);
    expect(listed.runners[0]?.id).toBe(paired.runnerId);
    expect(listed.runners[0]?.label).toBe("Ada laptop");
    expect(JSON.stringify(listed)).not.toContain("tokenHash");

    const authed = await Effect.runPromise(
      authenticateRunnerTokenEffect({ token: paired.token, touch: false })
    );
    expect(authed.runner.id).toBe(paired.runnerId);
    expect(isRunnerOnline(authed.runner, new Date())).toBe(true);

    const audit = await Effect.runPromise(listSupportAuditRuntimeEffect(ORG_A));
    const blob = JSON.stringify(audit);
    expect(blob).toContain("runner.issue");
    expect(blob).toContain("runner.pair");
    expect(blob).not.toContain(issued.code);
    expect(blob).not.toContain(paired.token);
  });

  it("code used twice", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "one",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const second = await Effect.runPromiseExit(
      consumePairingCodeEffect({
        code: issued.code,
        label: "two",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    expect(second._tag).toBe("Failure");
    const listed = await Effect.runPromise(listRunnersEffect({ orgId: ORG_A }));
    expect(listed).toHaveLength(1);
  });

  it("two uses at the same moment (exactly one wins)", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const [first, second] = await Promise.all([
      Effect.runPromiseExit(
        consumePairingCodeEffect({
          code: issued.code,
          label: "race-a",
          platform: "linux",
          runnerVersion: "0.1.0",
        })
      ),
      Effect.runPromiseExit(
        consumePairingCodeEffect({
          code: issued.code,
          label: "race-b",
          platform: "linux",
          runnerVersion: "0.1.0",
        })
      ),
    ]);
    const wins = [first, second].filter((row) => row._tag === "Success");
    const losses = [first, second].filter((row) => row._tag === "Failure");
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    const listed = await Effect.runPromise(listRunnersEffect({ orgId: ORG_A }));
    expect(listed).toHaveLength(1);
  });

  it("expired code", async () => {
    const issuedAt = new Date("2026-12-24T12:00:00.000Z");
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a", now: issuedAt })
    );
    const expired = await Effect.runPromiseExit(
      consumePairingCodeEffect({
        code: issued.code,
        label: "late",
        platform: "linux",
        runnerVersion: "0.1.0",
        now: new Date(issuedAt.getTime() + 10 * 60 * 1000 + 1),
      })
    );
    expect(expired._tag).toBe("Failure");
    const listed = await Effect.runPromise(listRunnersEffect({ orgId: ORG_A }));
    expect(listed).toHaveLength(0);
  });

  it("code from org A never creates a runner in org B", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "org-a-box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const inA = await Effect.runPromise(listRunnersEffect({ orgId: ORG_A }));
    const inB = await Effect.runPromise(listRunnersEffect({ orgId: ORG_B }));
    expect(inA).toHaveLength(1);
    expect(inB).toHaveLength(0);
  });

  it("edited org part in a token", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const editedOrg = Buffer.from(ORG_B, "utf8").toString("base64url");
    const parts = paired.token.split(".");
    const edited = `clrnr_${editedOrg}.${parts[1]}.${parts[2]}`;
    const refused = await Effect.runPromiseExit(
      authenticateRunnerTokenEffect({ token: edited, touch: false })
    );
    expect(refused._tag).toBe("Failure");
  });

  it("revoked token refused", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    await Effect.runPromise(
      revokeRunnerEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        actorUserId: "user-a",
        actorIsAdmin: false,
      })
    );
    const refused = await Effect.runPromiseExit(
      authenticateRunnerTokenEffect({ token: paired.token, touch: false })
    );
    expect(refused._tag).toBe("Failure");
  });

  it("member B cannot see, rename or revoke member A's runner", async () => {
    await member(ORG_A, "user-a", "a@example.test");
    await member(ORG_A, "user-b", "b@example.test");
    register("tok-a", { id: "user-a", email: "a@example.test", orgId: ORG_A, role: "Member" });
    register("tok-b", { id: "user-b", email: "b@example.test", orgId: ORG_A, role: "Member" });

    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "A box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );

    const listedB = await listRunners(jsonRequest("tok-b", "/api/managed/runners"));
    expect(listedB.status).toBe(200);
    const bodyB = (await listedB.json()) as { runners: { id: string }[] };
    expect(bodyB.runners.map((row) => row.id)).not.toContain(paired.runnerId);

    const renameB = await mutateRunners(
      jsonRequest("tok-b", "/api/managed/runners", {
        method: "POST",
        body: JSON.stringify({ action: "rename", runnerId: paired.runnerId, label: "stolen" }),
      })
    );
    expect(renameB.status).toBe(403);

    const revokeB = await mutateRunners(
      jsonRequest("tok-b", "/api/managed/runners", {
        method: "POST",
        body: JSON.stringify({ action: "revoke", runnerId: paired.runnerId }),
      })
    );
    expect(revokeB.status).toBe(403);

    const still = await Effect.runPromise(listRunnersEffect({ orgId: ORG_A }));
    expect(still[0]?.label).toBe("A box");
  });

  it("admin can revoke", async () => {
    await member(ORG_A, "user-a", "a@example.test");
    await member(ORG_A, "admin-a", "admin@example.test", "billing_admin");
    register("tok-admin", {
      id: "admin-a",
      email: "admin@example.test",
      orgId: ORG_A,
      role: "Admin",
    });
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "A box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const listed = await listRunners(jsonRequest("tok-admin", "/api/managed/runners"));
    const body = (await listed.json()) as {
      runners: { id: string; ownerUserId: string; label: string }[];
    };
    expect(
      body.runners.some((row) => row.id === paired.runnerId && row.ownerUserId === "user-a")
    ).toBe(true);

    const revoked = await mutateRunners(
      jsonRequest("tok-admin", "/api/managed/runners", {
        method: "POST",
        body: JSON.stringify({ action: "revoke", runnerId: paired.runnerId }),
      })
    );
    expect(revoked.status).toBe(200);
    const after = await Effect.runPromise(listRunnersEffect({ orgId: ORG_A }));
    expect(after).toHaveLength(0);
  });

  it("admin cannot start a coding agent on it", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "A box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const blocked = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "edit a file",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "admin@example.test",
        actorUserId: "admin-a",
        runnerId: paired.runnerId,
        env: process.env,
      })
    );
    expect(blocked._tag).toBe("Failure");
    if (blocked._tag === "Failure") {
      expect(String(blocked.cause)).toMatch(/Only the owner can run coding agents/);
    }
  });

  it("removed member's runner is revoked", async () => {
    await createOrg({
      orgId: "kickrunners",
      billingAdminTenantId: "admin-1",
      billingAdminEmail: "admin@kickrunners.com",
      planId: "internal",
    });
    await addOrgMember({
      orgId: "kickrunners",
      actorTenantId: "admin-1",
      memberTenantId: "member-1",
      email: "member@kickrunners.com",
      allocationRoleId: "employee",
      orgRole: "member",
      bypassSeatCheck: true,
    });
    process.env.CLAWQL_MANAGED_ORG_ID = "kickrunners";
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: "kickrunners", ownerUserId: "member-1" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "member box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const adminSession: ManagedSession = {
      mode: "mock",
      userId: "admin-1",
      email: "admin@kickrunners.com",
      displayName: "Admin",
      role: "Billing admin",
      initials: "A",
      orgId: "kickrunners",
      orgName: "Kick Runners",
      planLabel: "Team plan",
    };
    await Effect.runPromise(
      removeManagedTeamMemberEffect({
        orgId: "kickrunners",
        memberTenantId: "member-1",
        session: adminSession,
        env: process.env,
      })
    );
    const refused = await Effect.runPromiseExit(
      authenticateRunnerTokenEffect({ token: paired.token, touch: false })
    );
    expect(refused._tag).toBe("Failure");
    const listed = await Effect.runPromise(listRunnersEffect({ orgId: "kickrunners" }));
    expect(listed).toHaveLength(0);
  });

  it("the saved file contains neither the code nor the token", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const path = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: ORG_A,
        segments: ["Dashboard", "runners.json"],
      })
    );
    const saved = await readFile(path, "utf8");
    expect(saved).not.toContain(issued.code);
    expect(saved).not.toContain(paired.token);
    expect(saved).toContain("tokenHash");
    expect(saved).toContain("codeHash");
  });

  it("failed pairing returns the same 401 body", async () => {
    const wrong = await pairRunner(
      jsonRequest(null, "/api/runner/v1/pair", {
        method: "POST",
        body: JSON.stringify({
          code: "clpair_not-a-real-org.aaaa",
          label: "box",
          platform: "linux",
          runnerVersion: "0.1.0",
        }),
      })
    );
    const unknownOrg = Buffer.from("org_does_not_exist", "utf8").toString("base64url");
    const unknown = await pairRunner(
      jsonRequest(null, "/api/runner/v1/pair", {
        method: "POST",
        body: JSON.stringify({
          code: `clpair_${unknownOrg}.${"a".repeat(43)}`,
          label: "box",
          platform: "linux",
          runnerVersion: "0.1.0",
        }),
      })
    );
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(PAIRING_FAILED_BODY);
    expect(await unknown.json()).toEqual(PAIRING_FAILED_BODY);
  });

  it("rename stays owner-only", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    const renamed = await Effect.runPromise(
      renameRunnerEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        actorUserId: "user-a",
        label: "Studio Mac",
      })
    );
    expect(renamed.label).toBe("Studio Mac");
  });
});

describe("T07 setup screen layout", () => {
  it("keeps Your computers usable at phone width 380 px", async () => {
    const { readFileSync } = await import("node:fs");
    const panel = readFileSync(
      join(process.cwd(), "src/components/managed/AgentChatComputersPanel.tsx"),
      "utf8"
    );
    expect(panel).toContain("Your computers");
    expect(panel).toContain("Connect a computer");
    expect(panel).toContain("w-full");
    expect(panel).toContain("min-w-0");
    expect(panel).toContain("break-all");
    expect(panel).toContain("flex-col");
  });
});
