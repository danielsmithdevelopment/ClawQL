import { describe, expect, it, vi, afterEach } from "vitest";
import { Effect, Layer } from "effect";
import { fileURLToPath } from "node:url";
import {
  buildCheckoutSessionMetadata,
  StripeBillingService,
  stripeBillingLiveLayer,
  type CheckoutSessionInput,
} from "./stripe-billing-service.js";
import { StripeClientService } from "./stripe-client-service.js";
import { paymentsConfigLiveLayer } from "../config/payments-config-service.js";
import { resetPaymentsEffectRuntimeForTests } from "../runtime/payments-effect-runtime.js";
import { createOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_PRICE_FILE = fileURLToPath(new URL("../plans/stripe-prices.test.json", import.meta.url));

describe("buildCheckoutSessionMetadata", () => {
  it("emits CPC keys for provisionOrg handoff", () => {
    expect(
      buildCheckoutSessionMetadata({
        orgName: " Acme ",
        plan: "clock-small",
        ownerEmail: " owner@acme.com ",
        billingMode: "hybrid",
      })
    ).toEqual({
      clawql_provision_org: "1",
      clawql_org_name: "Acme",
      clawql_plan: "clock-small",
      clawql_billing_mode: "hybrid",
      clawql_owner_email: "owner@acme.com",
    });
  });

  it("defaults billingMode to stripe_checkout", () => {
    expect(
      buildCheckoutSessionMetadata({
        orgName: "Co",
        plan: "clock-large",
        ownerEmail: "a@b.co",
      }).clawql_billing_mode
    ).toBe("stripe_checkout");
  });

  it("does not bind supabase user without proof", () => {
    expect(
      buildCheckoutSessionMetadata({
        orgName: "Co",
        plan: "clock-large",
        ownerEmail: "a@b.co",
      })
    ).not.toHaveProperty("clawql_supabase_user_id");
  });
});

describe("StripeBillingService.createCheckoutSession", () => {
  afterEach(() => {
    resetPaymentsEffectRuntimeForTests();
    vi.restoreAllMocks();
  });

  it("refuses checkout when the production price file has no paid plans", async () => {
    const mockStripeLayer = Layer.succeed(
      StripeClientService,
      StripeClientService.of({
        isConfigured: () => true,
        getClient: () =>
          Effect.succeed({
            checkout: { sessions: { create: vi.fn() } },
          } as never),
        getClientOptional: () => null,
      })
    );
    const env: NodeJS.ProcessEnv = { CLAWQL_HOME: "/tmp/clawql-checkout-test" };
    const layer = stripeBillingLiveLayer(env).pipe(
      Layer.provide(Layer.merge(mockStripeLayer, paymentsConfigLiveLayer(env)))
    );
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const billing = yield* StripeBillingService;
          return yield* billing.createCheckoutSession({
            plan: "clock-small",
            orgName: "Acme",
            ownerEmail: "owner@acme.com",
            successUrl: "https://ok",
            cancelUrl: "https://cancel",
            env,
          });
        }).pipe(Effect.provide(layer))
      )
    ).rejects.toMatchObject({
      name: expect.stringContaining("StripeApiError"),
    });
  });

  it("creates subscription Checkout with CPC metadata via mocked Stripe client", async () => {
    const create = vi.fn(async (params: Record<string, unknown>) => {
      expect(params.mode).toBe("subscription");
      expect(params.customer_email).toBe("owner@acme.com");
      expect(params.line_items).toEqual([{ price: "price_clock_small", quantity: 1 }]);
      expect(params.metadata).toMatchObject({
        clawql_provision_org: "1",
        clawql_org_name: "Acme",
        clawql_plan: "clock-small",
        clawql_billing_mode: "stripe_checkout",
        clawql_owner_email: "owner@acme.com",
      });
      return {
        id: "cs_test_123",
        url: "https://checkout.stripe.com/c/pay/cs_test_123",
      };
    });

    const mockClient = {
      checkout: { sessions: { create } },
    };

    const mockStripeLayer = Layer.succeed(
      StripeClientService,
      StripeClientService.of({
        isConfigured: () => true,
        getClient: () => Effect.succeed(mockClient as never),
        getClientOptional: () => mockClient as never,
      })
    );

    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: "/tmp/clawql-checkout-test",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
    };

    const layer = stripeBillingLiveLayer(env).pipe(
      Layer.provide(Layer.merge(mockStripeLayer, paymentsConfigLiveLayer(env)))
    );

    const input: CheckoutSessionInput = {
      plan: "clock-small",
      orgName: "Acme",
      ownerEmail: "owner@acme.com",
      successUrl: "https://ontologiql.com/signup/thanks/",
      cancelUrl: "https://ontologiql.com/signup/",
      env,
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const billing = yield* StripeBillingService;
        return yield* billing.createCheckoutSession(input);
      }).pipe(Effect.provide(layer))
    );

    expect(result).toEqual({
      kind: "checkout",
      id: "cs_test_123",
      url: "https://checkout.stripe.com/c/pay/cs_test_123",
      plan: "clock-small",
      priceId: "price_clock_small",
    });
    expect(create).toHaveBeenCalledOnce();
  });

  it("reuses an existing Stripe customer when existingOrgId is set", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repay-checkout-"));
    const create = vi.fn(async (params: Record<string, unknown>) => {
      expect(params.customer).toBe("cus_repay_existing");
      expect(params).not.toHaveProperty("customer_email");
      expect(params.metadata).toMatchObject({
        clawql_org_id: "repayco",
      });
      return {
        id: "cs_repay",
        url: "https://checkout.stripe.com/c/pay/cs_repay",
      };
    });

    const mockClient = {
      checkout: { sessions: { create } },
    };

    const mockStripeLayer = Layer.succeed(
      StripeClientService,
      StripeClientService.of({
        isConfigured: () => true,
        getClient: () => Effect.succeed(mockClient as never),
        getClientOptional: () => mockClient as never,
      })
    );

    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
    };
    await resetOrgCreditsForTests(env);
    await createOrg(
      {
        orgId: "repayco",
        billingAdminTenantId: "usr_1",
        stripeCustomerId: "cus_repay_existing",
        displayName: "Repay Co",
      },
      env
    );

    const layer = stripeBillingLiveLayer(env).pipe(
      Layer.provide(Layer.merge(mockStripeLayer, paymentsConfigLiveLayer(env)))
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const billing = yield* StripeBillingService;
        return yield* billing.createCheckoutSession({
          plan: "clock-small",
          orgName: "Repay Co",
          ownerEmail: "admin@repay.co",
          successUrl: "https://clawql.com/signup/thanks/",
          cancelUrl: "https://clawql.com/signup/",
          existingOrgId: "repayco",
          env,
        });
      }).pipe(Effect.provide(layer))
    );

    expect(result.id).toBe("cs_repay");
    expect(create).toHaveBeenCalledOnce();
  });

  it("fails validation when orgName is missing", async () => {
    const mockStripeLayer = Layer.succeed(
      StripeClientService,
      StripeClientService.of({
        isConfigured: () => true,
        getClient: () =>
          Effect.succeed({
            checkout: { sessions: { create: vi.fn() } },
          } as never),
        getClientOptional: () => null,
      })
    );
    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: "/tmp/clawql-checkout-test",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
    };
    const layer = stripeBillingLiveLayer(env).pipe(
      Layer.provide(Layer.merge(mockStripeLayer, paymentsConfigLiveLayer(env)))
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const billing = yield* StripeBillingService;
          return yield* billing.createCheckoutSession({
            plan: "clock-small",
            orgName: "  ",
            ownerEmail: "a@b.co",
            successUrl: "https://ok",
            cancelUrl: "https://cancel",
            env,
          });
        }).pipe(Effect.provide(layer))
      )
    ).rejects.toMatchObject({
      name: expect.stringContaining("StripeApiError"),
    });
  });
});
