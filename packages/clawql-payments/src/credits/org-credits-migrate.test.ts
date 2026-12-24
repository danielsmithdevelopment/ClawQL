import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, getOrg, resetOrgCreditsForTests } from "./org.js";
import { migrateOrgCreditsFile } from "./org-credits-migrate.js";
import { loadOrgCreditsFile } from "./org.js";

const TEST_PRICE_FILE = new URL("../plans/stripe-prices.test.json", import.meta.url).pathname;

describe("org-credits migration", () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-migrate-"));
    env = {
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
      CLAWQL_INTERNAL_PLAN_ORG_IDS: "daniel-test",
      CLAWQL_MANAGED_ORG_ID: "wire-org",
    };
    await resetOrgCreditsForTests(env);
  });

  it("moves Daniel test orgs from legacy team onto the internal plan on load", async () => {
    await createOrg({ orgId: "daniel-test", billingAdminTenantId: "admin", planId: "team" }, env);
    await createOrg({ orgId: "wire-org", billingAdminTenantId: "admin", planId: "pro" }, env);
    await createOrg({ orgId: "customer-x", billingAdminTenantId: "admin", planId: "team" }, env);

    expect((await getOrg("daniel-test", env))?.planId).toBe("internal");
    expect((await getOrg("wire-org", env))?.planId).toBe("internal");
    expect((await getOrg("customer-x", env))?.planId).toBe("team");
  });

  it("migrateOrgCreditsFile is idempotent", async () => {
    const file = await loadOrgCreditsFile(env);
    file.orgs["daniel-test"] = {
      ...(await createOrg(
        { orgId: "daniel-test", billingAdminTenantId: "admin", planId: "team" },
        env
      )),
    };
    const first = migrateOrgCreditsFile(file, env);
    expect(first.changed).toBe(true);
    const again = migrateOrgCreditsFile(file, env);
    expect(again.changed).toBe(false);
    expect(file.orgs["daniel-test"]?.planId).toBe("internal");
  });
});
