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
import { CASHOUT_GROUP, type SentPayout } from "../compensation/pending-actions.js";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import { TaxProfileError, TaxProfileService } from "../accounting/tax-profile.js";
import {
  buildConnectAccountCreatedEntry,
  buildPayoutFailedEntry,
  buildPayoutInitiatedEntry,
  buildPayoutPaidEntry,
  buildPayoutUnconfirmedEntry,
  type PaymentWormEntry,
} from "../audit/events.js";
import { StripeClientService, stripeTryPromise } from "../stripe/stripe-client-service.js";
import { StripeApiError, StripeNotConfigured } from "../stripe/stripe-errors.js";
import { STRIPE_IDEMPOTENCY_TTL_MS } from "../stripe/stripe-idempotency.js";
import {
  isPayoutsDryRun,
  isPayoutsEnabled,
  payoutsDefaultRefreshUrl,
  payoutsDefaultReturnUrl,
  toWholeCents,
} from "./config.js";
import {
  PayoutPreferencesService,
  type CreatorPayoutPreference,
  type PayoutMethod,
} from "./preferences.js";
import {
  findUsdcTransferEffect,
  sendUsdcPayoutEffect,
  usdcReceiptTimeoutMs,
  usdcTransactionSucceededEffect,
} from "./usdc-send.js";

export class PayoutError extends Data.TaggedError("PayoutError")<{
  readonly reason: string;
  readonly cause?: unknown;
  /** Set when the payout was sent and may have gone through: what to look up. */
  readonly unconfirmed?: string;
  /**
   * True when Stripe or the chain itself said no to this payout. After an earlier try with an
   * unknown outcome, only this proves that nothing was paid.
   */
  readonly refused?: boolean;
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
  /** There is no trace of it, and sending the same payout again cannot pay twice. */
  | { readonly status: "send_again" }
  | {
      readonly status: "unknown";
      readonly reason: string;
      /** Why nobody could look, when that is the reason. */
      readonly noAccess?: "lookup_failed" | "other_stripe_account";
      /** Of a transfer that was partly reversed: what the receiver still has. */
      readonly keptCents?: number;
    };

const STRIPE_CALL = { timeout: 20_000, maxNetworkRetries: 2 } as const;
const HOUR = 60 * 60_000;
/** One hour less than Stripe promises, because the clocks can differ. */
const STRIPE_KEY_IS_SAFE_MS = STRIPE_IDEMPOTENCY_TTL_MS - HOUR;

/**
 * Longest time that sending one payout can take. For Stripe: the account and the transfer, each
 * with three requests of 20 seconds, and two pauses of up to a minute that Stripe can ask for.
 */
export function payoutMaxDurationMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(6 * 60_000, usdcReceiptTimeoutMs(env) + 60_000);
}

/**
 * Stripe looked at the transfer and refused it. After every other error the transfer may exist.
 * That includes 401 and 403: the SDK sends a request again when the answer is lost, so they can
 * be the answer to a second request while the first one has paid.
 */
function stripeRefused(cause: unknown): boolean {
  return (
    (cause instanceof StripeSdk.errors.StripeInvalidRequestError && cause.statusCode === 400) ||
    (cause instanceof StripeSdk.errors.StripeCardError && cause.statusCode === 402)
  );
}

function stripeKeyId(env: NodeJS.ProcessEnv): string {
  return createHash("sha256")
    .update(env.STRIPE_SECRET_KEY?.trim() ?? "")
    .digest("hex")
    .slice(0, 12);
}

/**
 * The Stripe account of this key, with its mode, because test and live transfers are separate.
 * Undefined when the key is not allowed to read it.
 */
