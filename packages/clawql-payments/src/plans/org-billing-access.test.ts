import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import {
  billingAccessFromOrg,
  isReadOnlyWriteAllowed,
  loadOrgBillingAccess,
} from "./org-billing-access.js";

describe("hosted org billing access", () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-billing-access-"));
    env = {
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_HOSTED_MODE: "1",
      CLAWQL_PRICE_FILE: new URL("./stripe-prices.test.json", import.meta.url).pathname,
    };
    process.env.CLAWQL_PRICE_FILE = env.CLAWQL_PRICE_FILE;
    await resetOrgCreditsForTests(env);
  });

  it("refuses a hosted org that has no plan", async () => {
    await createOrg({ orgId: "noplan", billingAdminTenantId: "admin" }, env);
    const access = await loadOrgBillingAccess("noplan", env);
    expect(access.refused).toBe(true);
    expect(access.readOnly).toBe(true);
  });

  it("does not refuse a self-hosted org that has no plan", async () => {
    const selfHosted = { ...env, CLAWQL_HOSTED_MODE: "0" };
    await createOrg({ orgId: "local", billingAdminTenantId: "admin" }, selfHosted);
    const access = await loadOrgBillingAccess("local", selfHosted);
    expect(access.refused).toBe(false);
    expect(access.readOnly).toBe(false);
  });

  it("keeps access until the paid period ends after cancel", () => {
    const access = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "active",
      cancelAtPeriodEnd: true,
      stripeCurrentPeriodEnd: 2_000,
      nowUnix: 1_000,
      hosted: true,
    });
    expect(access.readOnly).toBe(false);
    expect(access.refused).toBe(false);
  });

  it("is read-only for 90 days after the paid period ends, with export open", () => {
    const periodEnd = 1_700_000_000;
    const access = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "canceled",
      stripeCurrentPeriodEnd: periodEnd,
      nowUnix: periodEnd + 10,
      hosted: true,
    });
    expect(access.readOnly).toBe(true);
    expect(access.allowExport).toBe(true);
    expect(access.deletionAtUnix).toBe(periodEnd + 90 * 86400);
  });

  it("allows stop, reject, end session, revoke key, disconnect, remove member, delete org, billing and export while read-only", () => {
    expect(isReadOnlyWriteAllowed({ path: "/api/managed/agent-chat", action: "stop_turn" })).toBe(
      true
    );
    expect(
      isReadOnlyWriteAllowed({
        path: "/api/managed/agent-chat",
        action: "decide_permission",
        decision: "reject-once",
      })
    ).toBe(true);
    expect(isReadOnlyWriteAllowed({ path: "/session/end" })).toBe(true);
    expect(isReadOnlyWriteAllowed({ path: "/api/managed/keys", action: "revoke" })).toBe(true);
    expect(isReadOnlyWriteAllowed({ path: "/api/managed/connections", action: "disconnect" })).toBe(
      true
    );
    expect(isReadOnlyWriteAllowed({ path: "/api/managed/team", action: "remove" })).toBe(true);
    expect(isReadOnlyWriteAllowed({ path: "/org/delete" })).toBe(true);
    expect(isReadOnlyWriteAllowed({ path: "/api/managed/billing/portal" })).toBe(true);
    expect(isReadOnlyWriteAllowed({ path: "/org/export" })).toBe(true);
    expect(isReadOnlyWriteAllowed({ path: "/api/managed/memory", action: "upload" })).toBe(false);
    expect(
      isReadOnlyWriteAllowed({
        path: "/api/managed/agent-chat",
        action: "decide_permission",
        decision: "allow-once",
      })
    ).toBe(false);
  });
});
