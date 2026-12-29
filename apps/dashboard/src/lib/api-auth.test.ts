import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOrgMember, createOrg, removeOrgMember, resetOrgCreditsForTests } from "clawql-payments";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { damageState } from "../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  assertActiveOrgMembership,
  assertApiHostAllowed,
  isE2eApprovalProof,
  isWebAuthnApprovalProof,
  maskSecretValue,
  requireManagedOrgSession,
  sessionCanApprove,
  sessionHasOrg,
  sessionIsAdmin,
  sessionMatchesDeployOrg,
} from "./api-auth";
import { MOCK_MANAGED_SESSION } from "./managed/session";
import {
  applyManagedEnv,
  makeClawqlHome,
  managedRequest,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

describe("api-auth", () => {
  const prevHost = process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS;
  const prevE2e = process.env.CLAWQL_E2E_HARNESS;

  afterEach(() => {
    if (prevHost === undefined) delete process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS;
    else process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = prevHost;
    if (prevE2e === undefined) delete process.env.CLAWQL_E2E_HARNESS;
    else process.env.CLAWQL_E2E_HARNESS = prevE2e;
  });

  it("rejects non-allowlisted Host headers", () => {
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost";
    const req = new Request("http://evil.example/api/local/providers", {
      headers: { host: "evil.example" },
    });
    const denied = assertApiHostAllowed(req);
    expect(denied?.status).toBe(403);
  });

  it("allows loopback Host", () => {
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost";
    const req = new Request("http://127.0.0.1:3040/api/local/providers", {
      headers: { host: "127.0.0.1:3040" },
    });
    expect(assertApiHostAllowed(req)).toBeNull();
  });

  it("masks provider secret values", () => {
    expect(maskSecretValue("sk-abcdefghijklmnop")).toMatch(/•+mnop$/);
    expect(maskSecretValue("ab")).toBe("••••");
  });

  it("accepts only structured WebAuthn proofs (AA2)", () => {
    expect(
      isWebAuthnApprovalProof({
        method: "webauthn",
        response: { id: "cred", response: {} },
      })
    ).toBe(true);
    expect(
      isWebAuthnApprovalProof({
        method: "nfc_security_key",
        attestation: "fixture-nfc:deadbeef",
      })
    ).toBe(false);
    expect(
      isWebAuthnApprovalProof({
        method: "webauthn",
        signature: "deadbeef",
        credentialId: "cred",
      })
    ).toBe(false);
    expect(isWebAuthnApprovalProof("session_hmac_blob")).toBe(false);
  });

  it("rejects e2e proofs outside the harness", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    delete process.env.CLAWQL_E2E_HARNESS;
    expect(isE2eApprovalProof("e2e-passkey")).toBe(false);
    process.env.CLAWQL_E2E_HARNESS = "1";
    expect(isE2eApprovalProof("e2e-passkey")).toBe(true);
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  });

  it("rejects e2e-passkey in production even with CLAWQL_E2E_HARNESS=1 (V1)", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevE2e = process.env.CLAWQL_E2E_HARNESS;
    process.env.NODE_ENV = "production";
    process.env.CLAWQL_E2E_HARNESS = "1";
    expect(isE2eApprovalProof("e2e-passkey")).toBe(false);
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevE2e === undefined) delete process.env.CLAWQL_E2E_HARNESS;
    else process.env.CLAWQL_E2E_HARNESS = prevE2e;
  });

  it("recognizes approver roles", () => {
    expect(sessionCanApprove(MOCK_MANAGED_SESSION)).toBe(true);
    expect(sessionCanApprove({ ...MOCK_MANAGED_SESSION, role: "Member" })).toBe(false);
  });

  it("requires org membership and admin for privileged surfaces (BB1)", () => {
    expect(sessionHasOrg(MOCK_MANAGED_SESSION)).toBe(true);
    expect(sessionHasOrg({ ...MOCK_MANAGED_SESSION, orgId: "" })).toBe(false);
    expect(sessionIsAdmin(MOCK_MANAGED_SESSION)).toBe(true);
    expect(sessionIsAdmin({ ...MOCK_MANAGED_SESSION, role: "Member" })).toBe(false);
    expect(sessionCanApprove({ ...MOCK_MANAGED_SESSION, orgId: "" })).toBe(false);
  });

  it("requires session org to match CLAWQL_MANAGED_ORG_ID when set (CC1)", () => {
    expect(sessionMatchesDeployOrg(MOCK_MANAGED_SESSION, { CLAWQL_MANAGED_ORG_ID: "" })).toBe(true);
    expect(
      sessionMatchesDeployOrg(MOCK_MANAGED_SESSION, {
        CLAWQL_MANAGED_ORG_ID: MOCK_MANAGED_SESSION.orgId,
      })
    ).toBe(true);
    expect(
      sessionMatchesDeployOrg(MOCK_MANAGED_SESSION, {
        CLAWQL_MANAGED_ORG_ID: "org_other",
      })
    ).toBe(false);
  });
});

