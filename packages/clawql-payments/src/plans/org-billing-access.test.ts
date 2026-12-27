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

  it("turns billing rules on when CLAWQL_HOSTED_BILLING is set", async () => {
    const hosted = {
      CLAWQL_HOME: env.CLAWQL_HOME,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_HOSTED_BILLING: "1",
      CLAWQL_PRICE_FILE: env.CLAWQL_PRICE_FILE,
    };
    await createOrg({ orgId: "hosted-flag", billingAdminTenantId: "admin" }, hosted);
    const access = await loadOrgBillingAccess("hosted-flag", hosted);
    expect(access.refused).toBe(true);
  });

  it("does not turn billing rules on for a self-hosted console with only CLAWQL_MANAGED_ORG_ID", async () => {
    const selfHosted = {
      CLAWQL_HOME: env.CLAWQL_HOME,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_ORG_ID: "self-hosted-org",
      CLAWQL_PRICE_FILE: env.CLAWQL_PRICE_FILE,
    };
    await createOrg({ orgId: "self-hosted-org", billingAdminTenantId: "admin" }, selfHosted);
    const access = await loadOrgBillingAccess("self-hosted-org", selfHosted);
    expect(access.refused).toBe(false);
    expect(access.readOnly).toBe(false);
  });

  it("turns billing rules on when only CLAWQL_MANAGED_MULTI_TENANT is set", async () => {
    const hosted = {
      CLAWQL_HOME: env.CLAWQL_HOME,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_PRICE_FILE: env.CLAWQL_PRICE_FILE,
    };
    await createOrg({ orgId: "multi", billingAdminTenantId: "admin" }, hosted);
    const access = await loadOrgBillingAccess("multi", hosted);
    expect(access.refused).toBe(true);
    expect(access.readOnly).toBe(true);
  });

  it("does not turn billing rules on for Ontologiql Local", async () => {
    const local = {
      CLAWQL_HOME: env.CLAWQL_HOME,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_ORG_ID: "local-org",
      CLAWQL_LOCAL_ONLY: "1",
      CLAWQL_PRICE_FILE: env.CLAWQL_PRICE_FILE,
    };
    await createOrg({ orgId: "local-org", billingAdminTenantId: "admin" }, local);
    const access = await loadOrgBillingAccess("local-org", local);
    expect(access.refused).toBe(false);
    expect(access.readOnly).toBe(false);
  });

  it("does not restart the 90-day window from now when current_period_end is missing", () => {
    const began = 1_700_000_000;
    const laterNow = began + 91 * 86400;
    const later = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "canceled",
      stripeCurrentPeriodEnd: null,
      readOnlySinceUnix: began,
      nowUnix: laterNow,
      hosted: true,
    });
    expect(later.deletionAtUnix).toBe(began + 90 * 86400);
    expect(later.deletionAtUnix).toBeLessThanOrEqual(laterNow);
  });

  it("allows full access for the internal plan without Stripe status", () => {
    const access = billingAccessFromOrg({
      orgId: "daniel-test",
      planId: "internal",
      stripeSubscriptionStatus: null,
      hosted: true,
    });
    expect(access.readOnly).toBe(false);
    expect(access.refused).toBe(false);
  });

  it("does not give full access to a paid plan without Stripe status", () => {
    const access = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: null,
      hosted: true,
    });
    expect(access.readOnly).toBe(true);
    expect(access.refused).toBe(false);
  });

  it("allows access only for known good subscription statuses", () => {
    for (const status of ["incomplete", "paused", "unknown_status"]) {
      const access = billingAccessFromOrg({
        orgId: "acme",
        planId: "clock-small",
        stripeSubscriptionStatus: status,
        hosted: true,
      });
      expect(access.readOnly || access.refused).toBe(true);
    }
    const active = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "active",
      hosted: true,
    });
    expect(active.readOnly).toBe(false);
    expect(active.refused).toBe(false);
  });

  it("prefers billingReadOnlySinceUnix over a far-future stripeCurrentPeriodEnd while unpaid", () => {
    const unpaidSince = 1_760_000_000;
    const yearlyPeriodEnd = unpaidSince + 365 * 86400;
    const access = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "unpaid",
      stripeCurrentPeriodEnd: yearlyPeriodEnd,
      readOnlySinceUnix: unpaidSince,
      nowUnix: unpaidSince + 10,
      hosted: true,
    });
    expect(access.deletionAtUnix).toBe(unpaidSince + 90 * 86400);
    expect(access.deletionAtUnix).toBeLessThan(yearlyPeriodEnd + 90 * 86400);
  });

  it("starts the same 90 days when card retries end", () => {
    const periodEnd = 1_700_000_000;
    const unpaid = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "unpaid",
      stripeCurrentPeriodEnd: periodEnd,
      nowUnix: periodEnd + 10,
      hosted: true,
    });
    expect(unpaid.readOnly).toBe(true);
    expect(unpaid.deletionAtUnix).toBe(periodEnd + 90 * 86400);
  });

  it("checks every JSON-RPC batch item instead of allowing an array with no method", async () => {
    const { mcpBillingAllowsBody } = await import("./org-billing-access.js");
    const access = billingAccessFromOrg({
      orgId: "acme",
      planId: "clock-small",
      stripeSubscriptionStatus: "canceled",
      stripeCurrentPeriodEnd: 1,
      nowUnix: 2,
      hosted: true,
    });
    expect(access.readOnly).toBe(true);
    expect(
      mcpBillingAllowsBody(
        [
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_ingest" } },
          { jsonrpc: "2.0", id: 2, method: "ping" },
        ],
        access
      )
    ).toBe(false);
    expect(mcpBillingAllowsBody([{ jsonrpc: "2.0", id: 1, method: "ping" }], access)).toBe(true);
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
    expect(isReadOnlyWriteAllowed({ path: "/org/export/exp_123" })).toBe(true);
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
