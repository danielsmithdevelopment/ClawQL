/**
 * T35 step 7 — clear sole-admin account deletion handling on POST /account/delete:
 * - Sole billing admin with other active members -> 409 `sole_billing_admin`
 * - Sole member of a 1-person org -> 409 `sole_member_company_confirmation_required`
 *   until `confirmSoleOrgDeletion: true` is passed, which cleanly deletes both!
 */
import { Effect } from "effect";
import { getOrg, OrgCreditsService } from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  managedRequest,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG_TEAM = "org_wire_sole_team";
const ORG_SOLO = "org_wire_sole_solo";

describe("POST /account/delete sole-admin handling (T35 step 7)", () => {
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
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_SUPABASE_URL",
    "CLAWQL_SUPABASE_SERVICE_ROLE_KEY",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome();
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_SUPABASE_URL = stub.baseUrl;
    process.env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    delete process.env.CLAWQL_E2E_HARNESS;
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  it("refuses with 409 sole_billing_admin when org has other active members", async () => {
    process.env.CLAWQL_MANAGED_ORG_ID = ORG_TEAM;
    await provisionInternalWireOrg(ORG_TEAM);
    const adminSub = "sub-sole-team-admin";
    const token = mintAccessTokenJwt({
      sub: adminSub,
      auth_time: Math.floor(Date.now() / 1000),
    });
    stub.users.set(token, {
      id: adminSub,
      email: "soleadmin@team.example",
      app_metadata: { role: "Org admin", org_id: ORG_TEAM, org_name: "Team Co" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG_TEAM,
      userId: adminSub,
      email: "soleadmin@team.example",
      orgRole: "billing_admin",
    });
    await runPaymentsEffect(
      Effect.gen(function* () {
        const credits = yield* OrgCreditsService;
        const org = yield* credits.get(ORG_TEAM);
        for (const m of org?.members ?? []) {
          if (m.memberTenantId !== adminSub && m.status === "active") {
            yield* credits.removeMember({
              orgId: ORG_TEAM,
              memberTenantId: m.memberTenantId,
              actorTenantId: adminSub,
            });
          }
        }
        yield* credits.addMember({
          orgId: ORG_TEAM,
          memberTenantId: "sub-teammate-1",
          actorTenantId: adminSub,
          orgRole: "member",
          allocationRoleId: "employee",
          bypassSeatCheck: true,
        });
      }),
      process.env
    );

    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({}),
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code?: string; error?: string; orgIds?: string[] };
    expect(body.code).toBe("sole_billing_admin");
    expect(body.error).toMatch(/promote another billing admin|transfer billing admin/i);
    expect(body.orgIds).toContain(ORG_TEAM);
    expect(await getOrg(ORG_TEAM, process.env)).toBeTruthy();
  });

  it("requires explicit company deletion confirmation for a 1-person org and deletes both once confirmed", async () => {
    process.env.CLAWQL_MANAGED_ORG_ID = ORG_SOLO;
    const soloSub = "sub-solo-founder";
    const token = mintAccessTokenJwt({
      sub: soloSub,
      auth_time: Math.floor(Date.now() / 1000),
    });
    stub.users.set(token, {
      id: soloSub,
      email: "founder@solo.example",
      app_metadata: { role: "Org admin", org_id: ORG_SOLO, org_name: "Solo Co" },
      user_metadata: {},
    });
    await provisionInternalWireOrg(ORG_SOLO);
    await ensureInternalWireMember({
      orgId: ORG_SOLO,
      userId: soloSub,
      email: "founder@solo.example",
      orgRole: "billing_admin",
    });
    // Ensure soloSub is the ONLY active member (remove the synthetic provisionInternalWireOrg owner if present).
    await runPaymentsEffect(
      Effect.gen(function* () {
        const credits = yield* OrgCreditsService;
        const org = yield* credits.get(ORG_SOLO);
        for (const m of org?.members ?? []) {
          if (m.memberTenantId !== soloSub && m.status === "active") {
            yield* credits.removeMember({
              orgId: ORG_SOLO,
              memberTenantId: m.memberTenantId,
              actorTenantId: soloSub,
            });
          }
        }
      }),
      process.env
    );

    const { POST } = await import("./route");
    // Step 1: without confirmation -> 409 guiding them to confirm deleting the 1-person company too.
    const unconfirmed = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({}),
      })
    );
    expect(unconfirmed.status).toBe(409);
    const unconfirmedBody = (await unconfirmed.json()) as {
      code?: string;
      error?: string;
      orgIds?: string[];
    };
    expect(unconfirmedBody.code).toBe("sole_member_company_confirmation_required");
    expect(unconfirmedBody.error).toMatch(/confirmSoleOrgDeletion/i);
    expect(unconfirmedBody.orgIds).toContain(ORG_SOLO);
    expect(await getOrg(ORG_SOLO, process.env)).toBeTruthy();

    // Step 2: with confirmSoleOrgDeletion: true -> deletes both company and account cleanly.
    const confirmed = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({ confirmSoleOrgDeletion: true }),
      })
    );
    expect(confirmed.status).toBe(200);
    const confirmedBody = (await confirmed.json()) as {
      ok?: boolean;
      result?: { status?: string; orgsDeleted?: number };
    };
    expect(confirmedBody.ok).toBe(true);
    expect(confirmedBody.result?.status).toBe("completed");
    expect(confirmedBody.result?.orgsDeleted).toBe(1);
    expect(await getOrg(ORG_SOLO, process.env)).toBeUndefined();
  });
});
