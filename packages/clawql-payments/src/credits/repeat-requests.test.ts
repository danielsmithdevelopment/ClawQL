/** The same credit request arrives twice. Each action must count once. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  paymentsServicesLiveLayer,
  resetPaymentsEffectRuntimeForTests,
} from "../runtime/payments-effect-runtime.js";
import { StripeWebhookService, stripeWebhookLiveLayer } from "../stripe/stripe-webhook-service.js";
import { repeatSuite } from "../testing/repeat-suite.js";
import { CreditsLedgerService, LedgerError } from "./ledger.js";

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

describe("a top-up while the ledger does not work", () => {
  it.fails("KNOWN PROBLEM: is credited when Stripe sends the event again", async () => {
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
    const event = {
      id: "evt_1",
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
    } as never;
    const balance = await Effect.runPromise(
      Effect.gen(function* () {
        const webhook = yield* StripeWebhookService;
        yield* webhook.processEvent(event, { env: env() }).pipe(Effect.ignore);
        works = true;
        yield* webhook.processEvent(event, { env: env() });
        return (yield* (yield* CreditsLedgerService).getAccount("ann")).balanceCents;
      }).pipe(Effect.provide(Layer.provideMerge(stripeWebhookLiveLayer(), services)))
    );
    expect(balance).toBe(500);
  });
});
