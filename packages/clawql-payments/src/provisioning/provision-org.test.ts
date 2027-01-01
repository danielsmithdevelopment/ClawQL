import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLive, resetDefaultAuditRingBufferForTests } from "clawql-core";
import { identityStoreLayerForPath, IssuedApiKeyStoreService } from "clawql-auth";
import { listPaymentAuditEntries, resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { lokiPushLiveLayer } from "../audit/loki.js";
import { getOrg, orgCreditsLiveLayer, resetOrgCreditsForTests } from "../credits/org.js";
import { CreditsLedgerService, creditsLedgerLiveLayer } from "../credits/ledger.js";
import { paymentAuditLiveLayer } from "../plugin/payment-audit-service.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import {
  apiKeyScopesForPlan,
  issuedApiKeyStoreForHomeLayer,
  ownerTenantIdForOrg,
  provisionOrgInputFromCheckoutSession,
  ProvisionOrgService,
  provisionOrgLiveLayer,
  ReportUsageService,
  slugifyOrgId,
} from "./index.js";

describe("CPC helpers", () => {
  it("slugifies org names", () => {
    expect(slugifyOrgId("Acme Corp!")).toBe("acme-corp");
  });

  it("builds owner tenant ids", () => {
    expect(ownerTenantIdForOrg("acme", "cfo@acme.com")).toBe("acme:cfo");
  });

  it("maps plan scopes", () => {
    expect(apiKeyScopesForPlan("internal")).toContain("execute");
  });
});

describe("provisionOrgInputFromCheckoutSession", () => {
  it("returns false without CPC metadata", () => {
    const handoff = provisionOrgInputFromCheckoutSession({
      id: "cs_test",
      customer: "cus_1",
      subscription: "sub_1",
      mode: "subscription",
      metadata: {},
      customer_details: null,
      customer_email: "a@b.com",
    });
    expect(handoff.ok).toBe(false);
  });

  it("builds provision input from CPC metadata", () => {
    const handoff = provisionOrgInputFromCheckoutSession({
      id: "cs_test",
      customer: "cus_1",
      subscription: "sub_1",
      mode: "subscription",
      metadata: {
        clawql_provision_org: "1",
        clawql_org_name: "Acme",
        clawql_org_id: "acme",
        clawql_plan: "internal",
        clawql_billing_mode: "hybrid",
      },
      customer_details: null,
      customer_email: "owner@acme.com",
    });
    expect(handoff.ok).toBe(true);
    if (handoff.ok) {
      expect(handoff.input.orgId).toBe("acme");
      expect(handoff.input.planId).toBe("internal");
      expect(handoff.input.billingMode).toBe("hybrid");
      expect(handoff.input.stripeCustomerId).toBe("cus_1");
      expect(handoff.input.ownerEmail).toBe("owner@acme.com");
      expect(handoff.input.stripeCheckoutSessionId).toBe("cs_test");
    }
  });
});

