/**
 * Minimal Effect layers for P4 multiprocess workers: real ACH/ACP services
 * with an injectable StripeClientService (see fake-stripe-shared.ts).
 */

import { AuditLive } from "clawql-core";
import { Effect, Layer } from "effect";
import { lokiPushLiveLayer } from "../audit/loki.js";
import { acpCheckoutLiveLayer, AcpCheckoutService } from "../acp/acp-checkout-service.js";
import { achTopupLiveLayer, AchTopupService } from "../credits/ach-topup-service.js";
import { creditsDirectoryLiveLayer } from "../credits/directory.js";
import { creditsLiveLayer } from "../credits/credits-service.js";
import { creditsLedgerLiveLayer, CreditsLedgerService } from "../credits/ledger.js";
import { creditsRequestsLiveLayer } from "../credits/requests.js";
import { creditsStepUpLiveLayer } from "../credits/step-up.js";
import { pendingActionsLiveLayer } from "../compensation/pending-actions.js";
import { paymentAuditLiveLayer, PaymentAuditService } from "../plugin/payment-audit-service.js";
import type { StripeClientService } from "../stripe/stripe-client-service.js";

function auditStack(env: NodeJS.ProcessEnv): Layer.Layer<PaymentAuditService> {
  const lokiPush = lokiPushLiveLayer(env);
  return paymentAuditLiveLayer(env).pipe(Layer.provide(Layer.mergeAll(AuditLive, lokiPush)));
}

export function achTopupHarnessLayer(
  env: NodeJS.ProcessEnv,
  stripe: Layer.Layer<StripeClientService>
): Layer.Layer<AchTopupService | CreditsLedgerService | PaymentAuditService | StripeClientService> {
  const audit = auditStack(env);
  const ledger = creditsLedgerLiveLayer(env);
  const directory = creditsDirectoryLiveLayer(env);
  const requests = creditsRequestsLiveLayer(env).pipe(Layer.provide(directory));
  const stepUp = creditsStepUpLiveLayer(env);
  const pendingActions = pendingActionsLiveLayer(env);
  const credits = creditsLiveLayer(env).pipe(
    Layer.provide(Layer.mergeAll(audit, ledger, stepUp, pendingActions, requests))
  );
  const ach = achTopupLiveLayer(env).pipe(
    Layer.provide(Layer.mergeAll(audit, stripe, credits, ledger))
  );
  return Layer.mergeAll(ach, ledger, audit, stripe);
}

export function acpCheckoutHarnessLayer(
  env: NodeJS.ProcessEnv,
  stripe: Layer.Layer<StripeClientService>
): Layer.Layer<AcpCheckoutService | PaymentAuditService | StripeClientService> {
  const audit = auditStack(env);
  const acp = acpCheckoutLiveLayer(env).pipe(Layer.provide(Layer.mergeAll(audit, stripe)));
  return Layer.mergeAll(acp, audit, stripe);
}

export async function runWithLayer<A, E, R>(
  program: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R>
): Promise<A> {
  return Effect.runPromise(program.pipe(Effect.provide(layer)));
}
