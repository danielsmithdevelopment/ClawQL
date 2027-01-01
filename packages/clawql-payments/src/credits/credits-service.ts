import { Context, Effect, Layer } from "effect";
import { Data } from "effect";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import {
  buildCreditDebitedEntry,
  buildCreditTransferReceivedEntry,
  buildCreditTransferSentEntry,
  buildCreditTopupFailedEntry,
  buildCreditTopupSettledEntry,
} from "../audit/events.js";
import {
  PendingActionsService,
  type PendingActionRecord,
} from "../compensation/pending-actions.js";
import {
  assertCreditsP2pEnabled,
  isCreditsEnabled,
  isCreditsTransferDirectAllowed,
  isCreditsTransferTotpRequired,
} from "./config.js";
import {
  buildCreditsTransferApproveUrl,
  buildCreditsTransferCancelUrl,
  buildCreditsTransferConfirmUrl,
} from "./deeplinks.js";
import {
  CreditsLedgerService,
  type CreditAccount,
  type CreditLedgerEntry,
  type CreditTransferResult,
} from "./ledger.js";
import { CreditsStepUpService } from "./step-up.js";
import { CreditsRequestsService } from "./requests.js";

export const CREDITS_TRANSFER_STAGE_TOOL = "payments_credits_transfer_stage";
export const CREDITS_TRANSFER_CONFIRM_TOOL = "payments_credits_transfer_confirm";

export class CreditsError extends Data.TaggedError("CreditsError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export type StagedCreditTransfer = {
  actionId: string;
  confirmationCode: string;
  tool: string;
  kind: "credits_transfer";
  fromTenantId: string;
  toTenantId: string;
  amountUsd: number;
  approvalUrl: string;
  confirmUrl: string;
  cancelUrl: string;
  expiresAt: string;
  classification: "financial";
  totpRequired: boolean;
};

/** Prepaid USD credit balances for tenants (local ledger + WORM). */
export class CreditsService extends Context.Service<
  CreditsService,
  {
    readonly getBalance: (tenantId: string) => Effect.Effect<CreditAccount, CreditsError>;
    readonly debit: (input: {
      tenantId: string;
      amountCents: number;
      /** The same key again counts once. */
      idempotencyKey: string;
      resource?: string;
      correlationId?: string;
      note?: string;
    }) => Effect.Effect<CreditLedgerEntry, CreditsError>;
    readonly settleTopup: (input: {
      tenantId: string;
      paymentIntentId: string;
      amountCents: number;
      correlationId?: string;
    }) => Effect.Effect<{ entry: CreditLedgerEntry; alreadySettled: boolean }, CreditsError>;
    readonly markTopupFailed: (input: {
      tenantId: string;
      paymentIntentId: string;
      amountCents: number;
      reason: string;
      correlationId?: string;
    }) => Effect.Effect<CreditLedgerEntry, CreditsError>;
    /**
     * Execute P2P transfer immediately. Prefer stageTransfer + confirmTransfer
     * unless CLAWQL_CREDITS_TRANSFER_DIRECT=1.
     */
    readonly transfer: (input: {
      fromTenantId: string;
      toTenantId: string;
      amountCents: number;
      idempotencyKey?: string;
      correlationId?: string;
      note?: string;
    }) => Effect.Effect<CreditTransferResult, CreditsError>;
    /** Stage high-impact transfer (inert until confirm). */
    readonly stageTransfer: (input: {
      fromTenantId: string;
      toTenantId: string;
      amountCents: number;
      idempotencyKey?: string;
      correlationId?: string;
      note?: string;
      /** When set, confirm marks the money request paid. */
      requestId?: string;
    }) => Effect.Effect<StagedCreditTransfer, CreditsError>;
    /** Confirm staged transfer; optional TOTP when CLAWQL_CREDITS_TRANSFER_REQUIRE_TOTP=1. */
    readonly confirmTransfer: (input: {
      actionId: string;
      code: string;
      totp?: string;
    }) => Effect.Effect<CreditTransferResult, CreditsError>;
  }
