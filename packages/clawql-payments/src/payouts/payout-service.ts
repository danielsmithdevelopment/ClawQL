/**
 * Platform creator payouts: Stripe Connect (bank) + live Base USDC sends.
 *
 * Money-out complement to agentic ingress rails (x402/MPP/ACP/AP2).
 */

import { Context, Effect, Layer } from "effect";
import { Data } from "effect";
import { createHash, randomUUID } from "node:crypto";
import StripeSdk from "stripe";
import type Stripe from "stripe";
import type { SentPayout } from "../compensation/pending-actions.js";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import { TaxProfileError, TaxProfileService } from "../accounting/tax-profile.js";
import {
  buildConnectAccountCreatedEntry,
  buildPayoutFailedEntry,
  buildPayoutInitiatedEntry,
  buildPayoutPaidEntry,
  buildPayoutUnconfirmedEntry,
} from "../audit/events.js";
import { StripeClientService, stripeTryPromise } from "../stripe/stripe-client-service.js";
import { StripeApiError, StripeNotConfigured } from "../stripe/stripe-errors.js";
import { STRIPE_IDEMPOTENCY_TTL_MS } from "../stripe/stripe-idempotency.js";
import {
  isPayoutsDryRun,
  isPayoutsEnabled,
  payoutsDefaultRefreshUrl,
  payoutsDefaultReturnUrl,
} from "./config.js";
import {
  PayoutPreferencesService,
  type CreatorPayoutPreference,
  type PayoutMethod,
} from "./preferences.js";
import { findUsdcTransferEffect, sendUsdcPayoutEffect, usdcReceiptTimeoutMs } from "./usdc-send.js";

export class PayoutError extends Data.TaggedError("PayoutError")<{
  readonly reason: string;
  readonly cause?: unknown;
  /** Set when the payout was sent and may have gone through: what to look up. */
  readonly unconfirmed?: string;
}> {}

type CreatePayoutInput = {
  amountUsd: number;
  destination?: PayoutMethod;
  connectAccountId?: string;
  usdcWallet?: string;
  creatorId?: string;
  tenantId?: string;
  description?: string;
  correlationId?: string;
};

export type FoundPayout =
  | { readonly status: "paid"; readonly payout: PayoutResult }
  | { readonly status: "not_paid" }
  /** Stripe has no trace of it and still knows its key, so sending it again cannot pay twice. */
  | { readonly status: "send_again" }
  | { readonly status: "unknown"; readonly reason: string };

const STRIPE_CALL = { timeout: 20_000, maxNetworkRetries: 2 } as const;
/** One hour less than Stripe promises, because the clocks can differ. */
const STRIPE_KEY_IS_SAFE_MS = STRIPE_IDEMPOTENCY_TTL_MS - 60 * 60 * 1000;

/**
 * Longest time that sending one payout can take. For Stripe: three requests of 20 seconds, and
 * two pauses of up to a minute that Stripe can ask for.
 */
export function payoutMaxDurationMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(3 * 60_000, usdcReceiptTimeoutMs(env) + 60_000);
}

/** Stripe answered and refused. After every other error the transfer may exist. */
function stripeRefused(cause: unknown): boolean {
  return (
    cause instanceof StripeSdk.errors.StripeInvalidRequestError ||
    cause instanceof StripeSdk.errors.StripeCardError ||
    cause instanceof StripeSdk.errors.StripePermissionError ||
    cause instanceof StripeSdk.errors.StripeAuthenticationError
  );
}

function stripeKeyId(env: NodeJS.ProcessEnv): string {
  return createHash("sha256")
    .update(env.STRIPE_SECRET_KEY?.trim() ?? "")
    .digest("hex")
    .slice(0, 12);
}

export type ConnectAccountResult = {
  id: string;
  email?: string;
  type: string;
  dryRun: boolean;
};

export type ConnectOnboardingLinkResult = {
  url: string;
  accountId: string;
  dryRun: boolean;
};

