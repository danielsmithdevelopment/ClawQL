/** Settings rows of the launch test plan: saving, surviving a restart, and who may save. */
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  managedRequest,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_settings_wire";

describe("organization settings", () => {
  const savedEnv = { ...process.env };
  let stub: SupabaseStub;

  beforeEach(async () => {
    stub = await startSupabaseStub();
    applyManagedEnv({
      home: await makeClawqlHome("clawql-settings-wire-"),
      stub,
      extra: { CLAWQL_MANAGED_MULTI_TENANT: "1", CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040" },
    });
    await provisionInternalWireOrg(ORG);
    for (const [name, orgRole] of [
      ["ana", "billing_admin"],
      ["mia", "manager"],
      ["max", "member"],
    ] as const) {
      stub.users.set(name, {
        id: `user-${name}`,
        email: `${name}@company.test`,
        // Everyone claims to be an admin; only the org record counts.
        app_metadata: { org_id: ORG, org_name: "Company", role: "Billing admin" },
        user_metadata: { full_name: name },
      });
      await ensureInternalWireMember({
        orgId: ORG,
        userId: `user-${name}`,
        email: `${name}@company.test`,
        orgRole,
      });
    }
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    await stub.close();
  });

  async function settings(who: string, body?: unknown) {
    const { GET, POST } = await import("./route");
    const req = managedRequest(who, {
      method: body ? "POST" : "GET",
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const res = body ? await POST(req) : await GET(req);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function settingsAudit() {
    const { listSupportAuditRuntimeEffect } = await import("@/lib/managed/live/impersonation");
    const all = await Effect.runPromise(listSupportAuditRuntimeEffect(ORG));
    return all.filter((e) => e.action === "settings.update");
  }

  const CHANGE = {
    name: "Renamed Company",
    timeZone: "Europe/Lisbon",
    securityContact: "security@company.test",
    auditLogRetentionDays: 400,
  };
  const SAVED = {
    org: {
      name: "Renamed Company",
      timeZone: "Europe/Lisbon",
      securityContact: "security@company.test",
    },
    auditLogRetentionDays: 400,
  };

  it("SET-01: a saved change is there after a reload and a restart, with one audit entry", async () => {
    expect((await settings("ana", CHANGE)).status).toBe(200);
    expect((await settings("ana")).body).toMatchObject(SAVED);
    expect(await settingsAudit()).toMatchObject([
      { actor: "ana", outcome: "Saved organization settings", tone: "ok" },
    ]);

    // A new server process: every module, and anything it kept in memory, starts again.
    vi.resetModules();
    expect((await settings("ana")).body).toMatchObject(SAVED);
    // Changing one field later keeps the others.
    expect((await settings("ana", { timeZone: "UTC" })).status).toBe(200);
    expect((await settings("ana")).body).toMatchObject({
      ...SAVED,
      org: { ...SAVED.org, timeZone: "UTC" },
    });
  });

  it("SET-03: a member and a manager can neither change nor read the settings", async () => {
    expect((await settings("ana", CHANGE)).status).toBe(200);
    const audited = await settingsAudit();
    for (const who of ["max", "mia"]) {
      expect((await settings(who, { name: "Taken over" })).status, who).toBe(403);
      expect((await settings(who)).status, who).toBe(403);
    }
    expect((await settings("ana")).body).toMatchObject(SAVED);
    expect(await settingsAudit()).toEqual(audited);
  });
});
