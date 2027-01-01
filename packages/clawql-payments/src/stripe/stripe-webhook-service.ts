import Stripe from "stripe";
import { Context, Effect, Layer } from "effect";
import { PaymentsConfigService } from "../config/payments-config-service.js";
import {
  buildCreditTopupFailedEntry,
  buildCreditTopupSettledEntry,
  buildPaymentWormEntry,
  buildPayoutFailedEntry,
  buildPayoutPaidEntry,
  buildStripeInvoicePaidEntry,
  buildStripePaymentFailedEntry,
  buildStripeRefundEntry,
  buildStripeSubscriptionDunningEntry,
} from "../audit/events.js";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import { CreditsLedgerService, TOPUP_META_KEY } from "../credits/index.js";
import type { ConfigError } from "../errors/payment-errors.js";
import { PaymentError } from "../errors/payment-errors.js";
import {
  ProvisionOrgService,
  provisionOrgInputFromCheckoutSession,
} from "../provisioning/index.js";
import {
  classifyFailedInvoiceEffect,
  classifySubscriptionTransitionEffect,
  toClassifyFailedInvoiceInput,
} from "./dunning.js";
import { StripeSignatureError } from "./stripe-errors.js";
import {
  applyStripeSubscriptionBilling,
  periodEndFromSubscription,
  priceIdFromSubscription,
} from "./apply-subscription-billing.js";
import { applyBillingFromCheckoutSession } from "./checkout-session-apply.js";
import { recordWebhookMetric } from "clawql-api";
import {
  hasProcessedStripeEvent,
  markStripeEventProcessed,
  recordStripeWebhookFailure,
} from "./webhook-event-store.js";

/** Test payments are free, so a server on live keys must not act on them. */
function usesLiveStripeKey(env: NodeJS.ProcessEnv): boolean {
  return /^[a-z]+_live_/.test(env.STRIPE_SECRET_KEY?.trim() ?? "");
}

export type StripeWebhookVerifyResult =
  { ok: true; event: Stripe.Event } | { ok: false; reason: string };

export type ProcessStripeWebhookOptions = {
  tenantId?: string;
  correlationId?: string;
  env?: NodeJS.ProcessEnv;
};

export type ProcessStripeWebhookResult = {
  handled: boolean;
  eventType: string;
  eventId: string;
  /** Set when checkout.session.completed ran CPC provisionOrg. */
  provisionedOrgId?: string;
};

function tenantFromEvent(event: Stripe.Event, fallbackTenantId: string): string {
  const object = event.data.object as { metadata?: Record<string, string> };
  return object.metadata?.tenant_id?.trim() || fallbackTenantId;
}

function isCreditTopup(event: Stripe.Event): boolean {
  return (
    event.type === "payment_intent.succeeded" &&
    event.data.object.metadata?.[TOPUP_META_KEY] === "1"
  );
}

export function verifyStripeWebhookSignature(
  payload: string | Buffer,
  signature: string,
  secret: string
): StripeWebhookVerifyResult {
  if (!secret.trim()) {
    return { ok: false, reason: "webhook secret is required" };
  }
  if (!signature.trim()) {
    return { ok: false, reason: "Stripe-Signature header is required" };
  }

  try {
    const event = Stripe.webhooks.constructEvent(payload, signature, secret);
    return { ok: true, event };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: message };
  }
}

function reversedUsd(transfer: Stripe.Transfer): number | undefined {
  return transfer.amount_reversed ? transfer.amount_reversed / 100 : undefined;
}

