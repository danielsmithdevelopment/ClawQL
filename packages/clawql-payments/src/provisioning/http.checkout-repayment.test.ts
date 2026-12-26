/**
 * Signed-in self-serve checkout reuses the billing-admin org's Stripe customer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { resetDefaultAuditRingBufferForTests } from "clawql-core";
import { resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { createOrg, patchOrgBilling, resetOrgCreditsForTests } from "../credits/org.js";
import { CreditsLedgerService } from "../credits/ledger.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";

const mockCheckoutCreate = vi.hoisted(() =>
  vi.fn(async (_params?: Record<string, unknown>) => ({
    id: "cs_http_repay",
    url: "https://checkout.stripe.com/c/pay/cs_http_repay",
  }))
);

const mockPortalCreate = vi.hoisted(() =>
  vi.fn(async (_params?: { return_url?: string }) => ({
    url: "https://billing.stripe.com/session/portal_http",
  }))
);

const mockIdentity = vi.hoisted(() => ({
  claims: { sub: "sup-billing-admin", email: "admin@repay.co" },
  user: { userId: "usr_billing_admin" },
}));

vi.mock("stripe", () => ({
  default: class StripeMock {
    checkout = { sessions: { create: mockCheckoutCreate } };
    billingPortal = { sessions: { create: mockPortalCreate } };
  },
}));

vi.mock("./checkout-identity.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./checkout-identity.js")>();
  return {
    ...orig,
    resolveCheckoutSessionIdentityEffect: () => Effect.succeed(mockIdentity),
    supabaseSelfServeCheckoutEnabledEffect: () => Effect.succeed(true),
  };
});

const TEST_PRICE_FILE = new URL("../plans/stripe-prices.test.json", import.meta.url).pathname;

const { attachProvisioningRoutes } = await import("./http.js");

async function withApp(
  env: NodeJS.ProcessEnv,
  run: (base: string) => Promise<void>
): Promise<void> {
  const app = express();
  app.use(express.json());
  attachProvisioningRoutes(app, { env });
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listen address");
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await run(base);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

describe("checkout/session repayment (signed-in org)", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    mockCheckoutCreate.mockClear();
    mockPortalCreate.mockClear();
    home = await mkdtemp(join(tmpdir(), "clawql-http-repay-"));
    env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
      CLAWQL_SELF_SERVE_CHECKOUT: "1",
      CLAWQL_ENABLE_SUPABASE: "1",
      STRIPE_SECRET_KEY: "sk_test_http_repay",
    };
    resetDefaultAuditRingBufferForTests();
    resetPaymentsEffectRuntimeForTests();
    await resetPaymentAuditStoreForTests(env);
    await resetOrgCreditsForTests(env);
    await createOrg(
      {
        orgId: "repay-http",
        billingAdminTenantId: "usr_billing_admin",
        stripeCustomerId: "cus_http_reuse",
        displayName: "Repay HTTP",
      },
      env
    );
    await runPaymentsEffect(
      Effect.gen(function* () {
        const ledger = yield* CreditsLedgerService;
        yield* ledger.reset();
      }),
      env
    );
  });

  afterEach(async () => {
    resetPaymentsEffectRuntimeForTests();
    await rm(home, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("creates a new Stripe customer when the billing-admin org has no customer id", async () => {
    await resetOrgCreditsForTests(env);
    await createOrg(
      {
        orgId: "first-pay",
        billingAdminTenantId: "usr_billing_admin",
        displayName: "First Pay",
      },
      env
    );
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer fake-supabase-jwt",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "First Pay",
          ownerEmail: "admin@firstpay.co",
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
        }),
      });
      expect(res.status).toBe(201);
      expect(mockCheckoutCreate).toHaveBeenCalledOnce();
      const params = mockCheckoutCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(params.customer_email).toBe("admin@firstpay.co");
      expect(params).not.toHaveProperty("customer");
      expect(params.metadata ?? {}).not.toHaveProperty("clawql_org_id");
    });
  });

  it("advertises GET on checkout CORS preflight for options", async () => {
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/checkout/options`, { method: "OPTIONS" });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-methods")).toMatch(/GET/);
    });
  });

  it("requires org choice instead of picking the first Stripe customer", async () => {
    await createOrg(
      {
        orgId: "second-org",
        billingAdminTenantId: "usr_billing_admin",
        stripeCustomerId: "cus_other",
        displayName: "Second Org",
      },
      env
    );
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer fake-supabase-jwt",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Repay HTTP",
          ownerEmail: "admin@repay.co",
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
        }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as {
        needsOrgChoice?: boolean;
        orgs?: Array<{ orgId: string }>;
      };
      expect(body.needsOrgChoice).toBe(true);
      expect(body.orgs?.map((row) => row.orgId).sort()).toEqual(["repay-http", "second-org"]);
      expect(mockCheckoutCreate).not.toHaveBeenCalled();
    });
  });

  it("sets Stripe Checkout customer when the buyer chooses an existing org", async () => {
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer fake-supabase-jwt",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Repay HTTP",
          ownerEmail: "admin@repay.co",
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
          existingOrgId: "repay-http",
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string; url: string };
      expect(body.id).toBe("cs_http_repay");
      expect(mockCheckoutCreate).toHaveBeenCalledOnce();
      const params = mockCheckoutCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(params.customer).toBe("cus_http_reuse");
      expect(params).not.toHaveProperty("customer_email");
      expect(params.metadata).toMatchObject({ clawql_org_id: "repay-http" });
    });
  });

  it("sends active customers to the Stripe billing portal instead of Checkout", async () => {
    await resetOrgCreditsForTests(env);
    await createOrg(
      {
        orgId: "active-http",
        billingAdminTenantId: "usr_billing_admin",
        stripeCustomerId: "cus_active",
        displayName: "Active HTTP",
      },
      env
    );
    await patchOrgBilling({ orgId: "active-http", stripeSubscriptionStatus: "active" }, env);
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/checkout/session`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer fake-supabase-jwt",
        },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Active HTTP",
          ownerEmail: "admin@repay.co",
          successUrl: "https://cloud.ontologiql.com/login?next=%2F%3Fcheckout%3Dcomplete",
          cancelUrl: "https://example.com/cancel",
          billingReturnUrl: "https://cloud.ontologiql.com/login?next=%2Fsettings",
          existingOrgId: "active-http",
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { kind?: string; url: string };
      expect(body.kind).toBe("billing_portal");
      expect(body.url).toContain("billing.stripe.com");
      expect(mockPortalCreate).toHaveBeenCalledOnce();
      const portalParams = mockPortalCreate.mock.calls[0]?.[0] as { return_url?: string };
      expect(portalParams.return_url).toBe("https://cloud.ontologiql.com/login?next=%2Fsettings");
      expect(portalParams.return_url).not.toContain("checkout=complete");
      expect(mockCheckoutCreate).not.toHaveBeenCalled();
    });
  });
});