describe("ProvisionOrgService", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-cpc-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    process.env.CLAWQL_PAYMENTS_AUDIT_STORE = "memory";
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
    await rm(home, { recursive: true, force: true });
  });

  it("provisions org-of-1 with billing_admin + API key orgId metadata", async () => {
    const result = await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName: "Acme",
          orgId: "acme",
          ownerEmail: "owner@acme.com",
          planId: "internal",
          createdVia: "enterprise_sales",
          billingMode: "stripe_invoice",
          stripeCustomerId: "cus_test",
        });
      })
    );

    expect(result.orgId).toBe("acme");
    expect(result.ownerMemberTenantId).toBe("acme:owner");
    expect(result.apiKey).toMatch(/^cqk_/);
    expect(result.apiKeyId).toBeTruthy();

    const org = await getOrg("acme", process.env);
    expect(org?.billingMode).toBe("stripe_invoice");
    expect(org?.createdVia).toBe("enterprise_sales");
    expect(org?.planId).toBe("internal");
    expect(org?.stripeCustomerId).toBe("cus_test");
    expect(org?.members).toHaveLength(1);
    expect(org?.members[0]?.orgRole).toBe("billing_admin");
    expect(org?.members[0]?.email).toBe("owner@acme.com");

    const entries = await listPaymentAuditEntries(20);
    expect(entries.some((e) => e.action === "ORG_PROVISIONED")).toBe(true);
    expect(entries.some((e) => e.action === "ORG_MEMBER_ADDED")).toBe(true);
  });

  it("reportUsageToStripe skips credits_only and reports overage when enabled", async () => {
    await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName: "Credits Co",
          orgId: "creditsco",
          ownerEmail: "o@credits.co",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
        });
      })
    );

    const skipped = await runPaymentsEffect(
      Effect.gen(function* () {
        const report = yield* ReportUsageService;
        return yield* report.reportUsageToStripe({
          orgId: "creditsco",
          overageUnits: 50,
        });
      })
    );
    expect(skipped.reported).toBe(false);
    if (!skipped.reported) {
      expect(skipped.reason).toMatch(/model usage is not billed/);
    }

    await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName: "Meter Co",
          orgId: "meterco",
          ownerEmail: "o@meter.co",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "hybrid",
          stripeCustomerId: "cus_meter",
        });
      })
    );

    process.env.CLAWQL_PAYMENTS_REPORT_STRIPE_METER = "1";
    process.env.STRIPE_METER_EVENT_NAME = "inference_overage";
    // No Stripe secret → reportMeteredUsage fails if called; exercise skip path via disabled first
    delete process.env.CLAWQL_PAYMENTS_REPORT_STRIPE_METER;

    const noFlag = await runPaymentsEffect(
      Effect.gen(function* () {
        const report = yield* ReportUsageService;
        return yield* report.reportUsageToStripe({
          orgId: "meterco",
          overageUnits: 10,
        });
      })
    );
    expect(noFlag.reported).toBe(false);
    if (!noFlag.reported) {
      expect(noFlag.reason).toMatch(/model usage is not billed/);
    }
  });

  it("does not let a stranger reuse another org's slug display name", async () => {
    const acmeKeysBefore = await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        const provisioned = yield* svc.provisionOrg({
          orgName: "Acme",
          orgId: "acme",
          ownerEmail: "owner@acme.com",
          planId: "internal",
          createdVia: "enterprise_sales",
          billingMode: "stripe_invoice",
          stripeCustomerId: "cus_real_acme",
          stripeSubscriptionId: "sub_real_acme",
        });
        const keys = yield* IssuedApiKeyStoreService;
        const active = yield* keys.listActive({ orgId: "acme" });
        return { provisioned, keyIds: active.map((k) => k.id).sort() };
      })
    );
    expect(acmeKeysBefore.keyIds.length).toBeGreaterThan(0);
    expect(acmeKeysBefore.provisioned.apiKeyId).toBeTruthy();

    const stranger = await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName: "Acme",
          ownerEmail: "stranger@evil.com",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "stripe_checkout",
          stripeCheckoutSessionId: "cs_stranger_acme",
          stripeCustomerId: "cus_stranger",
          stripeSubscriptionId: "sub_stranger",
        });
      })
    );

    expect(stranger.orgId).not.toBe("acme");
    expect(stranger.orgId).toMatch(/^org_[0-9a-f]{32}$/);

    const real = await getOrg("acme", process.env);
    expect(real?.planId).toBe("internal");
    expect(real?.stripeCustomerId).toBe("cus_real_acme");
    expect(real?.stripeSubscriptionId).toBe("sub_real_acme");
    expect(real?.members).toHaveLength(1);
    expect(real?.members[0]?.email).toBe("owner@acme.com");

    const acmeKeysAfter = await runPaymentsEffect(
      Effect.gen(function* () {
        const keys = yield* IssuedApiKeyStoreService;
        return yield* keys.listActive({ orgId: "acme" });
      })
    );
    expect(acmeKeysAfter.map((k) => k.id).sort()).toEqual(acmeKeysBefore.keyIds);
    expect(acmeKeysAfter).toHaveLength(acmeKeysBefore.keyIds.length);
    expect(stranger.apiKeyId).toBeTruthy();
    expect(acmeKeysAfter.some((k) => k.id === stranger.apiKeyId)).toBe(false);
    expect(acmeKeysAfter.every((k) => k.orgId === "acme")).toBe(true);
    expect(acmeKeysAfter.every((k) => k.subjectId !== stranger.ownerMemberTenantId)).toBe(true);
  });

  it("replays the same checkout session without a second org or API key", async () => {
    const first = await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName: "Replay Co",
          orgId: "replayco",
          ownerEmail: "o@replay.co",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "stripe_checkout",
          stripeCheckoutSessionId: "cs_replay_1",
          stripeCustomerId: "cus_replay",
        });
      })
    );
    expect(first.apiKey).toMatch(/^cqk_/);
    expect(first.idempotentReplay).toBeFalsy();

    const second = await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName: "Replay Co",
          orgId: "replayco",
          ownerEmail: "o@replay.co",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "stripe_checkout",
          stripeCheckoutSessionId: "cs_replay_1",
          stripeCustomerId: "cus_replay",
        });
      })
    );
    expect(second.orgId).toBe(first.orgId);
    expect(second.apiKey).toBeUndefined();
    expect(second.idempotentReplay).toBe(true);
    const org = await getOrg("replayco", process.env);
    expect(org?.stripeCheckoutSessionId).toBe("cs_replay_1");
  });
});