export type PayoutResult = {
  id: string;
  status: string;
  amountCents: number;
  destination: PayoutMethod;
  connectAccountId?: string;
  usdcWallet?: string;
  dryRun: boolean;
  transferId?: string;
  /** Base USDC transfer hash when destination=usdc and send succeeded. */
  txHash?: string;
};

/** Effect service for Stripe Connect onboarding + creator payouts. */
export class PayoutService extends Context.Service<
  PayoutService,
  {
    readonly createConnectAccount: (input: {
      email: string;
      country?: string;
      tenantId?: string;
      creatorId?: string;
      correlationId?: string;
    }) => Effect.Effect<ConnectAccountResult, PayoutError | StripeNotConfigured | StripeApiError>;
    readonly createOnboardingLink: (input: {
      accountId: string;
      returnUrl?: string;
      refreshUrl?: string;
      correlationId?: string;
    }) => Effect.Effect<
      ConnectOnboardingLinkResult,
      PayoutError | StripeNotConfigured | StripeApiError
    >;
    readonly createPayout: (
      input: CreatePayoutInput & {
        /** Repeat a bank payout with the same value to be sure that it is paid once. */
        idempotencyKey?: string;
      }
    ) => Effect.Effect<PayoutResult, PayoutError | StripeNotConfigured | StripeApiError>;
    /**
     * For callers with their own record. `beforeSend` must save the payout: it runs right before
     * the money can move. An error without `unconfirmed` means that nothing was paid.
     */
    readonly sendRecordedPayout: (
      input: CreatePayoutInput & {
        key: string;
        beforeSend: (sent: SentPayout) => Promise<void>;
      }
    ) => Effect.Effect<PayoutResult, PayoutError | StripeNotConfigured | StripeApiError>;
    /** Finds out what happened to a payout that was sent. Never sends anything. */
    readonly findPayout: (sent: SentPayout) => Effect.Effect<FoundPayout>;
    readonly setPreference: (input: {
      creatorId: string;
      method: PayoutMethod;
      connectAccountId?: string;
      usdcWallet?: string;
      email?: string;
    }) => Effect.Effect<CreatorPayoutPreference, PayoutError>;
    readonly getPreference: (
      creatorId: string
    ) => Effect.Effect<CreatorPayoutPreference | undefined, PayoutError>;
  }
>()("clawql/PayoutService") {}

export function payoutLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<
  PayoutService,
  never,
  PaymentAuditService | StripeClientService | TaxProfileService | PayoutPreferencesService
