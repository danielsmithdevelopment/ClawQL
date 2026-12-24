import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { createUsageStore } from "./usage.js";
import { enforceOrgPlanResource, recordOrgPlanUsage, releaseOrgMemory } from "./org-plan-limits.js";

const testPriceFile = new URL("./stripe-prices.test.json", import.meta.url).pathname;

describe("hosted memory counts what the org stores", () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-memory-stored-"));
    env = {
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_HOSTED_MODE: "1",
      CLAWQL_PRICE_FILE: testPriceFile,
    };
    await resetOrgCreditsForTests(env);
    await createOrg({ orgId: "acme", billingAdminTenantId: "admin", planId: "clock-small" }, env);
  });

  it("adds stored megabytes instead of keeping only the largest upload", async () => {
    await recordOrgPlanUsage({ orgId: "acme", resource: "memory_mb", amount: 2, env });
    await recordOrgPlanUsage({ orgId: "acme", resource: "memory_mb", amount: 2, env });
    const usage = await createUsageStore(env).getUsage("org:acme:pool");
    expect(usage.memoryMbStored).toBe(4);
    await expect(
      enforceOrgPlanResource({ orgId: "acme", resource: "memory_mb", requested: 1, env })
    ).rejects.toThrow(/memory/i);
  });

  it("does not reset stored memory when the month changes", async () => {
    await recordOrgPlanUsage({ orgId: "acme", resource: "memory_mb", amount: 3, env });
    const store = createUsageStore(env);
    const later = await store.getUsage("org:acme:pool", "2099-01");
    expect(later.memoryMbStored).toBe(3);
  });

  it("lowers stored memory on erase", async () => {
    await recordOrgPlanUsage({ orgId: "acme", resource: "memory_mb", amount: 3, env });
    await releaseOrgMemory({ orgId: "acme", amountMb: 3, env });
    const usage = await createUsageStore(env).getUsage("org:acme:pool");
    expect(usage.memoryMbStored).toBe(0);
    await expect(
      enforceOrgPlanResource({ orgId: "acme", resource: "memory_mb", requested: 4, env })
    ).resolves.toBeUndefined();
  });

  it("skips recording plan usage on self-hosted when the org record is missing", async () => {
    const selfHosted = { ...env, CLAWQL_HOSTED_MODE: "0" };
    await expect(
      recordOrgPlanUsage({
        orgId: "no-such-org",
        resource: "documents",
        amount: 1,
        env: selfHosted,
      })
    ).resolves.toBeUndefined();
  });

  it("skips plan limits on self-hosted installs", async () => {
    const selfHosted = { ...env, CLAWQL_HOSTED_MODE: "0" };
    await recordOrgPlanUsage({ orgId: "acme", resource: "memory_mb", amount: 40, env: selfHosted });
    await expect(
      enforceOrgPlanResource({
        orgId: "acme",
        resource: "memory_mb",
        requested: 40,
        env: selfHosted,
      })
    ).resolves.toBeUndefined();
  });
});