const stripeAccountOf = (stripe: Stripe, env: NodeJS.ProcessEnv) =>
  Effect.tryPromise({
    try: async () => {
      const mode = /_(test|live)_/.exec(env.STRIPE_SECRET_KEY ?? "")?.[1] ?? "";
      try {
        const account = await stripe.accounts.retrieveCurrent(undefined, STRIPE_CALL);
        return `${account.id}:${mode}`;
      } catch (cause) {
        const status = cause instanceof StripeSdk.errors.StripeError ? cause.statusCode : undefined;
        if (status === 403 || status === 404) return undefined;
        throw cause;
      }
    },
    catch: (cause) =>
      new PayoutError({
        reason: `Stripe did not say which account the key belongs to: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      }),
  });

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

/** The audit entries of a payout that was made. */
export function payoutAuditEntries(
  payout: PayoutResult,
  about: { tenantId?: string; correlationId?: string; creatorId?: string }
): PaymentWormEntry[] {
  const entry = {
    tenantId: about.tenantId?.trim() || "default",
    payoutId: payout.id,
    amountUsd: payout.amountCents / 100,
    destination: payout.destination,
    correlationId: about.correlationId ?? payout.id,
    creatorId: about.creatorId?.trim() || undefined,
  };
  const initiated = buildPayoutInitiatedEntry({ ...entry, dryRun: payout.dryRun });
  // A live bank payout is paid when the Connect webhook says so.
  return payout.status === "paid" ? [initiated, buildPayoutPaidEntry(entry)] : [initiated];
}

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
     * the money can move. An error without `unconfirmed` means that this call paid nothing.
     * The caller also writes the audit entries of a payout that was made.
     */
    readonly sendRecordedPayout: (
      input: CreatePayoutInput & {
        key: string;
        beforeSend: (sent: SentPayout) => Promise<void>;
        /** The same payout from an earlier try. Exactly that one is sent again. */
        again?: SentPayout;
      }
    ) => Effect.Effect<PayoutResult, PayoutError | StripeNotConfigured | StripeApiError>;
    /** Finds out what happened to a payout that was sent. Never sends anything. */
    readonly findPayout: (sent: SentPayout) => Effect.Effect<FoundPayout>;
    /** Whether this transfer or transaction paid this account. "unknown" when nobody can look. */
    readonly checkPayoutId: (input: {
      id: string;
      destination: PayoutMethod;
      account?: string;
      amountCents?: number;
      /** The cash-out that it should have paid. */
      actionId: string;
      /** Of a transaction that we signed ourselves, so its receiver and amount are known. */
      ownChainId?: number;
    }) => Effect.Effect<"paid" | "not_paid" | "unknown">;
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

      /** Who gets how much. The creator's preference fills in what the caller left out. */
      const resolveTarget = (input: CreatePayoutInput) =>
        Effect.gen(function* () {
          if (!isPayoutsEnabled(env)) {
            return yield* Effect.fail(
              new PayoutError({ reason: "Payouts disabled — set CLAWQL_PAYOUTS_ENABLED=1" })
            );
          }
          const amountCents = toWholeCents(input.amountUsd);
          if (!amountCents) {
            return yield* Effect.fail(
              new PayoutError({ reason: "amountUsd must be > 0, in whole cents" })
            );
          }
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

          const pref = creatorId
            ? yield* prefs.get(creatorId).pipe(Effect.mapError(toPayoutError))
            : undefined;
          const destination = input.destination ?? pref?.method ?? "bank";
          const connectAccountId = input.connectAccountId?.trim() || pref?.connectAccountId;
          const usdcWallet = input.usdcWallet?.trim() || pref?.usdcWallet;
          const account = destination === "bank" ? connectAccountId : usdcWallet;
          if (!account) {
            return yield* Effect.fail(
              new PayoutError({
                reason:
                  destination === "bank"
                    ? "connectAccountId required for bank payouts (or set creator preference)"
                    : "usdcWallet required for USDC payouts (or set creator preference)",
              })
            );
          }
          return { amountCents, destination, account, connectAccountId, usdcWallet };
        });

      const sendPayout = (
        input: CreatePayoutInput & {
          key: string;
          beforeSend?: (sent: SentPayout) => Promise<void>;
          again?: SentPayout;
        }
      ) =>
        Effect.gen(function* () {
          const { again } = input;
          const tenantId = input.tenantId?.trim() || "default";
          const creatorId = input.creatorId?.trim() || undefined;
          const { amountCents, destination, account, connectAccountId, usdcWallet } = again
            ? {
                ...again,
                connectAccountId: again.destination === "bank" ? again.account : undefined,
                usdcWallet: again.destination === "usdc" ? again.account : undefined,
              }
            : yield* resolveTarget(input);
          if (again && (!isPayoutsEnabled(env) || isPayoutsDryRun(env))) {
            return yield* Effect.fail(
              new PayoutError({ reason: "Payouts are off or in dry-run, so it was not sent again" })
            );
          }

          // Bank dry-run only — USDC has its own dry-run via CLAWQL_PAYOUTS_USDC_* / missing key.
          if (destination === "bank" && (isPayoutsDryRun(env) || account.startsWith("acct_dry_"))) {
            return {
              id: `po_dry_${Date.now().toString(36)}`,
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
            let txHash = again?.usdc?.txHash ?? "";
            const sent = yield* sendUsdcPayoutEffect(
              {
                to: account,
                amountUsd: amountCents / 100,
                correlationId: input.correlationId,
                again: again?.usdc,
                beforeSend: async (usdc) => {
                  txHash = usdc.txHash;
                  await input.beforeSend?.({
                    key: input.key,
                    destination: "usdc",
                    account,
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
                    ...(cause.maybeSent
                      ? { unconfirmed: `transaction ${txHash}` }
                      : { refused: cause.reverted }),
                  })
                )
              )
            );
            return {
              id: sent.txHash,
              // Skipping the receipt means that nobody knows yet.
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
            const stripeAccount = yield* stripeAccountOf(stripe, env);
            yield* Effect.tryPromise({
              try: () =>
                input.beforeSend!({
                  key: input.key,
                  destination: "bank",
                  account,
                  amountCents,
                  sentAt: new Date().toISOString(),
                  stripeKeyId: stripeKeyId(env),
                  stripeAccount,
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
                  destination: account,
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
                  ? { refused: true }
                  : { unconfirmed: `transfer group ${input.key} in Stripe` }),
              }),
          }).pipe(
            Effect.catch((error) =>
              failPayout({ tenantId, correlationId: input.correlationId }, error)
            )
          );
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
          const unknown = (reason: string) => ({ status: "unknown" as const, reason });
          const transfer = found.data[0];
          if (transfer?.reversed || transfer?.amount_reversed) {
            const keptCents = transfer.reversed ? 0 : transfer.amount - transfer.amount_reversed;
            const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
            return {
              ...unknown(
                keptCents === 0
                  ? `transfer ${transfer.id} was made and then reversed`
                  : `transfer ${transfer.id} of ${usd(transfer.amount)} was made, and ${usd(transfer.amount_reversed)} of it was reversed. ` +
                      `Settling it as not paid gives back the full amount, although the agent kept ${usd(keptCents)}`
              ),
              keptCents,
            };
          }
          if (transfer) return { status: "paid" as const, payout: bankPayout(transfer) };
          if (sent.stripeKeyId !== stripeKeyId(env)) {
            const account = sent.stripeAccount && (yield* stripeAccountOf(stripe, env));
            if (!account || account !== sent.stripeAccount) {
              return {
                ...unknown(
                  `Stripe has no trace of it, but it was sent with another Stripe key${
                    sent.stripeAccount ? ` (account ${sent.stripeAccount})` : ""
                  }`
                ),
                noAccess: "other_stripe_account" as const,
              };
            }
          }
          const age = Date.now() - Date.parse(sent.sentAt);
          if (age >= STRIPE_KEY_IS_SAFE_MS) return { status: "not_paid" as const };
          // So that the last request is over long before it counts as not paid.
          return age < STRIPE_KEY_IS_SAFE_MS - HOUR
            ? { status: "send_again" as const }
            : unknown("Stripe has no trace of it. Check once more in an hour");
        });

      const findUsdcPayout = (sent: SentPayout) =>
        Effect.gen(function* () {
          const usdc = sent.usdc!;
          const found = yield* findUsdcTransferEffect(usdc, env);
          if (found.status !== "paid") return found;
          return {
            status: found.status,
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
            Effect.succeed({
              status: "unknown" as const,
              reason: cause.reason ?? "lookup failed",
              noAccess: "lookup_failed" as const,
            })
          )
        );

      const checkPayoutId: PayoutService["Service"]["checkPayoutId"] = (input) =>
        Effect.gen(function* () {
          if (input.destination === "usdc") {
            const { account: to, amountCents, ownChainId } = input;
            const succeeded = yield* usdcTransactionSucceededEffect(
              {
                txHash: input.id,
                chainId: ownChainId,
                expected:
                  !ownChainId && to && amountCents !== undefined ? { to, amountCents } : undefined,
              },
              env
            );
            // Without a wallet nobody can tell who got it.
            return succeeded && !ownChainId && !to
              ? yield* Effect.fail(new PayoutError({ reason: "The wallet is not known" }))
              : succeeded;
          }
          const stripe = yield* stripeClient.getClient();
          const transfer = yield* stripeTryPromise("Stripe could not be asked", () =>
            stripe.transfers.retrieve(input.id, undefined, STRIPE_CALL).catch((cause: unknown) => {
              if (cause instanceof StripeSdk.errors.StripeError && cause.statusCode === 404) {
                return null;
              }
              throw cause;
            })
          );
          if (!transfer || transfer.reversed) return false;
          const group = transfer.transfer_group ?? "";
          if (
            group.startsWith(CASHOUT_GROUP) &&
            !group.startsWith(`${CASHOUT_GROUP}${input.actionId}:`)
          ) {
            return false;
          }
          return (
            (input.account ?? bankPayout(transfer).connectAccountId) ===
              bankPayout(transfer).connectAccountId &&
            (input.amountCents ?? transfer.amount) === transfer.amount
          );
        }).pipe(
          Effect.map((isPaid) => (isPaid ? ("paid" as const) : ("not_paid" as const))),
          Effect.orElseSucceed(() => "unknown" as const)
        );

      const createPayout = (input: CreatePayoutInput & { idempotencyKey?: string }) =>
        Effect.gen(function* () {
          const repeatKey = input.idempotencyKey?.trim();
          const id = repeatKey || randomUUID();
          const key = `clawql-payout:${id}`;
          const refuse = (reason: string) => Effect.fail(new PayoutError({ reason }));
          if (repeatKey) {
            const target = yield* resolveTarget(input);
            if (target.destination === "usdc") {
              return yield* refuse("An idempotency key only works for bank payouts");
            }
            if (!isPayoutsDryRun(env)) {
              // There is no record of an earlier try here, so ask Stripe first.
              const found = yield* findPayout({
                key,
                destination: "bank",
                account: target.account,
                amountCents: target.amountCents,
                sentAt: new Date().toISOString(),
                stripeKeyId: stripeKeyId(env),
              });
              if (found.status === "unknown") {
                return yield* refuse(`Nothing was sent: ${found.reason}`);
              }
              if (found.status === "paid") {
                const { payout } = found;
                return payout.amountCents === target.amountCents &&
                  payout.connectAccountId === target.account
                  ? payout
                  : yield* refuse(
                      `Nothing was sent: this idempotency key already paid $${(payout.amountCents / 100).toFixed(2)} to ${payout.connectAccountId}`
                    );
              }
            }
          }
          const payout = yield* sendPayout({ ...input, key }).pipe(
            Effect.mapError((error) =>
              error instanceof PayoutError && error.unconfirmed
                ? new PayoutError({
                    ...error,
                    reason:
                      `${error.reason}. This payout may have gone through. Before you try again, look for ${error.unconfirmed}` +
                      (error.unconfirmed.startsWith("transfer group")
                        ? `, or repeat it with idempotency key ${id}, which cannot pay twice in the same Stripe account.`
                        : "."),
                  })
                : error
            )
          );
          for (const entry of payoutAuditEntries(payout, input)) {
            yield* audit.appendEntry(entry).pipe(Effect.catch(() => Effect.void));
          }
          return payout;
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
        checkPayoutId,
        setPreference,
        getPreference,
      });
    })
  );
}