>()("clawql/CreditsService") {}

export function creditsLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<
  CreditsService,
  never,
  | PaymentAuditService
  | CreditsLedgerService
  | CreditsStepUpService
  | PendingActionsService
  | CreditsRequestsService
> {
  return Layer.effect(
    CreditsService,
    Effect.gen(function* () {
      const audit = yield* PaymentAuditService;
      const ledger = yield* CreditsLedgerService;
      const stepUp = yield* CreditsStepUpService;
      const pendingActions = yield* PendingActionsService;
      const requestsSvc = yield* CreditsRequestsService;

      const toCreditsError = (error: { readonly reason: string; readonly cause?: unknown }) =>
        new CreditsError({ reason: error.reason, cause: error.cause });

      const getBalance = (tenantId: string) =>
        Effect.gen(function* () {
          if (!(yield* isCreditsEnabled(env))) {
            return yield* Effect.fail(
              new CreditsError({ reason: "Credits disabled — set CLAWQL_CREDITS_ENABLED=1" })
            );
          }
          return yield* ledger.getAccount(tenantId).pipe(Effect.mapError(toCreditsError));
        });

      const debit = (input: {
        tenantId: string;
        amountCents: number;
        idempotencyKey: string;
        resource?: string;
        correlationId?: string;
        note?: string;
      }) =>
        Effect.gen(function* () {
          if (!(yield* isCreditsEnabled(env))) {
            return yield* Effect.fail(
              new CreditsError({ reason: "Credits disabled — set CLAWQL_CREDITS_ENABLED=1" })
            );
          }
          if (!Number.isFinite(input.amountCents) || input.amountCents <= 0) {
            return yield* Effect.fail(new CreditsError({ reason: "amountCents must be > 0" }));
          }
          const amountCents = Math.round(input.amountCents);
          const { entry } = yield* ledger
            .hold({ ...input, amountCents })
            .pipe(Effect.mapError(toCreditsError));
          const captured = yield* ledger
            .capture({ tenantId: input.tenantId, idempotencyKey: input.idempotencyKey })
            .pipe(Effect.mapError(toCreditsError));
          if (captured.alreadyCaptured) return entry;
          yield* audit
            .appendEntry(
              buildCreditDebitedEntry({
                tenantId: input.tenantId,
                amountUsd: amountCents / 100,
                balanceUsd: entry.balanceAfterCents / 100,
                resource: input.resource,
                correlationId: input.correlationId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return entry;
        });

      const settleTopup = (input: {
        tenantId: string;
        paymentIntentId: string;
        amountCents: number;
        correlationId?: string;
      }) =>
        Effect.gen(function* () {
          if (!(yield* isCreditsEnabled(env))) {
            return yield* Effect.fail(
              new CreditsError({ reason: "Credits disabled — set CLAWQL_CREDITS_ENABLED=1" })
            );
          }
          const result = yield* ledger.settleTopup(input).pipe(Effect.mapError(toCreditsError));
          if (!result.alreadySettled) {
            yield* audit
              .appendEntry(
                buildCreditTopupSettledEntry({
                  tenantId: input.tenantId,
                  amountUsd: input.amountCents / 100,
                  balanceUsd: result.entry.balanceAfterCents / 100,
                  paymentIntentId: input.paymentIntentId,
                  correlationId: input.correlationId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
          }
          return result;
        });

      const markTopupFailed = (input: {
        tenantId: string;
        paymentIntentId: string;
        amountCents: number;
        reason: string;
        correlationId?: string;
      }) =>
        Effect.gen(function* () {
          const entry = yield* ledger
            .appendEntry({
              tenantId: input.tenantId,
              kind: "topup_failed",
              deltaCents: 0,
              paymentIntentId: input.paymentIntentId,
              correlationId: input.correlationId,
              note: input.reason,
              id: `fail_${input.paymentIntentId}`,
            })
            .pipe(Effect.mapError(toCreditsError));
          yield* audit
            .appendEntry(
              buildCreditTopupFailedEntry({
                tenantId: input.tenantId,
                amountUsd: input.amountCents / 100,
                paymentIntentId: input.paymentIntentId,
                reason: input.reason,
                correlationId: input.correlationId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return entry;
        });

      const transfer = (input: {
        fromTenantId: string;
        toTenantId: string;
        amountCents: number;
        idempotencyKey?: string;
        correlationId?: string;
        note?: string;
      }) =>
        Effect.gen(function* () {
          if (!(yield* isCreditsEnabled(env))) {
            return yield* Effect.fail(
              new CreditsError({ reason: "Credits disabled — set CLAWQL_CREDITS_ENABLED=1" })
            );
          }
          try {
            assertCreditsP2pEnabled(env);
          } catch (cause) {
            return yield* Effect.fail(
              new CreditsError({
                reason: cause instanceof Error ? cause.message : "P2P credits disabled",
                cause,
              })
            );
          }
          const result = yield* ledger.transfer(input).pipe(Effect.mapError(toCreditsError));
          if (!result.alreadyExisted) {
            const amountUsd = result.amountCents / 100;
            yield* audit
              .appendEntry(
                buildCreditTransferSentEntry({
                  tenantId: result.fromTenantId,
                  toTenantId: result.toTenantId,
                  amountUsd,
                  balanceUsd: result.fromEntry.balanceAfterCents / 100,
                  transferId: result.transferId,
                  correlationId: input.correlationId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
            yield* audit
              .appendEntry(
                buildCreditTransferReceivedEntry({
                  tenantId: result.toTenantId,
                  fromTenantId: result.fromTenantId,
                  amountUsd,
                  balanceUsd: result.toEntry.balanceAfterCents / 100,
                  transferId: result.transferId,
                  correlationId: input.correlationId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
          }
          return result;
        });

      const stageTransfer = (input: {
        fromTenantId: string;
        toTenantId: string;
        amountCents: number;
        idempotencyKey?: string;
        correlationId?: string;
        note?: string;
        requestId?: string;
      }) =>
        Effect.gen(function* () {
          if (!(yield* isCreditsEnabled(env))) {
            return yield* Effect.fail(
              new CreditsError({ reason: "Credits disabled — set CLAWQL_CREDITS_ENABLED=1" })
            );
          }
          try {
            assertCreditsP2pEnabled(env);
          } catch (cause) {
            return yield* Effect.fail(
              new CreditsError({
                reason: cause instanceof Error ? cause.message : "P2P credits disabled",
                cause,
              })
            );
          }
          const fromTenantId = input.fromTenantId.trim();
          const toTenantId = input.toTenantId.trim();
          if (!fromTenantId || !toTenantId) {
            return yield* Effect.fail(
              new CreditsError({ reason: "fromTenantId and toTenantId are required" })
            );
          }
          if (fromTenantId === toTenantId) {
            return yield* Effect.fail(
              new CreditsError({ reason: "Cannot transfer credits to the same tenant" })
            );
          }
          if (!Number.isFinite(input.amountCents) || input.amountCents <= 0) {
            return yield* Effect.fail(new CreditsError({ reason: "amountCents must be > 0" }));
          }
          const record = yield* pendingActions
            .stage({
              tool: CREDITS_TRANSFER_STAGE_TOOL,
              kind: "credits_transfer",
              classification: "financial",
              agentId: fromTenantId,
              tenantId: fromTenantId,
              correlationId: input.correlationId,
              args: {
                fromTenantId,
                toTenantId,
                amountCents: Math.round(input.amountCents),
                idempotencyKey: input.idempotencyKey,
                note: input.note,
                requestId: input.requestId?.trim() || undefined,
              },
            })
            .pipe(Effect.mapError(toCreditsError));
          const approvalUrl = yield* buildCreditsTransferApproveUrl(
            record.actionId,
            record.confirmationCode,
            env
          );
          const confirmUrl = yield* buildCreditsTransferConfirmUrl(
            record.actionId,
            record.confirmationCode,
            env
          );
          const cancelUrl = yield* buildCreditsTransferCancelUrl(
            record.actionId,
            record.confirmationCode,
            env
          );
          const totpRequired = yield* isCreditsTransferTotpRequired(env);
          return {
            actionId: record.actionId,
            confirmationCode: record.confirmationCode,
            tool: CREDITS_TRANSFER_STAGE_TOOL,
            kind: "credits_transfer" as const,
            fromTenantId,
            toTenantId,
            amountUsd: Math.round(input.amountCents) / 100,
            approvalUrl,
            confirmUrl,
            cancelUrl,
            expiresAt: record.expiresAt,
            classification: "financial" as const,
            totpRequired,
          } satisfies StagedCreditTransfer;
        });

      const confirmTransfer = (input: { actionId: string; code: string; totp?: string }) =>
        Effect.gen(function* () {
          if (!(yield* isCreditsEnabled(env))) {
            return yield* Effect.fail(
              new CreditsError({ reason: "Credits disabled — set CLAWQL_CREDITS_ENABLED=1" })
            );
          }
          try {
            assertCreditsP2pEnabled(env);
          } catch (cause) {
            return yield* Effect.fail(
              new CreditsError({
                reason: cause instanceof Error ? cause.message : "P2P credits disabled",
                cause,
              })
            );
          }
          const record = yield* pendingActions
            .assertCode(input.actionId, input.code)
            .pipe(Effect.mapError(toCreditsError));
          if (record.kind !== "credits_transfer") {
            return yield* Effect.fail(
              new CreditsError({
                reason: `action ${record.actionId} is kind=${record.kind}; expected credits_transfer`,
              })
            );
          }
          if (record.status === "executed") {
            const prior = record.result as CreditTransferResult | undefined;
            if (prior?.transferId) return prior;
            return yield* Effect.fail(
              new CreditsError({ reason: "Transfer already executed without stored result" })
            );
          }
          if (record.status !== "pending") {
            return yield* Effect.fail(
              new CreditsError({ reason: `Transfer action is ${record.status}` })
            );
          }

          const fromTenantId = String(record.args.fromTenantId ?? record.agentId);
          if (yield* isCreditsTransferTotpRequired(env)) {
            yield* stepUp
              .require(fromTenantId, input.totp)
              .pipe(
                Effect.mapError(
                  (error) => new CreditsError({ reason: error.reason, cause: error.cause })
                )
              );
          }

          const amountCents = Number(record.args.amountCents);
          const requestId =
            typeof record.args.requestId === "string" ? record.args.requestId.trim() : "";
          const callerKey =
            typeof record.args.idempotencyKey === "string" ? record.args.idempotencyKey.trim() : "";
          const result = yield* transfer({
            fromTenantId,
            toTenantId: String(record.args.toTenantId ?? ""),
            amountCents,
            // Two confirms at the same moment both see "pending". The ledger pays once per key.
            idempotencyKey:
              callerKey ||
              (requestId ? `credits-request:${requestId}` : `credits-action:${record.actionId}`),
            correlationId: record.correlationId,
            note: typeof record.args.note === "string" ? record.args.note : undefined,
          });

          const updated: PendingActionRecord = {
            ...record,
            status: "executed",
            executedAt: new Date().toISOString(),
            result: { ...result },
          };
          yield* pendingActions.save(updated).pipe(Effect.mapError(toCreditsError));

          if (requestId) {
            yield* requestsSvc
              .markPaid({ requestId, transferId: result.transferId })
              .pipe(Effect.catch(() => Effect.void));
          }

          return result;
        });

      return CreditsService.of({
        getBalance,
        debit,
        settleTopup,
        markTopupFailed,
        transfer,
        stageTransfer,
        confirmTransfer,
      });
    })
  );
}

/** @internal — used by CLI when deciding stage vs direct. */
export const creditsTransferShouldStage = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean> => Effect.map(isCreditsTransferDirectAllowed(env), (direct) => !direct);
