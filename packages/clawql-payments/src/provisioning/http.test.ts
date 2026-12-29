import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { resetDefaultAuditRingBufferForTests } from "clawql-core";
import { resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { findOrgsForTenant, getOrg, resetOrgCreditsForTests } from "../credits/org.js";
import { CreditsLedgerService } from "../credits/ledger.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import { attachProvisioningRoutes } from "./http.js";

const TEST_PRICE_FILE = new URL("../plans/stripe-prices.test.json", import.meta.url).pathname;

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

describe("attachProvisioningRoutes", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-cpc-http-"));
    env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      CLAWQL_PRICE_FILE: TEST_PRICE_FILE,
      CLAWQL_CPC_PROVISION_TOKEN: "test-cpc-token",
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    process.env.CLAWQL_PAYMENTS_AUDIT_STORE = "memory";
    process.env.CLAWQL_CPC_PROVISION_TOKEN = "test-cpc-token";
    resetDefaultAuditRingBufferForTests();
    resetPaymentsEffectRuntimeForTests();
    await resetPaymentAuditStoreForTests(process.env);
    await resetOrgCreditsForTests(process.env);
    await runPaymentsEffect(
      Effect.gen(function* () {
        const ledger = yield* CreditsLedgerService;
        yield* ledger.reset();
      })
    );
  });

  afterEach(async () => {
    resetPaymentsEffectRuntimeForTests();
    delete process.env.CLAWQL_HOME;
    delete process.env.CLAWQL_CREDITS_ENABLED;
    delete process.env.CLAWQL_MANAGED_HOSTING;
    delete process.env.CLAWQL_PAYMENTS_AUDIT_STORE;
    delete process.env.CLAWQL_CPC_PROVISION_TOKEN;
    await rm(home, { recursive: true, force: true });
  });

  it("rejects missing bearer", async () => {
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/provision-org`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(401);
    });
  });

  it("BILL-19: nobody creates an org without paying, or picks the internal plan", async () => {
    env.CLAWQL_SELF_SERVE_CHECKOUT = "1";
    await withApp(env, async (base) => {
      const post = (path: string, body: unknown, token?: string) =>
        fetch(`${base}/payments${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
      const org = {
        orgName: "Free Co",
        orgId: "freeco",
        ownerEmail: "owner@free.co",
        planId: "internal",
        createdVia: "self_serve",
        billingMode: "stripe_checkout",
      };
      const session = {
        id: "cs_forged",
        customer: "cus_forged",
        subscription: "sub_forged",
        mode: "subscription",
        payment_status: "paid",
        metadata: {
          clawql_provision_org: "1",
          clawql_org_name: "Free Co",
          clawql_org_id: "freeco",
          clawql_plan: "internal",
        },
        customer_email: "owner@free.co",
      };
      const receipt = { platform: "apple", productId: "any", receipt: "any", orgId: "freeco" };
      for (const token of [undefined, "not-the-token"]) {
        for (const [path, body] of [
          ["/provision-org", org],
          ["/provision-org-from-checkout", { session }],
          ["/store/verify", receipt],
        ] as const) {
          const res = await post(path, body, token);
          expect([401, 403], `${path} with ${token}`).toContain(res.status);
        }
      }
      for (const plan of ["internal", "free", "", undefined]) {
        const res = await post("/checkout/session", {
          plan,
          orgName: "Free Co",
          ownerEmail: "owner@free.co",
          successUrl: "https://app.test/ok",
          cancelUrl: "https://app.test/no",
        });
        expect(res.status, `plan ${plan}`).toBe(400);
        expect((await res.json()).error).toMatch(/plan must be/);
      }
      expect(await getOrg("freeco", process.env)).toBeUndefined();
    });
  });

  it("provisions org via HTTP", async () => {
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/provision-org`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-cpc-token",
        },
        body: JSON.stringify({
          orgName: "Http Co",
          orgId: "httpco",
          ownerEmail: "owner@http.co",
          planId: "internal",
          createdVia: "enterprise_sales",
          billingMode: "stripe_invoice",
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { orgId: string; apiKey?: string };
      expect(body.orgId).toBe("httpco");
      expect(body.apiKey).toMatch(/^cqk_/);
      const org = await getOrg("httpco", process.env);
      expect(org?.billingMode).toBe("stripe_invoice");
    });
  });

  it("provisions from checkout session payload", async () => {
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/provision-org-from-checkout`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-cpc-token",
        },
        body: JSON.stringify({
          session: {
            id: "cs_test_http",
            customer: "cus_http",
            subscription: "sub_http",
            mode: "subscription",
            metadata: {
              clawql_provision_org: "1",
              clawql_org_name: "Checkout Co",
              clawql_org_id: "checkoutco",
              clawql_plan: "internal",
            },
            customer_email: "o@checkout.co",
            customer_details: null,
          },
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { orgId: string };
      expect(body.orgId).toBe("checkoutco");
    });
  });

  it("makes one organization when the edge Worker's calls for one checkout overlap", async () => {
    await withApp(env, async (base) => {
      const orgId = `org_${"ab".repeat(16)}`;
      const send = () =>
        fetch(`${base}/payments/provision-org-from-checkout`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test-cpc-token",
          },
          body: JSON.stringify({
            session: {
              id: "cs_test_overlap",
              mode: "subscription",
              metadata: {
                clawql_provision_org: "1",
                clawql_org_name: "Overlap Co",
                clawql_org_id: orgId,
                clawql_plan: "internal",
                clawql_user_id: "usr_overlap",
              },
              customer_email: "o@overlap.co",
            },
          }),
        });
      await Promise.all([send(), send()]);
      const retry = await send();
      expect(retry.status).toBe(201);
      expect(await retry.json()).toMatchObject({ orgId, idempotentReplay: true });

      const owned = await findOrgsForTenant("usr_overlap", process.env);
      expect(owned.map((org) => org.orgId)).toEqual([orgId]);
    });
  });

  it("returns 503 for checkout/session when self-serve flag unset", async () => {
    await withApp(env, async (base) => {
      const res = await fetch(`${base}/payments/checkout/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Acme",
          ownerEmail: "a@acme.com",
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
        }),
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/CLAWQL_SELF_SERVE_CHECKOUT/);
    });
  });

  it("validates checkout/session body when self-serve enabled", async () => {
    const selfServeEnv = { ...env, CLAWQL_SELF_SERVE_CHECKOUT: "1" };
    await withApp(selfServeEnv, async (base) => {
      const res = await fetch(`${base}/payments/checkout/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan: "clock-small" }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/orgName/);
    });
  });

  it("verifies fixture store_iap purchase and reads entitlements", async () => {
    const fixtureEnv = { ...env, CLAWQL_STORE_IAP_FIXTURE: "1" };
    await withApp(fixtureEnv, async (base) => {
      const verify = await fetch(`${base}/payments/store/verify`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-cpc-token",
        },
        body: JSON.stringify({
          store: "fixture",
          productId: "clawql_pro_monthly",
          purchaseToken: `fixture_iap_http_${Date.now()}`,
          orgName: "Http Store Co",
          ownerEmail: "store@http.co",
        }),
      });
      expect(verify.status).toBe(200);
      const body = (await verify.json()) as {
        entitlements: { orgId: string; planId: string; billingMode: string };
      };
      expect(body.entitlements.planId).toBe("internal");
      expect(body.entitlements.billingMode).toBe("store_iap");

      const ent = await fetch(
        `${base}/payments/billing/entitlements?orgId=${encodeURIComponent(body.entitlements.orgId)}`,
        { headers: { authorization: "Bearer test-cpc-token" } }
      );
      expect(ent.status).toBe(200);
      const entBody = (await ent.json()) as {
        entitlements: { planId: string; productId?: string };
      };
      expect(entBody.entitlements.planId).toBe("internal");
      expect(entBody.entitlements.productId).toBe("clawql_pro_monthly");
    });
  });

  it("requires a Supabase bearer when the plugin is enabled and ignores client supabaseUserId", async () => {
    const selfServeEnv = {
      ...env,
      CLAWQL_SELF_SERVE_CHECKOUT: "1",
      CLAWQL_ENABLE_SUPABASE: "1",
      CLAWQL_SUPABASE_URL: "https://proj.supabase.co",
      CLAWQL_SUPABASE_JWT_SECRET: "test-supabase-jwt-secret-32chars!!",
      CLAWQL_SUPABASE_JWKS_URL: "",
    };
    await withApp(selfServeEnv, async (base) => {
      const missing = await fetch(`${base}/payments/checkout/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          plan: "clock-small",
          orgName: "Acme",
          ownerEmail: "a@acme.com",
          successUrl: "https://example.com/ok",
          cancelUrl: "https://example.com/cancel",
          supabaseUserId: "victim-user-id",
        }),
      });
      expect(missing.status).toBe(401);
      const cors = missing.headers.get("access-control-allow-headers") ?? "";
      expect(cors.toLowerCase()).toContain("authorization");
    });
  });
});
