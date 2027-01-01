/** The same credit request arrives twice. Each action must count once. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  paymentsServicesLiveLayer,
  resetPaymentsEffectRuntimeForTests,
} from "../runtime/payments-effect-runtime.js";
import { StripeWebhookService, stripeWebhookLiveLayer } from "../stripe/stripe-webhook-service.js";
import { retryFailedStripeWebhookEventEffect } from "../stripe/webhook-backlog-ops.js";
import {
  hasProcessedStripeEvent,
  listFailedStripeWebhookEvents,
  markStripeEventProcessed,
} from "../stripe/webhook-event-store.js";
import { balancesAfterRepeat, prepareRepeat } from "../testing/repeat-actions.js";
import { repeatSuite } from "../testing/repeat-suite.js";
import {
  appendCreditEntry,
  CreditsLedgerService,
  getCreditAccount,
  LedgerError,
  releaseHold,
} from "./ledger.js";
import { addOrgMember, allocateFromPoolToMember, createOrg, distributeOrgPeriod } from "./org.js";
import { holdOrgWaterfall } from "./org-waterfall.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "repeat-requests-"));
  process.env.CLAWQL_HOME = home;
  resetPaymentsEffectRuntimeForTests();
});
afterEach(async () => {
  resetPaymentsEffectRuntimeForTests();
  delete process.env.CLAWQL_HOME;
  await rm(home, { recursive: true, force: true });
});
const env = () => ({
  ...process.env,
  CLAWQL_CREDITS_ENABLED: "1",
  CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
});

describe("a credit request that arrives twice", () => repeatSuite(env));

describe("a top-up from Stripe", () => {
  const secret = "whsec_test";
  const event = {
    id: "evt_1",
    object: "event",
    type: "payment_intent.succeeded",
    created: 1,
    data: {
      object: {
        id: "pi_1",
        object: "payment_intent",
        amount: 500,
        amount_received: 500,
        currency: "usd",
        metadata: { clawql_credit_topup: "1", tenant_id: "ann" },
      },
    },
  };
  const balance = async () => (await getCreditAccount("ann", env())).balanceCents;

  it("stays open while the ledger does not work, and Stripe's next try credits it", async () => {
    let works = false;
    const ledger = Layer.effect(
      CreditsLedgerService,
      Effect.map(CreditsLedgerService, (service) =>
        CreditsLedgerService.of({
          ...service,
          settleTopup: (input) =>
            works
              ? service.settleTopup(input)
              : Effect.fail(new LedgerError({ reason: "the store is down" })),
        })
      )
    ).pipe(Layer.provide(paymentsServicesLiveLayer(env())));
    const services = Layer.merge(paymentsServicesLiveLayer(env()), ledger);
    const layer = Layer.provideMerge(stripeWebhookLiveLayer(), services);
    const payload = JSON.stringify(event);
    const deliver = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const webhook = yield* StripeWebhookService;
          return yield* webhook.verifyAndProcess({
            payload,
            signature: Stripe.webhooks.generateTestHeaderString({ payload, secret }),
            secret,
            env: env(),
          });
        }).pipe(Effect.provide(layer))
      );

    await expect(deliver()).rejects.toMatchObject({
      reason: expect.stringContaining("the store is down"),
    });
    expect(await hasProcessedStripeEvent("evt_1", env())).toBe(false);
    expect(await listFailedStripeWebhookEvents(env())).toEqual(["evt_1"]);
    expect(await balance()).toBe(0);

    works = true;
    await deliver();
    await deliver();
    expect(await balance()).toBe(500);
    expect(await hasProcessedStripeEvent("evt_1", env())).toBe(true);
    expect(await listFailedStripeWebhookEvents(env())).toEqual([]);
  });

  it("is repaired by an operator retry when an older version marked it as done", async () => {
    await markStripeEventProcessed("evt_1", env());
    for (let i = 0; i < 2; i++) {
      await Effect.runPromise(
        retryFailedStripeWebhookEventEffect({
          eventId: "evt_1",
          operator: "operator:test",
          event: event as never,
          env: env(),
        })
      );
      expect(await balance()).toBe(500);
    }
  });
});

describe("an org action that is repeated after the balances changed", () => {
  const give = (tenantId: string, deltaCents: number) =>
    appendCreditEntry({ tenantId, deltaCents, kind: "topup_settled" }, env());

  it("keeps the first split of a spend, also when the member had nothing", async () => {
    await prepareRepeat(env());
    const spend = () =>
      holdOrgWaterfall(
        {
          orgId: "acme",
          memberTenantId: "admin",
          amountCents: 10_700,
          idempotencyKey: "spend-1",
        },
        env()
      );
    const first = await spend();
    expect(first.slices.map((slice) => [slice.kind, slice.amountCents])).toEqual([
      ["pool", 10_000],
      ["overage", 700],
    ]);
    await give("admin", 5_000);
    await give("org:acme:pool", 5_000);
    expect((await spend()).slices).toEqual(first.slices);
    expect(await balancesAfterRepeat(env())).toMatchObject({ admin: 5_000, pool: 5_000 });
  });

  it("does not count a spend that was given back as paid", async () => {
    await prepareRepeat(env());
    const spend = () =>
      holdOrgWaterfall(
        { orgId: "acme", memberTenantId: "ann", amountCents: 500, idempotencyKey: "spend-1" },
        env()
      );
    await spend();
    await releaseHold({ tenantId: "ann", idempotencyKey: "spend-1:member" }, env());
    await expect(spend()).rejects.toMatchObject({ reason: expect.stringContaining("given back") });
    expect(await balancesAfterRepeat(env())).toMatchObject({ ann: 10_000, pool: 10_000 });
  });

  it("refuses a spend key that comes back with another amount", async () => {
    await prepareRepeat(env());
    const spend = (amountCents: number) =>
      holdOrgWaterfall(
        { orgId: "acme", memberTenantId: "ann", amountCents, idempotencyKey: "spend-1" },
        env()
      );
    await spend(500);
    await expect(spend(600)).rejects.toMatchObject({
      reason: expect.stringContaining("different amount"),
    });
    expect(await balancesAfterRepeat(env())).toMatchObject({ ann: 9_500, pool: 10_000 });
  });

  it("answers a repeated allocation that filled the member up to the limit", async () => {
    await createOrg(
      {
        orgId: "capped",
        billingAdminTenantId: "admin",
        rolePolicies: [{ roleId: "intern", defaultGrantCents: 0, maxBalanceCents: 1_000 }],
      },
      env()
    );
    await addOrgMember(
      {
        orgId: "capped",
        memberTenantId: "cat",
        actorTenantId: "admin",
        allocationRoleId: "intern",
      },
      env()
    );
    await give("org:capped:pool", 5_000);
    const allocate = (idempotencyKey: string) =>
      allocateFromPoolToMember(
        {
          orgId: "capped",
          toMemberTenantId: "cat",
          amountCents: 1_000,
          actorTenantId: "admin",
          idempotencyKey,
        },
        env()
      );
    const first = await allocate("a");
    expect(await allocate("a")).toMatchObject({
      transferId: first.transferId,
      alreadyExisted: true,
    });
    await expect(allocate("b")).rejects.toThrow(/exceed/);
  });

  it("does not recall credits that arrive after the distribution of that period", async () => {
    await prepareRepeat(env());
    const distribute = () =>
      distributeOrgPeriod(
        { orgId: "acme", actorTenantId: "admin", idempotencyPrefix: "2027-01" },
        env()
      );
    await distribute();
    const before = await balancesAfterRepeat(env());
    await give("admin", 700);
    await give("ann", 700);
    await distribute();
    expect(await balancesAfterRepeat(env())).toEqual({
      ...before,
      admin: before.admin! + 700,
      ann: before.ann! + 700,
    });
  });
});