describe("assertActiveOrgMembership (TEAM-14)", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-team14-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    await resetOrgCreditsForTests(process.env);
  });

  afterEach(async () => {
    delete process.env.CLAWQL_HOME;
    delete process.env.CLAWQL_CREDITS_ENABLED;
    delete process.env.CLAWQL_MANAGED_HOSTING;
    await rm(home, { recursive: true, force: true });
  });

  it("allows when org store has no record (fixture / pre-provision)", async () => {
    const result = await assertActiveOrgMembership({
      ...MOCK_MANAGED_SESSION,
      orgId: "org_missing",
      userId: "anyone",
    });
    expect(result.ok).toBe(true);
  });

  it("returns 401 when the user was removed but session still carries org_id", async () => {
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
    await removeOrgMember(
      { orgId: "kickco", actorTenantId: "admin-1", memberTenantId: "member-1" },
      process.env
    );

    const lingering: typeof MOCK_MANAGED_SESSION = {
      ...MOCK_MANAGED_SESSION,
      mode: "supabase",
      userId: "member-1",
      email: "member@kickco.com",
      orgId: "kickco",
      orgName: "Kick Co",
      role: "Member",
    };
    const result = await assertActiveOrgMembership(lingering);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
      const body = (await result.response.json()) as { error?: string };
      expect(body.error).toMatch(/not an active member/i);
    }
  });

  it("rejects a different identity that only shares a member email", async () => {
    await createOrg(
      {
        orgId: "mailco",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@mailco.com",
        planId: "team",
        allowedEmailDomains: ["mailco.com"],
      },
      process.env
    );
    const result = await assertActiveOrgMembership({
      ...MOCK_MANAGED_SESSION,
      mode: "supabase",
      userId: "other-account",
      email: "admin@mailco.com",
      emailVerified: true,
      orgId: "mailco",
      role: "Billing admin",
    });
    expect(result.ok).toBe(false);
  });

  it("binds a verified email only when the member has no user id yet", async () => {
    await createOrg(
      {
        orgId: "slugco",
        billingAdminTenantId: "slugco:owner",
        billingAdminEmail: "owner@slugco.com",
        planId: "team",
        allowedEmailDomains: ["slugco.com"],
      },
      process.env
    );
    const unverified = await assertActiveOrgMembership({
      ...MOCK_MANAGED_SESSION,
      mode: "supabase",
      userId: "sb-owner",
      email: "owner@slugco.com",
      emailVerified: false,
      orgId: "slugco",
      role: "Billing admin",
    });
    expect(unverified.ok).toBe(false);

    const verified = await assertActiveOrgMembership({
      ...MOCK_MANAGED_SESSION,
      mode: "mock",
      userId: "sb-owner",
      email: "owner@slugco.com",
      emailVerified: true,
      orgId: "slugco",
      role: "Billing admin",
    });
    expect(verified.ok).toBe(true);
    const { getOrg } = await import("clawql-payments");
    const org = await getOrg("slugco", process.env);
    expect(org?.members[0]?.memberTenantId).toBe("sb-owner");
    expect(org?.billingAdminTenantIds).toContain("sb-owner");

    const second = await assertActiveOrgMembership({
      ...MOCK_MANAGED_SESSION,
      mode: "supabase",
      userId: "sb-other",
      email: "owner@slugco.com",
      emailVerified: true,
      orgId: "slugco",
      role: "Billing admin",
    });
    expect(second.ok).toBe(false);
  });

  it("answers 503, not 'not a member', when the identity store cannot be read", async () => {
    await createOrg(
      {
        orgId: "outageco",
        billingAdminTenantId: "usr_outage_admin",
        billingAdminEmail: "admin@outageco.com",
        planId: "team",
        allowedEmailDomains: ["outageco.com"],
      },
      process.env
    );
    const authDir = join(process.env.CLAWQL_HOME!, "Auth");
    await mkdir(authDir, { recursive: true });
    await damageState(join(authDir, "identities.json"), process.env, "{corrupt");
    // The member is stored as `usr_*`, so only the identity store can match this session.
    const result = await assertActiveOrgMembership({
      ...MOCK_MANAGED_SESSION,
      mode: "supabase",
      userId: "sb-outage-admin",
      email: "admin@outageco.com",
      emailVerified: true,
      orgId: "outageco",
      role: "Billing admin",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(503);
  });

  it("allows an active member", async () => {
    await createOrg(
      {
        orgId: "stayco",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@stayco.com",
        planId: "team",
        allowedEmailDomains: ["stayco.com"],
      },
      process.env
    );
    const result = await assertActiveOrgMembership({
      ...MOCK_MANAGED_SESSION,
      mode: "supabase",
      userId: "admin-1",
      email: "admin@stayco.com",
      orgId: "stayco",
      role: "Billing admin",
    });
    expect(result.ok).toBe(true);
  });
});

