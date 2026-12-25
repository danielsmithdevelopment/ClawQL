import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { listManagedAutomationsEffect } from "./automations";
import { listManagedAuditEffect } from "./audit";
import { listManagedGatewayEffect } from "./gateway";
import {
  eraseManagedMemorySubjectEffect,
  listManagedMemoryUploadsEffect,
  resetManagedMemoryEraseEffect,
} from "./memory";
import type { ManagedSession } from "@/lib/managed/session";

import { getManagedSettingsEffect } from "./settings";
import { saveManagedSettingsEffect } from "./settings-save";

describe("managed ops surfaces", () => {
  it("lists gateway endpoints and routes in fixture mode", async () => {
    const gateway = await Effect.runPromise(
      listManagedGatewayEffect({
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(gateway.endpoints.some((e) => e.path === "/v1")).toBe(true);
    expect(gateway.routes.some((r) => r.id === "standard")).toBe(true);
  });

  it("returns empty gateway routes/sites for live orgs", async () => {
    const gateway = await Effect.runPromise(
      listManagedGatewayEffect({
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "live" },
      })
    );
    expect(gateway.source).toBe("live");
    expect(gateway.routes).toEqual([]);
    expect(gateway.sites).toEqual([]);
    expect(gateway.base).not.toMatch(/acme/i);
  });

  it("lists automations, audit, and settings", async () => {
    const automations = await Effect.runPromise(
      listManagedAutomationsEffect({
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(automations.automations.some((a) => a.id === "sec_slack")).toBe(true);
    const audit = await Effect.runPromise(
      listManagedAuditEffect({
        orgId: "org_fixture",
        env: {
          ...process.env,
          CLAWQL_MANAGED_DATA_SOURCE: "fixture",
          // Fixture path must not be refused by a shared multi-tenant CI env.
          CLAWQL_MANAGED_MULTI_TENANT: "",
          CLAWQL_MANAGED_ORG_ID: "",
        },
      })
    );
    expect(audit.source).toBe("fixture");
    expect(audit.incident?.incidentId).toBe("inc_1005_01");
    expect(audit.entries.length).toBeGreaterThan(0);

    const liveEmpty = await Effect.runPromise(
      listManagedAuditEffect({
        orgId: "org_live_empty",
        env: {
          ...process.env,
          CLAWQL_MANAGED_MULTI_TENANT: "1",
          CLAWQL_MANAGED_DATA_SOURCE: "live",
        },
      })
    );
    expect(liveEmpty.source).toBe("live");
    expect(liveEmpty.entries).toEqual([]);
    expect(liveEmpty.incident).toBeNull();
    const settings = await Effect.runPromise(
      getManagedSettingsEffect({
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(settings.org.name).toMatch(/Acme/);
    expect(settings.webhookHosts.length).toBeGreaterThan(0);

    const liveSettings = await Effect.runPromise(
      getManagedSettingsEffect({
        orgId: "org_new",
        orgName: "New Org",
        env: { ...process.env, CLAWQL_MANAGED_DATA_SOURCE: "live" },
      })
    );
    expect(liveSettings.source).toBe("live");
    expect(liveSettings.org.name).toBe("New Org");
    expect(liveSettings.webhookHosts).toEqual([]);
    expect(liveSettings.egressDomains).toEqual([]);
    expect(liveSettings.retention).toEqual([]);
    expect(liveSettings.org.securityContact).not.toMatch(/acme\.example/i);
  });

  it("reads saved Dashboard/settings.json on live GET after save", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-settings-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session: ManagedSession = {
      mode: "mock",
      userId: "tester",
      email: "tester@example.com",
      displayName: "Tester",
      role: "Org admin",
      initials: "TE",
      orgId: "org_settings_roundtrip",
      orgName: "Roundtrip Org",
      planLabel: "Developer",
    };
    await Effect.runPromise(
      saveManagedSettingsEffect({
        session,
        patch: {
          name: "Saved Org Name",
          timeZone: "America/Los_Angeles",
          securityContact: "sec@example.com",
        },
        env,
      })
    );
    const loaded = await Effect.runPromise(
      getManagedSettingsEffect({
        orgId: session.orgId,
        orgName: "Session Name Should Not Win",
        env,
      })
    );
    expect(loaded.source).toBe("live");
    expect(loaded.org.name).toBe("Saved Org Name");
    expect(loaded.org.timeZone).toBe("America/Los_Angeles");
    expect(loaded.org.securityContact).toBe("sec@example.com");
    expect(loaded.webhookHosts).toEqual([]);
  });

  it("durably erases a memory subject under CLAWQL_HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-erase-"));
    const env = { ...process.env, CLAWQL_HOME: home, CLAWQL_MANAGED_DATA_SOURCE: "fixture" };
    await Effect.runPromise(resetManagedMemoryEraseEffect({ env }));
    const uploads = await Effect.runPromise(listManagedMemoryUploadsEffect({ env }));
    expect(uploads.uploads.some((u) => u.id === "up_nw")).toBe(true);
    expect(uploads.erasurePreview.subject).toBe("Jane Okafor");
    const erased = await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: "Jane Okafor",
        acceptIrreversible: true,
        acceptAuditKept: true,
        env,
      })
    );
    expect(erased.ok).toBe(true);
    expect(erased.jobId).toMatch(/^era_/);
    const after = await Effect.runPromise(listManagedMemoryUploadsEffect({ env }));
    expect(after.erasedSubjects).toContain("Jane Okafor");
  });

  it("partitions memory erase lists so org B cannot see org A (CC1)", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-erase-mt-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    await Effect.runPromise(
      eraseManagedMemorySubjectEffect({
        subject: "Secret Subject",
        acceptIrreversible: true,
        acceptAuditKept: true,
        orgId: "org_a",
        env,
      })
    );
    const a = await Effect.runPromise(listManagedMemoryUploadsEffect({ orgId: "org_a", env }));
    const b = await Effect.runPromise(listManagedMemoryUploadsEffect({ orgId: "org_b", env }));
    expect(a.erasedSubjects).toContain("Secret Subject");
    expect(b.erasedSubjects).not.toContain("Secret Subject");
  });
});
