import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import {
  listBillingAdminCheckoutOrgsWithStripeCustomer,
  orgHasActiveStripeSubscription,
  resolveSignedInCheckoutOrg,
} from "./checkout-repayment-org.js";

describe("signed-in checkout org choice", () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repay-org-"));
    env = { CLAWQL_HOME: home, CLAWQL_CREDITS_ENABLED: "1" };
    await resetOrgCreditsForTests(env);
  });

  it("lists every billing-admin org that has a Stripe customer", async () => {
    await createOrg(
      { orgId: "no-stripe", billingAdminTenantId: "usr_admin", displayName: "No Stripe" },
      env
    );
    await createOrg(
      {
        orgId: "alpha",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_alpha",
        displayName: "Alpha Co",
      },
      env
    );
    await createOrg(
      {
        orgId: "beta",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_beta",
        displayName: "Beta Co",
      },
      env
    );
    const orgs = await listBillingAdminCheckoutOrgsWithStripeCustomer("usr_admin", env);
    expect(orgs.map((row) => row.orgId).sort()).toEqual(["alpha", "beta"]);
  });

  it("requires an explicit choice when the buyer administers multiple orgs with Stripe customers", async () => {
    await createOrg(
      {
        orgId: "alpha",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_alpha",
      },
      env
    );
    await createOrg(
      {
        orgId: "beta",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_beta",
      },
      env
    );
    const resolved = await resolveSignedInCheckoutOrg({ userId: "usr_admin", env });
    expect(resolved.kind).toBe("needs_choice");
    if (resolved.kind === "needs_choice") {
      expect(resolved.orgs).toHaveLength(2);
    }
  });

  it("accepts new company when the buyer has existing Stripe customers", async () => {
    await createOrg(
      {
        orgId: "alpha",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_alpha",
      },
      env
    );
    const resolved = await resolveSignedInCheckoutOrg({
      userId: "usr_admin",
      newCompany: true,
      env,
    });
    expect(resolved.kind).toBe("new_company");
  });

  it("resolves a chosen existing org for repayment checkout", async () => {
    await createOrg(
      {
        orgId: "alpha",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_alpha",
        stripeSubscriptionStatus: "canceled",
      },
      env
    );
    await createOrg(
      {
        orgId: "beta",
        billingAdminTenantId: "usr_admin",
        stripeCustomerId: "cus_beta",
      },
      env
    );
    const resolved = await resolveSignedInCheckoutOrg({
      userId: "usr_admin",
      existingOrgId: "beta",
      env,
    });
    expect(resolved.kind).toBe("existing");
    if (resolved.kind === "existing") {
      expect(resolved.org.orgId).toBe("beta");
    }
  });

  it("detects active Stripe subscriptions for the billing portal redirect", () => {
    expect(
      orgHasActiveStripeSubscription({
        orgId: "x",
        billingAdminTenantId: "u",
        poolTenantId: "p",
        billingAdminTenantIds: ["u"],
        rolePolicies: [],
        members: [],
        periodEndPolicy: "expire_to_pool",
        createdAt: "",
        updatedAt: "",
        stripeSubscriptionStatus: "active",
      })
    ).toBe(true);
    expect(
      orgHasActiveStripeSubscription({
        orgId: "x",
        billingAdminTenantId: "u",
        poolTenantId: "p",
        billingAdminTenantIds: ["u"],
        rolePolicies: [],
        members: [],
        periodEndPolicy: "expire_to_pool",
        createdAt: "",
        updatedAt: "",
        stripeSubscriptionStatus: "canceled",
      })
    ).toBe(false);
  });
});