describe("requireManagedOrgSession TEAM-14 (removed member + lingering token)", () => {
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
    "CLAWQL_CREDITS_ENABLED",
    "CLAWQL_MANAGED_HOSTING",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-team14-wire-");
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost";
    await resetOrgCreditsForTests(process.env);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    await rm(home, { recursive: true, force: true });
  });

  it("TEAM-14: removed member with still-valid-looking session gets 401", async () => {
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
    await removeOrgMember(
      { orgId: "kickco", actorTenantId: "admin-1", memberTenantId: "member-1" },
      process.env
    );

    const token = "tok-team14-removed";
    // Token still carries org_id (IdP metadata not cleared yet / JWT not expired).
    stub.users.set(token, {
      id: "member-1",
      email: "member@kickco.com",
      app_metadata: {
        org_id: "kickco",
        org_name: "Kick Co",
        role: "Member",
      },
    });

    const auth = await requireManagedOrgSession(managedRequest(token));
    expect(auth.ok).toBe(false);
    if (!auth.ok) {
      expect(auth.response.status).toBe(401);
    }
  });
});

describe("hosted org with no plan can export and delete", () => {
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
    "CLAWQL_CREDITS_ENABLED",
    "CLAWQL_MANAGED_HOSTING",
    "CLAWQL_HOSTED_MODE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_DASHBOARD_ALLOWED_HOSTS",
    "CLAWQL_PRICE_FILE",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-noplan-export-");
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    delete process.env.CLAWQL_MANAGED_HOSTING;
    delete process.env.CLAWQL_HOSTED_MODE;
    process.env.CLAWQL_DASHBOARD_ALLOWED_HOSTS = "127.0.0.1,localhost";
    process.env.CLAWQL_PRICE_FILE = new URL(
      "../../../../packages/clawql-payments/src/plans/stripe-prices.test.json",
      import.meta.url
    ).pathname;
    await resetOrgCreditsForTests(process.env);
    await createOrg(
      {
        orgId: "noplan",
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@noplan.test",
      },
      process.env
    );
    await addOrgMember(
      {
        orgId: "noplan",
        actorTenantId: "admin-1",
        memberTenantId: "admin-1",
        email: "admin@noplan.test",
        allocationRoleId: "employee",
        orgRole: "billing_admin",
      },
      process.env
    );
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    await rm(home, { recursive: true, force: true });
  });

  it("allows export and delete when the hosted org has no plan", async () => {
    const token = "tok-noplan-admin";
    stub.users.set(token, {
      id: "admin-1",
      email: "admin@noplan.test",
      app_metadata: {
        org_id: "noplan",
        org_name: "No Plan",
        role: "Billing admin",
      },
    });
    const headers = {
      authorization: `Bearer ${token}`,
      host: "127.0.0.1:3040",
      "content-type": "application/json",
    };
    const exported = await requireManagedOrgSession(
      new Request("http://127.0.0.1:3040/org/export", { method: "GET", headers })
    );
    const deleted = await requireManagedOrgSession(
      new Request("http://127.0.0.1:3040/org/delete", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: true }),
      })
    );
    expect(exported.ok).toBe(true);
    expect(deleted.ok).toBe(true);
  });
});

describe("accessTokenAuthTimeSec (CC2)", () => {
  it("prefers auth_time then amr timestamp and never iat", async () => {
    const { accessTokenAuthTimeSec } = await import("./managed/approve-webauthn");
    const enc = (obj: object) =>
      `hdr.${Buffer.from(JSON.stringify(obj)).toString("base64url")}.sig`;
    expect(accessTokenAuthTimeSec(enc({ auth_time: 100, iat: 999, amr: [] }))).toBe(100);
    expect(
      accessTokenAuthTimeSec(
        enc({
          iat: 999,
          amr: [
            { method: "password", timestamp: 200 },
            { method: "otp", timestamp: 250 },
          ],
        })
      )
    ).toBe(250);
    expect(accessTokenAuthTimeSec(enc({ iat: 999 }))).toBeUndefined();
  });
});