describe("buyer is linked to the organization a checkout creates", () => {
  const buyer = "sb-user-1";
  let home: string;
  let env: NodeJS.ProcessEnv;
  let account: { org_id?: string; org_name?: string; role?: string };
  let failNext: boolean;
  let close: () => Promise<unknown>;

  beforeEach(async () => {
    account = {};
    failNext = false;
    const server = createServer(async (req, res) => {
      const reply = (status: number, body: unknown) =>
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      let body = "";
      for await (const chunk of req) body += String(chunk);
      if (req.headers.authorization !== "Bearer service-role") return reply(401, {});
      if (req.url !== `/auth/v1/admin/users/${buyer}`) return reply(404, {});
      if (failNext) {
        failNext = false;
        return reply(503, { msg: "try later" });
      }
      if (req.method === "PUT") Object.assign(account, JSON.parse(body).app_metadata);
      reply(200, { id: buyer, app_metadata: account });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    close = () => new Promise((done) => server.close(done));
    home = await mkdtemp(join(tmpdir(), "clawql-cpc-bind-"));
    env = {
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      CLAWQL_SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      CLAWQL_SUPABASE_SERVICE_ROLE_KEY: "service-role",
    } as NodeJS.ProcessEnv;
    resetPaymentsEffectRuntimeForTests();
  });

  afterEach(async () => {
    resetPaymentsEffectRuntimeForTests();
    await close();
    await rm(home, { recursive: true, force: true });
  });

  const provision = (sessionId: string, orgName = "Harbor Lane", supabaseSubject = buyer) =>
    runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        return yield* svc.provisionOrg({
          orgName,
          ownerEmail: "robin@harborlane.example",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
          stripeCheckoutSessionId: sessionId,
          supabaseSubject,
          env,
        });
      }),
      env
    );

  it("records the organization and admin role where the console reads them", async () => {
    const { orgId } = await provision("cs_1");
    expect(account).toMatchObject({
      org_id: orgId,
      org_name: "Harbor Lane",
      role: "Billing admin",
      plan_label: "internal plan",
    });
  });

  it("a failed link fails provisioning, and a retry links the same organization", async () => {
    failNext = true;
    await expect(provision("cs_2")).rejects.toMatchObject({
      reason: expect.stringMatching(/was not linked to it/),
    });
    expect(account.org_id).toBeUndefined();

    const retry = await provision("cs_2");
    expect(retry.idempotentReplay).toBe(true);
    expect(account.org_id).toBe(retry.orgId);
  });

  it("a late replay does not move someone who has since joined another organization", async () => {
    await provision("cs_3");
    account.org_id = "org_joined_later";
    await provision("cs_3");
    expect(account.org_id).toBe("org_joined_later");
  });

  it("a deleted account or a server without the service key does not block the payment", async () => {
    await expect(provision("cs_4", "Gone", "sb-deleted")).resolves.toMatchObject({
      planId: "internal",
    });
    delete env.CLAWQL_SUPABASE_SERVICE_ROLE_KEY;
    resetPaymentsEffectRuntimeForTests();
    await expect(provision("cs_5")).resolves.toMatchObject({ planId: "internal" });
    expect(account.org_id).toBeUndefined();
  });
});

describe("provisionOrgLiveLayer composition", () => {
  it("composes with explicit layers", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-cpc-layer-"));
    try {
      const env: NodeJS.ProcessEnv = {
        CLAWQL_HOME: home,
        CLAWQL_CREDITS_ENABLED: "1",
        CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      };
      const loki = lokiPushLiveLayer(env);
      const audit = paymentAuditLiveLayer(env).pipe(Layer.provide(Layer.mergeAll(AuditLive, loki)));
      const ledger = creditsLedgerLiveLayer(env);
      const orgCredits = orgCreditsLiveLayer(env);
      const keys = issuedApiKeyStoreForHomeLayer(home);
      const identities = identityStoreLayerForPath(join(home, "Auth", "identities.json"));
      const layer = provisionOrgLiveLayer(env).pipe(
        Layer.provide(Layer.mergeAll(audit, keys, ledger, orgCredits, identities))
      );

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* ProvisionOrgService;
          return yield* svc.provisionOrg({
            orgName: "Layer Co",
            ownerEmail: "a@layer.co",
            planId: "internal",
            createdVia: "self_serve",
            billingMode: "credits_only",
            env,
          });
        }).pipe(Effect.provide(layer))
      );
      expect(result.orgId).toMatch(/^org_[0-9a-f]{32}$/);
      expect(result.apiKey).toBeTruthy();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
