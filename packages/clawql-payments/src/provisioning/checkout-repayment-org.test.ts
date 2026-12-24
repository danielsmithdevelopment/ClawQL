import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { existingOrgIdForBillingAdminCheckout } from "./checkout-repayment-org.js";

describe("existingOrgIdForBillingAdminCheckout", () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repay-org-"));
    env = { CLAWQL_HOME: home, CLAWQL_CREDITS_ENABLED: "1" };
    await resetOrgCreditsForTests(env);
  });

  it("returns the billing-admin org when the user administers one org", async () => {
    await createOrg(
      {
        orgId: "acme",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_acme",
        displayName: "Acme",
      },
      env
    );
    expect(await existingOrgIdForBillingAdminCheckout("usr_admin", env)).toBe("acme");
  });

  it("prefers an org with a Stripe customer when the user is admin on several", async () => {
    await createOrg(
      { orgId: "no-stripe", billingAdminTenantId: "usr_admin", displayName: "No Stripe" },
      env
    );
    await createOrg(
      {
        orgId: "with-stripe",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_reuse",
        displayName: "With Stripe",
      },
      env
    );
    expect(await existingOrgIdForBillingAdminCheckout("usr_admin", env)).toBe("with-stripe");
  });

  it("returns undefined when the billing-admin org has no Stripe customer", async () => {
    await createOrg(
      { orgId: "newco", billingAdminTenantId: "usr_admin", displayName: "New Co" },
      env
    );
    expect(await existingOrgIdForBillingAdminCheckout("usr_admin", env)).toBeUndefined();
  });

  it("returns undefined when the user is not a billing admin", async () => {
    await createOrg(
      { orgId: "acme", billingAdminTenantId: "other", stripeCustomerId: "cus_x" },
      env
    );
    expect(await existingOrgIdForBillingAdminCheckout("usr_member", env)).toBeUndefined();
  });
});