/** Effect service for Stripe webhook verification and WORM-audited event handling. */
export class StripeWebhookService extends Context.Service<
  StripeWebhookService,
  {
    readonly verifySignature: (
      payload: string | Buffer,
      signature: string,
      secret: string
    ) => Effect.Effect<Stripe.Event, StripeSignatureError>;
    readonly processEvent: (
      event: Stripe.Event,
      options?: ProcessStripeWebhookOptions
    ) => Effect.Effect<ProcessStripeWebhookResult, ConfigError | PaymentError>;
    readonly verifyAndProcess: (input: {
      payload: string | Buffer;
      signature: string;
      secret: string;
      tenantId?: string;
      correlationId?: string;
      env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<
      ProcessStripeWebhookResult,
      StripeSignatureError | ConfigError | PaymentError
    >;
  }
>()("clawql/StripeWebhookService") {}

export function stripeWebhookLiveLayer(): Layer.Layer<
  StripeWebhookService,
  never,
  PaymentsConfigService | PaymentAuditService | CreditsLedgerService | ProvisionOrgService
> {
  return Layer.effect(
    StripeWebhookService,
    Effect.gen(function* () {
      const configService = yield* PaymentsConfigService;
      const audit = yield* PaymentAuditService;
      const ledger = yield* CreditsLedgerService;
      const provisioning = yield* ProvisionOrgService;

      const verifySignature = (payload: string | Buffer, signature: string, secret: string) =>
        Effect.sync(() => verifyStripeWebhookSignature(payload, signature, secret)).pipe(
          Effect.flatMap((result) =>
            result.ok
              ? Effect.succeed(result.event)
              : Effect.fail(new StripeSignatureError({ reason: result.reason }))
          )
        );

      const processEvent = (event: Stripe.Event, options: ProcessStripeWebhookOptions = {}) =>
        Effect.gen(function* () {
          const config = yield* configService.load();
          const tenantId = options.tenantId ?? config.tenantId ?? "default";
          const runEnv = options.env ?? process.env;
          if (event.livemode === false && usesLiveStripeKey(runEnv)) {
            return { handled: false, eventType: event.type, eventId: event.id };
          }
          const already = yield* Effect.promise(() => hasProcessedStripeEvent(event.id, runEnv));
          // The ledger credits a payment once, so a top-up always asks the ledger. Sending the
          // event again then repairs a top-up that was marked as done without a credit.
          if (already && !isCreditTopup(event)) {
            return { handled: true, eventType: event.type, eventId: event.id };
          }

          switch (event.type) {
            case "invoice.paid": {
              const invoice = event.data.object as Stripe.Invoice;
              const amountUsd = (invoice.amount_paid ?? 0) / 100;
              const paidSignal = yield* classifyFailedInvoiceEffect(
                toClassifyFailedInvoiceInput(invoice)
              );
              yield* audit.appendEntry(
                buildStripeInvoicePaidEntry({
                  tenantId: tenantFromEvent(event, tenantId),
                  amountUsd,
                  plan: config.plan,
                  correlationId: options.correlationId ?? event.id,
                  resource: invoice.id,
                  billingReason: paidSignal.billingReason,
                  isProration: paidSignal.isProration,
                  subscriptionId: paidSignal.subscriptionId ?? undefined,
                })
              );
              // Status comes only from subscription events. Invoice paid is audit-only.
              break;
            }
            case "invoice.payment_failed": {
              const invoice = event.data.object as Stripe.Invoice;
              const signal = yield* classifyFailedInvoiceEffect(
                toClassifyFailedInvoiceInput(invoice)
              );
              yield* audit.appendEntry(
                buildStripePaymentFailedEntry({
                  tenantId: tenantFromEvent(event, tenantId),
                  amountUsd: signal.amountDueUsd,
                  plan: config.plan,
                  correlationId: options.correlationId ?? event.id,
                  invoiceId: signal.invoiceId,
                  dunningStage: signal.stage,
                  billingReason: signal.billingReason,
                  attemptCount: signal.attemptCount,
                  isProration: signal.isProration,
                  subscriptionId: signal.subscriptionId,
                  hostedInvoiceUrl: signal.hostedInvoiceUrl,
                })
              );
              // Do not overwrite subscription status from invoices (unpaid must stay unpaid).
              break;
            }
            case "customer.subscription.updated": {
              const subscription = event.data.object as Stripe.Subscription;
              const previousStatus =
                typeof event.data.previous_attributes?.status === "string"
                  ? event.data.previous_attributes.status
                  : undefined;
              const transition = yield* classifySubscriptionTransitionEffect({
                previousStatus,
                subscription,
              });
              if (transition) {
                yield* audit.appendEntry(
                  buildStripeSubscriptionDunningEntry({
                    tenantId: tenantFromEvent(event, tenantId),
                    plan: config.plan,
                    correlationId: options.correlationId ?? event.id,
                    stage: transition.stage,
                    subscriptionId: transition.subscriptionId,
                    subscriptionStatus: transition.status,
                  })
                );
              }
              yield* Effect.promise(() =>
                applyStripeSubscriptionBilling({
                  subscriptionId: subscription.id,
                  customerId: subscription.customer,
                  status: String(subscription.status ?? ""),
                  priceId: priceIdFromSubscription(subscription),
                  currentPeriodEnd: periodEndFromSubscription(subscription),
                  cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
                  eventCreatedUnix: event.created,
                  orgIdHint: subscription.metadata?.clawql_org_id,
                  metadata: subscription.metadata ?? undefined,
                  env: runEnv,
                })
              );
              break;
            }
            case "customer.subscription.deleted": {
              const subscription = event.data.object as Stripe.Subscription;
              yield* Effect.promise(() =>
                applyStripeSubscriptionBilling({
                  subscriptionId: subscription.id,
                  customerId: subscription.customer,
                  status: String(subscription.status ?? "canceled"),
                  priceId: priceIdFromSubscription(subscription),
                  currentPeriodEnd: periodEndFromSubscription(subscription) ?? event.created,
                  cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
                  eventCreatedUnix: event.created,
                  orgIdHint: subscription.metadata?.clawql_org_id,
                  metadata: subscription.metadata ?? undefined,
                  env: runEnv,
                })
              );
              break;
            }
            case "checkout.session.completed":
            case "checkout.session.async_payment_succeeded": {
              // Converge with CF gateway: shared provisionOrg when CPC metadata present.
              // Gateway still owns D1 tenant upsert; Node owns org-credits + API key.
              const session = event.data.object as Stripe.Checkout.Session;
              if (session.mode === "subscription" && session.payment_status === "unpaid") {
                break;
              }
              const handoff = provisionOrgInputFromCheckoutSession(session, {
                correlationId: options.correlationId ?? event.id,
                env: options.env,
              });
              if (!handoff.ok) {
                yield* audit.appendEntry(
                  buildPaymentWormEntry({
                    eventKind: "STRIPE_SUBSCRIPTION_CREATED",
                    summary: `checkout.session.completed (no CPC metadata): ${handoff.reason}`,
                    correlationId: options.correlationId ?? event.id,
                    payload: {
                      provider: "stripe",
                      tenant_id: tenantFromEvent(event, tenantId),
                      plan: config.plan,
                      resource: session.id,
                    },
                  })
                );
                if (session.mode === "subscription") {
                  yield* Effect.tryPromise({
                    try: () => applyBillingFromCheckoutSession(session, event.created, runEnv),
                    catch: (cause) =>
                      new PaymentError({ reason: "could not read the subscription", cause }),
                  });
                }
                break;
              }
              const provisioned = yield* provisioning
                .provisionOrg({
                  ...handoff.input,
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new PaymentError({
                        reason:
                          err && typeof err === "object" && "reason" in err
                            ? String((err as { reason: string }).reason)
                            : "provisionOrg failed",
                        cause: err,
                      })
                  )
                );
              yield* Effect.tryPromise({
                try: () => applyBillingFromCheckoutSession(session, event.created, runEnv),
                catch: (cause) =>
                  new PaymentError({ reason: "could not read the subscription", cause }),
              });
              yield* Effect.promise(() => markStripeEventProcessed(event.id, runEnv));
              return {
                handled: true,
                eventType: event.type,
                eventId: event.id,
                provisionedOrgId: provisioned.orgId,
              };
            }
            case "checkout.session.async_payment_failed": {
              const session = event.data.object as Stripe.Checkout.Session;
              yield* audit.appendEntry(
                buildPaymentWormEntry({
                  eventKind: "STRIPE_PAYMENT_FAILED",
                  summary: `checkout.session.async_payment_failed ${session.id}`,
                  correlationId: options.correlationId ?? event.id,
                  payload: {
                    provider: "stripe",
                    tenant_id: tenantFromEvent(event, tenantId),
                    plan: config.plan,
                    resource: session.id,
                  },
                })
              );
              break;
            }
            case "customer.subscription.created": {
              // Hosted edge tenants are provisioned by infra/cloudflare/gateway
              // POST /webhooks/stripe → D1. This path keeps WORM audit for Node/CLI.
              const subscription = event.data.object as Stripe.Subscription;
              yield* Effect.promise(() =>
                applyStripeSubscriptionBilling({
                  subscriptionId: subscription.id,
                  customerId: subscription.customer,
                  status: String(subscription.status ?? "active"),
                  priceId: priceIdFromSubscription(subscription),
                  currentPeriodEnd: periodEndFromSubscription(subscription),
                  cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
                  eventCreatedUnix: event.created,
                  orgIdHint: subscription.metadata?.clawql_org_id,
                  metadata: subscription.metadata ?? undefined,
                  env: runEnv,
                })
              );
              yield* audit.appendEntry(
                buildPaymentWormEntry({
                  eventKind: "STRIPE_SUBSCRIPTION_CREATED",
                  summary: `Stripe subscription created ${subscription.id}`,
                  correlationId: options.correlationId ?? event.id,
                  payload: {
                    provider: "stripe",
                    tenant_id: tenantFromEvent(event, tenantId),
                    plan: config.plan,
                  },
                })
              );
              break;
            }
            case "transfer.created":
            case "transfer.updated": {
              const transfer = event.data.object as Stripe.Transfer;
              if (transfer.metadata?.clawql_payout !== "1" && event.type === "transfer.updated") {
                // Still record clawql transfers; ignore unrelated updates when no metadata.
              }
              const isClawql =
                transfer.metadata?.clawql_payout === "1" ||
                Boolean(transfer.metadata?.clawql_tenant);
              if (!isClawql && event.type === "transfer.updated") {
                return { handled: false, eventType: event.type, eventId: event.id };
              }
              if (!isClawql && event.type === "transfer.created") {
                return { handled: false, eventType: event.type, eventId: event.id };
              }
              const payoutTenant =
                transfer.metadata?.clawql_tenant?.trim() || tenantFromEvent(event, tenantId);
              if (transfer.reversed) {
                yield* audit.appendEntry(
                  buildPayoutFailedEntry({
                    tenantId: payoutTenant,
                    payoutId: transfer.id,
                    reason: "transfer.reversed",
                    amountReversedUsd: reversedUsd(transfer),
                    correlationId: options.correlationId ?? event.id,
                  })
                );
              } else if (event.type === "transfer.created") {
                // INITIATED already written at create time; treat webhook as confirmation paid.
                yield* audit.appendEntry(
                  buildPayoutPaidEntry({
                    tenantId: payoutTenant,
                    payoutId: transfer.id,
                    amountUsd: (transfer.amount ?? 0) / 100,
                    destination: "bank",
                    correlationId: options.correlationId ?? event.id,
                  })
                );
              }
              break;
            }
            case "transfer.reversed": {
              const transfer = event.data.object as Stripe.Transfer;
              yield* audit.appendEntry(
                buildPayoutFailedEntry({
                  tenantId:
                    transfer.metadata?.clawql_tenant?.trim() || tenantFromEvent(event, tenantId),
                  payoutId: transfer.id,
                  reason: "transfer.reversed",
                  amountReversedUsd: reversedUsd(transfer),
                  correlationId: options.correlationId ?? event.id,
                })
              );
              break;
            }
            case "payout.paid": {
              const payout = event.data.object as Stripe.Payout;
              yield* audit.appendEntry(
                buildPayoutPaidEntry({
                  tenantId: tenantFromEvent(event, tenantId),
                  payoutId: payout.id,
                  amountUsd: (payout.amount ?? 0) / 100,
                  destination: "bank",
                  correlationId: options.correlationId ?? event.id,
                })
              );
              break;
            }
            case "payout.failed": {
              const payout = event.data.object as Stripe.Payout;
              yield* audit.appendEntry(
                buildPayoutFailedEntry({
                  tenantId: tenantFromEvent(event, tenantId),
                  payoutId: payout.id,
                  reason: payout.failure_message || payout.failure_code || "payout.failed",
                  correlationId: options.correlationId ?? event.id,
                })
              );
              break;
            }
            case "payment_intent.succeeded": {
              const pi = event.data.object as Stripe.PaymentIntent;
              if (pi.metadata?.[TOPUP_META_KEY] !== "1") {
                return { handled: false, eventType: event.type, eventId: event.id };
              }
              const topupTenant = tenantFromEvent(event, tenantId);
              const amountCents = pi.amount_received || pi.amount || 0;
              const currency = (pi.currency ?? "usd").toLowerCase();
              if (currency !== "usd" || !Number.isInteger(amountCents) || amountCents <= 0) {
                // Credits are dollars. 500 yen is not five of them. Trying again cannot help.
                if (!already) {
                  yield* audit.appendEntry(
                    buildCreditTopupFailedEntry({
                      tenantId: topupTenant,
                      amountUsd: 0,
                      paymentIntentId: pi.id,
                      reason: `not a whole number of US cents (${currency})`,
                      correlationId: options.correlationId ?? event.id,
                    })
                  );
                }
                break;
              }
              const settled = yield* ledger
                .settleTopup({
                  tenantId: topupTenant,
                  paymentIntentId: pi.id,
                  amountCents,
                  correlationId: options.correlationId ?? event.id,
                })
                .pipe(
                  Effect.map((result) => ({ ok: true as const, ...result })),
                  Effect.catch((cause) =>
                    Effect.succeed({ ok: false as const, reason: cause.reason })
                  )
                );
              if (!settled.ok) {
                yield* audit.appendEntry(
                  buildCreditTopupFailedEntry({
                    tenantId: topupTenant,
                    amountUsd: amountCents / 100,
                    paymentIntentId: pi.id,
                    reason: settled.reason,
                    correlationId: options.correlationId ?? event.id,
                  })
                );
                // Not marked as done, so that Stripe sends the event again.
                return yield* Effect.fail(
                  new PaymentError({ reason: `top-up ${pi.id} is not saved: ${settled.reason}` })
                );
              }
              if (!settled.alreadySettled) {
                yield* audit.appendEntry(
                  buildCreditTopupSettledEntry({
                    tenantId: topupTenant,
                    amountUsd: amountCents / 100,
                    balanceUsd: settled.entry.balanceAfterCents / 100,
                    paymentIntentId: pi.id,
                    correlationId: options.correlationId ?? event.id,
                  })
                );
              }
              break;
            }
            case "payment_intent.payment_failed": {
              const pi = event.data.object as Stripe.PaymentIntent;
              if (pi.metadata?.[TOPUP_META_KEY] !== "1") {
                return { handled: false, eventType: event.type, eventId: event.id };
              }
              const failTenant = tenantFromEvent(event, tenantId);
              const failReason = pi.last_payment_error?.message || "payment_intent.payment_failed";
              yield* ledger
                .appendEntry({
                  tenantId: failTenant,
                  kind: "topup_failed",
                  deltaCents: 0,
                  paymentIntentId: pi.id,
                  correlationId: options.correlationId ?? event.id,
                  note: failReason,
                  id: `fail_${pi.id}`,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* audit.appendEntry(
                buildCreditTopupFailedEntry({
                  tenantId: failTenant,
                  amountUsd: (pi.amount || 0) / 100,
                  paymentIntentId: pi.id,
                  reason: failReason,
                  correlationId: options.correlationId ?? event.id,
                })
              );
              break;
            }
            case "charge.refunded": {
              const charge = event.data.object as Stripe.Charge;
              yield* audit.appendEntry(
                buildStripeRefundEntry({
                  tenantId: tenantFromEvent(event, tenantId),
                  amountUsd: (charge.amount_refunded ?? 0) / 100,
                  plan: config.plan,
                  correlationId: options.correlationId ?? event.id,
                  resource: charge.id,
                })
              );
              break;
            }
            default:
              yield* Effect.promise(() => markStripeEventProcessed(event.id, runEnv));
              return {
                handled: false,
                eventType: event.type,
                eventId: event.id,
              };
          }

          yield* Effect.promise(() => markStripeEventProcessed(event.id, runEnv));
          return {
            handled: true,
            eventType: event.type,
            eventId: event.id,
          };
        });

      const verifyAndProcess = (input: {
        payload: string | Buffer;
        signature: string;
        secret: string;
        tenantId?: string;
        correlationId?: string;
        env?: NodeJS.ProcessEnv;
      }) =>
        Effect.gen(function* () {
          const runEnv = input.env ?? process.env;
          const event = yield* verifySignature(input.payload, input.signature, input.secret).pipe(
            Effect.tapError(() =>
              Effect.sync(() =>
                recordWebhookMetric({ provider: "stripe", outcome: "invalid_signature" })
              )
            )
          );
          const result = yield* processEvent(event, {
            tenantId: input.tenantId,
            correlationId: input.correlationId,
            env: runEnv,
          }).pipe(
            Effect.tapError(() =>
              Effect.promise(async () => {
                recordWebhookMetric({ provider: "stripe", outcome: "error" });
                await recordStripeWebhookFailure(event.id, runEnv).catch(() => undefined);
              })
            )
          );
          recordWebhookMetric({ provider: "stripe", outcome: "ok" });
          return result;
        });

      return StripeWebhookService.of({
        verifySignature,
        processEvent,
        verifyAndProcess,
      });
    })
  );
}