> {
  return Layer.effect(
    PayoutService,
    Effect.gen(function* () {
      const audit = yield* PaymentAuditService;
      const stripeClient = yield* StripeClientService;
      const taxProfiles = yield* TaxProfileService;
      const prefs = yield* PayoutPreferencesService;

      const toPayoutError = (error: { readonly reason: string; readonly cause?: unknown }) =>
        new PayoutError({ reason: error.reason, cause: error.cause });

      const createConnectAccount = (input: {
        email: string;
        country?: string;
        tenantId?: string;
        creatorId?: string;
        correlationId?: string;
      }) =>
        Effect.gen(function* () {
          if (!isPayoutsEnabled(env)) {
            return yield* Effect.fail(
              new PayoutError({
                reason: "Payouts disabled — set CLAWQL_PAYOUTS_ENABLED=1",
              })
            );
          }
          const email = input.email.trim();
          if (!email) {
            return yield* Effect.fail(new PayoutError({ reason: "email required" }));
          }
          const tenantId = input.tenantId?.trim() || "default";
          const country = (input.country?.trim() || "US").toUpperCase();

          if (isPayoutsDryRun(env)) {
            const id = `acct_dry_${Date.now().toString(36)}`;
            yield* audit
              .appendEntry(
                buildConnectAccountCreatedEntry({
                  tenantId,
                  accountId: id,
                  email,
                  dryRun: true,
                  correlationId: input.correlationId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
            if (input.creatorId?.trim()) {
              yield* prefs
                .set({
                  creatorId: input.creatorId!,
                  method: "bank",
                  connectAccountId: id,
                  email,
                })
                .pipe(Effect.mapError(toPayoutError));
            }
            return { id, email, type: "express", dryRun: true } satisfies ConnectAccountResult;
          }

          const stripe = yield* stripeClient.getClient();
          const account = yield* stripeTryPromise("accounts.create", (): Promise<Stripe.Account> =>
            stripe.accounts.create({
              type: "express",
              country,
              email,
              capabilities: {
                transfers: { requested: true },
              },
              metadata: {
                clawql_tenant: tenantId,
                ...(input.creatorId?.trim() ? { clawql_creator: input.creatorId.trim() } : {}),
              },
            })
          );
          yield* audit
            .appendEntry(
              buildConnectAccountCreatedEntry({
                tenantId,
                accountId: account.id,
                email,
                dryRun: false,
                correlationId: input.correlationId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          if (input.creatorId?.trim()) {
            yield* prefs
              .set({
                creatorId: input.creatorId!,
                method: "bank",
                connectAccountId: account.id,
                email,
              })
              .pipe(Effect.mapError(toPayoutError));
          }
          return {
            id: account.id,
            email: account.email ?? email,
            type: account.type ?? "express",
            dryRun: false,
          } satisfies ConnectAccountResult;
        });

      const createOnboardingLink = (input: {
        accountId: string;
        returnUrl?: string;
        refreshUrl?: string;
        correlationId?: string;
      }) =>
        Effect.gen(function* () {
          if (!isPayoutsEnabled(env)) {
            return yield* Effect.fail(
              new PayoutError({ reason: "Payouts disabled — set CLAWQL_PAYOUTS_ENABLED=1" })
            );
          }
          const accountId = input.accountId.trim();
          if (!accountId) {
            return yield* Effect.fail(new PayoutError({ reason: "accountId required" }));
          }
          if (isPayoutsDryRun(env) || accountId.startsWith("acct_dry_")) {
            return {
              url: `https://connect.stripe.com/setup/dry/${accountId}`,
              accountId,
              dryRun: true,
            } satisfies ConnectOnboardingLinkResult;
          }
          const stripe = yield* stripeClient.getClient();
          const link = yield* stripeTryPromise(
            "accountLinks.create",
            (): Promise<Stripe.AccountLink> =>
              stripe.accountLinks.create({
                account: accountId,
                refresh_url: input.refreshUrl?.trim() || payoutsDefaultRefreshUrl(env),
                return_url: input.returnUrl?.trim() || payoutsDefaultReturnUrl(env),
                type: "account_onboarding",
              })
          );
          return {
            url: link.url,
            accountId,
            dryRun: false,
          } satisfies ConnectOnboardingLinkResult;
        });

      const sendPayout = (
        input: CreatePayoutInput & {
          key: string;
          beforeSend?: (sent: SentPayout) => Promise<void>;
          bankOnly?: boolean;
        }
      ) =>
        Effect.gen(function* () {
          if (!isPayoutsEnabled(env)) {
            return yield* Effect.fail(
              new PayoutError({ reason: "Payouts disabled — set CLAWQL_PAYOUTS_ENABLED=1" })
            );
          }
          if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
            return yield* Effect.fail(new PayoutError({ reason: "amountUsd must be > 0" }));
          }
          const tenantId = input.tenantId?.trim() || "default";
          const amountCents = Math.round(input.amountUsd * 100);
          const creatorId = input.creatorId?.trim() || undefined;

          yield* taxProfiles
            .requireForPayout(creatorId ?? "")
            .pipe(
              Effect.mapError((cause) =>
                cause instanceof TaxProfileError
                  ? new PayoutError({ reason: cause.reason })
                  : new PayoutError({ reason: "tax profile check failed", cause })
              )
            );

          let destination = input.destination;
          let connectAccountId = input.connectAccountId?.trim();
          let usdcWallet = input.usdcWallet?.trim();

          if (creatorId) {
            const pref = yield* prefs.get(creatorId).pipe(Effect.mapError(toPayoutError));
            if (pref) {
              destination = destination ?? pref.method;
              connectAccountId = connectAccountId || pref.connectAccountId;
              usdcWallet = usdcWallet || pref.usdcWallet;
            }
          }
          destination = destination ?? "bank";

          if (destination === "usdc" && input.bankOnly) {
            return yield* Effect.fail(
              new PayoutError({ reason: "An idempotency key only works for bank payouts" })
            );
          }
          if (destination === "bank" && !connectAccountId) {
            return yield* Effect.fail(
              new PayoutError({
                reason: "connectAccountId required for bank payouts (or set creator preference)",
              })
            );
          }
          if (destination === "usdc" && !usdcWallet) {
            return yield* Effect.fail(
              new PayoutError({
                reason: "usdcWallet required for USDC payouts (or set creator preference)",
              })
            );
          }

          // Bank dry-run only — USDC has its own dry-run via CLAWQL_PAYOUTS_USDC_* / missing key.
          if (
            destination === "bank" &&
            (isPayoutsDryRun(env) || connectAccountId?.startsWith("acct_dry_"))
          ) {
            const id = `po_dry_${Date.now().toString(36)}`;
            yield* audit
              .appendEntry(
                buildPayoutInitiatedEntry({
                  tenantId,
                  payoutId: id,
                  amountUsd: amountCents / 100,
                  destination,
                  dryRun: true,
                  correlationId: input.correlationId,
                  creatorId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
            yield* audit
              .appendEntry(
                buildPayoutPaidEntry({
                  tenantId,
                  payoutId: id,
                  amountUsd: amountCents / 100,
                  destination,
                  correlationId: input.correlationId,
                  creatorId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
            return {
              id,
              status: "paid",
              amountCents,
              destination,
              connectAccountId,
              usdcWallet,
              dryRun: true,
            } satisfies PayoutResult;
          }

          if (destination === "usdc") {
            const usdcEnv = isPayoutsDryRun(env)
              ? ({ ...env, CLAWQL_PAYOUTS_USDC_DRY_RUN: "1" } as NodeJS.ProcessEnv)
              : env;
            let txHash = "";
            const sent = yield* sendUsdcPayoutEffect(
              {
                to: usdcWallet!,
                amountUsd: amountCents / 100,
                correlationId: input.correlationId,
                beforeSend: async (usdc) => {
                  txHash = usdc.txHash;
                  await input.beforeSend?.({
                    key: input.key,
                    destination: "usdc",
                    account: usdcWallet!,
                    amountCents,
                    sentAt: new Date().toISOString(),
                    usdc,
                  });
                },
              },
              usdcEnv
            ).pipe(
              Effect.catch((cause) =>
                failPayout(
                  { tenantId, correlationId: input.correlationId },
                  new PayoutError({
                    reason: cause.reason,
                    cause,
                    ...(cause.maybeSent ? { unconfirmed: `transaction ${txHash}` } : {}),
                  })
                )
              )
            );
            const id = sent.txHash;
            yield* audit
              .appendEntry(
                buildPayoutInitiatedEntry({
                  tenantId,
                  payoutId: id,
                  amountUsd: amountCents / 100,
                  destination: "usdc",
                  dryRun: sent.dryRun,
                  correlationId: input.correlationId,
                  creatorId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
            // PAYOUT_PAID only after receipt confirmation (or dry-run). Skip-receipt → submitted.
            if (sent.confirmed) {
              yield* audit
                .appendEntry(
                  buildPayoutPaidEntry({
                    tenantId,
                    payoutId: id,
                    amountUsd: amountCents / 100,
                    destination: "usdc",
                    correlationId: input.correlationId ?? id,
                    creatorId,
                  })
                )
                .pipe(Effect.catch(() => Effect.void));
            }
            return {
              id,
              status: sent.confirmed ? "paid" : "submitted",
              amountCents,
              destination: "usdc",
              usdcWallet,
              dryRun: sent.dryRun,
              txHash: sent.txHash,
            } satisfies PayoutResult;
          }

          const stripe = yield* stripeClient.getClient();
          if (input.beforeSend) {
            yield* Effect.tryPromise({
              try: () =>
                input.beforeSend!({
                  key: input.key,
                  destination: "bank",
                  account: connectAccountId!,
                  amountCents,
                  sentAt: new Date().toISOString(),
                  stripeKeyId: stripeKeyId(env),
                }),
              catch: (cause) =>
                new PayoutError({ reason: "The payout could not be recorded", cause }),
            });
          }
          const transfer = yield* Effect.tryPromise({
            try: () =>
              stripe.transfers.create(
                {
                  amount: amountCents,
                  currency: "usd",
                  destination: connectAccountId!,
                  description: input.description?.trim() || "Ontologiql creator payout",
                  // To find the transfer after Stripe has forgotten the idempotency key.
                  transfer_group: input.key,
                  metadata: {
                    clawql_tenant: tenantId,
                    clawql_payout: "1",
                    ...(creatorId ? { clawql_creator: creatorId } : {}),
                  },
                },
                { ...STRIPE_CALL, idempotencyKey: input.key }
              ),
            catch: (cause) =>
              new PayoutError({
                reason: cause instanceof Error ? cause.message : "payout failed",
                cause,
                ...(stripeRefused(cause)
                  ? {}
                  : { unconfirmed: `transfer group ${input.key} in Stripe` }),
              }),
          }).pipe(
            Effect.catch((error) =>
              failPayout({ tenantId, correlationId: input.correlationId }, error)
            )
          );
          // Live bank: INITIATED here; PAYOUT_PAID settles via Connect webhooks.
          yield* audit
            .appendEntry(
              buildPayoutInitiatedEntry({
                tenantId,
                payoutId: transfer.id,
                amountUsd: amountCents / 100,
                destination: "bank",
                dryRun: false,
                correlationId: input.correlationId ?? transfer.id,
                creatorId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return bankPayout(transfer);
        });

      const failPayout = (
        about: { tenantId: string; correlationId?: string },
        error: PayoutError
      ) =>
        audit
          .appendEntry(
            error.unconfirmed
              ? buildPayoutUnconfirmedEntry({
                  tenantId: about.tenantId,
                  reference: error.unconfirmed,
                  reason: error.reason,
                  correlationId: about.correlationId,
                })
              : buildPayoutFailedEntry({
                  tenantId: about.tenantId,
                  reason: error.reason,
                  correlationId: about.correlationId,
                })
          )
          .pipe(
            Effect.catch(() => Effect.void),
            Effect.andThen(Effect.fail(error))
          );

      const bankPayout = (transfer: Stripe.Transfer): PayoutResult => ({
        id: transfer.id,
        status: transfer.reversed ? "reversed" : "pending",
        amountCents: transfer.amount,
        destination: "bank",
        connectAccountId:
          typeof transfer.destination === "string"
            ? transfer.destination
            : transfer.destination?.id,
        dryRun: false,
        transferId: transfer.id,
      });

      const findBankPayout = (sent: SentPayout) =>
        Effect.gen(function* () {
          const stripe = yield* stripeClient.getClient();
          // A list, not Stripe's search: search can be minutes behind.
          const found = yield* stripeTryPromise("Stripe could not be asked", () =>
            stripe.transfers.list({ transfer_group: sent.key, limit: 1 }, STRIPE_CALL)
          );
          const transfer = found.data[0];
          if (transfer) return { status: "paid" as const, payout: bankPayout(transfer) };
          if (sent.stripeKeyId !== stripeKeyId(env)) {
            return {
              status: "unknown" as const,
              reason: "Stripe has no trace of it, but it was sent with another Stripe key",
            };
          }
          const age = Date.now() - Date.parse(sent.sentAt);
          return age < STRIPE_KEY_IS_SAFE_MS
            ? { status: "send_again" as const }
            : { status: "not_paid" as const };
        });

      const findUsdcPayout = (sent: SentPayout) =>
        Effect.gen(function* () {
          const usdc = sent.usdc!;
          const status = yield* findUsdcTransferEffect(usdc, env);
          if (status === "not_paid") return { status };
          if (status === "unknown") {
            return { status, reason: `transaction ${usdc.txHash} is not on the chain yet` };
          }
          return {
            status,
            payout: {
              id: usdc.txHash,
              status: "paid",
              amountCents: sent.amountCents,
              destination: "usdc" as const,
              usdcWallet: sent.account,
              dryRun: false,
              txHash: usdc.txHash,
            } satisfies PayoutResult,
          };
        });

      const findPayout = (sent: SentPayout): Effect.Effect<FoundPayout> =>
        Effect.suspend((): Effect.Effect<FoundPayout, { readonly reason?: string }> =>
          sent.destination === "bank" ? findBankPayout(sent) : findUsdcPayout(sent)
        ).pipe(
          Effect.catch((cause) =>
            Effect.succeed({ status: "unknown" as const, reason: cause.reason ?? "lookup failed" })
          )
        );

      const createPayout = (input: CreatePayoutInput & { idempotencyKey?: string }) =>
        Effect.gen(function* () {
          const repeatKey = input.idempotencyKey?.trim();
          const id = repeatKey || randomUUID();
          const key = `clawql-payout:${id}`;
          if (repeatKey && isPayoutsEnabled(env) && !isPayoutsDryRun(env)) {
            // There is no record of an earlier try here, so ask Stripe first.
            const found = yield* findPayout({
              key,
              destination: "bank",
              account: "",
              amountCents: 0,
              sentAt: new Date().toISOString(),
              stripeKeyId: stripeKeyId(env),
            });
            if (found.status === "unknown") {
              return yield* Effect.fail(
                new PayoutError({ reason: `Nothing was sent: ${found.reason}` })
              );
            }
            if (found.status === "paid") {
              if (found.payout.amountCents === Math.round(input.amountUsd * 100)) {
                return found.payout;
              }
              return yield* Effect.fail(
                new PayoutError({
                  reason: `Nothing was sent: this idempotency key already paid $${(found.payout.amountCents / 100).toFixed(2)}`,
                })
              );
            }
          }
          return yield* sendPayout({ ...input, key, bankOnly: Boolean(repeatKey) }).pipe(
            Effect.mapError((error) =>
              error instanceof PayoutError && error.unconfirmed
                ? new PayoutError({
                    ...error,
                    reason:
                      `${error.reason}. This payout may have gone through. Before you try again, look for ${error.unconfirmed}` +
                      (error.unconfirmed.startsWith("transfer group")
                        ? `, or repeat it with idempotency key ${id}, which cannot pay twice.`
                        : "."),
                  })
                : error
            )
          );
        });

      const setPreference = (input: {
        creatorId: string;
        method: PayoutMethod;
        connectAccountId?: string;
        usdcWallet?: string;
        email?: string;
      }) => prefs.set(input).pipe(Effect.mapError(toPayoutError));

      const getPreference = (creatorId: string) =>
        prefs.get(creatorId).pipe(Effect.mapError(toPayoutError));

      return PayoutService.of({
        createConnectAccount,
        createOnboardingLink,
        createPayout,
        sendRecordedPayout: sendPayout,
        findPayout,
        setPreference,
        getPreference,
      });
    })
  );
}
