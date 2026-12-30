/**
 * Agent compensation: credits/funds ledger + DAOS-aligned two-phase commit + cash-out.
 *
 * Designed for future SGDOP recruitment: Coordinator stages a deposit when a
 * diverse agent is recruited to cover a blind spot; agent/operator confirms;
 * agent later cash-outs via PayoutService (bank / USDC).
 */

import { randomUUID } from "node:crypto";
import { Context, Effect, Layer, Result } from "effect";
import { Data } from "effect";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import { toWholeCents } from "../payouts/config.js";
import {
  payoutAuditEntries,
  PayoutError,
  payoutMaxDurationMs,
  PayoutService,
  type PayoutResult,
} from "../payouts/payout-service.js";
import type { PayoutMethod } from "../payouts/preferences.js";
import {
  buildCompensationCancelledEntry,
  buildCompensationCashoutCompletedEntry,
  buildCompensationCashoutFailedEntry,
  buildCompensationCashoutSettledEntry,
  buildCompensationCashoutStagedEntry,
  buildCompensationDepositConfirmedEntry,
  buildCompensationDepositFailedEntry,
  buildCompensationDepositStagedEntry,
  type PaymentWormEntry,
} from "../audit/events.js";
import {
  compensationCreditUsdRate,
  isCompensationDirectAllowed,
  isCompensationEnabled,
} from "./config.js";
import {
  AgentAccountRefusal,
  CompensationAccountsService,
  type AgentAccount,
  type AppliedChange,
} from "./accounts.js";
import { COMPENSATION_CASHOUT_STAGE_TOOL, COMPENSATION_DEPOSIT_STAGE_TOOL } from "./high-impact.js";
import {
  PendingActionsService,
  buildApprovalUrl,
  buildCancelUrl,
  buildConfirmUrl,
  CASHOUT_GROUP,
  type CashoutSettlement,
  type PendingActionExecution,
  type PendingActionRecord,
  type SentPayout,
} from "./pending-actions.js";
import {
  transitionPendingAction,
  transitionPendingActionSync,
} from "./pending-action-transition.js";
import type { StageRecruitCompensationMeta } from "./staging-types.js";

export class CompensationError extends Data.TaggedError("CompensationError")<{
  readonly reason: string;
  readonly cause?: unknown;
  /** The payout may have been made. Nothing was given back and nothing was sent again. */
  readonly outcomeUnknown?: boolean;
  /** Certain: nothing was paid, and the agent has the money. */
  readonly notPaid?: boolean;
}> {}

class LeaseLost extends Error {
  override readonly message = "Another process has taken over this action. Confirm it again";
}

const NOT_CHECKED = "could not be checked";

/** The action id of a deposit without a staged action starts with this. */
const DIRECT = "direct_";

/** A second confirm waits this long for the first one, so that both get the same answer. */
const WAIT_FOR_OTHER_CONFIRM_MS = 30_000;

export type CompensationReason = "sgdop_recruit" | "diversity_dividend" | "task_bounty" | "manual";

export type StagedCompensation = {
  actionId: string;
  confirmationCode: string;
  tool: string;
  kind: PendingActionRecord["kind"];
  agentId: string;
  amountUsd: number;
  approvalUrl: string;
  cancelUrl: string;
  expiresAt: string;
  classification: "financial";
  /** True when returned from an existing pending row for the same recruit key. */
  idempotentReplay?: boolean;
};

export type ApproveView = {
  actionId: string;
  status: PendingActionRecord["status"];
  tool: string;
  kind: PendingActionRecord["kind"];
  agentId: string;
  args: Record<string, unknown>;
  /** Next HATEOAS step — null when already terminal. */
  approvalUrl: string | null;
  confirmUrl: string | null;
  cancelUrl: string | null;
  expiresAt: string;
};

export type DepositResult = {
  agentId: string;
  kind: "deposit_credits" | "deposit_funds";
  amountUsd: number;
  balance: AgentAccount;
  actionId?: string;
  dryRun?: boolean;
};

export type CashoutResult = {
  agentId: string;
  amountUsd: number;
  source: "credits" | "funds";
  payout: PayoutResult;
  balance: AgentAccount;
  actionId?: string;
};

export type SettleCashoutInput = {
  actionId: string;
  outcome: CashoutSettlement["outcome"];
  reason: string;
  operator: string;
  /** Needed for "paid": the Stripe transfer or the transaction. */
  payoutId?: string;
  /** Needed for a cash-out of an earlier version: is the amount already gone from the balance? */
  balanceTaken?: boolean;
};

/**
 * An earlier version staged this cash-out. It could try one and leave it as it was, so nobody can
 * tell whether it was paid.
 */
function mayHaveBeenTried(record: PendingActionRecord): boolean {
  return record.kind === "cashout" && !record.stepsAreSaved && record.status !== "executed";
}

/** Effect service for agent credits, staged deposits, and cash-out. */
export class AgentCompensationService extends Context.Service<
  AgentCompensationService,
  {
    readonly getAccount: (agentId: string) => Effect.Effect<AgentAccount, CompensationError>;
    readonly setPreference: (input: {
      agentId: string;
      cashoutMethod?: PayoutMethod;
      connectAccountId?: string;
      usdcWallet?: string;
      email?: string;
      tenantId?: string;
    }) => Effect.Effect<AgentAccount, CompensationError>;
    /** Stage a high-impact deposit (inert until confirm). Idempotent on recruitmentId+agentId+reason. */
    readonly stageDeposit: (input: {
      agentId: string;
      amountUsd: number;
      asset: "credits" | "funds";
      reason?: CompensationReason;
      tenantId?: string;
      correlationId?: string;
      /** SGDOP blind-spot / recruitment id for traceability + idempotency. */
      recruitmentId?: string;
      /** Optional Command Deck / escalation metadata (not secrets). */
      meta?: StageRecruitCompensationMeta;
    }) => Effect.Effect<StagedCompensation, CompensationError>;
    /** Stage cash-out (debits + PayoutService only on confirm). */
    readonly stageCashout: (input: {
      agentId: string;
      amountUsd: number;
      source?: "credits" | "funds";
      destination?: PayoutMethod;
      connectAccountId?: string;
      usdcWallet?: string;
      tenantId?: string;
      correlationId?: string;
    }) => Effect.Effect<StagedCompensation, CompensationError>;
    /** GET-safe approve view — never executes. */
    readonly approve: (input: {
      actionId: string;
      code: string;
    }) => Effect.Effect<ApproveView, CompensationError>;
    /** Sole irreversible execute step (POST confirm). */
    readonly confirm: (input: {
      actionId: string;
      code: string;
    }) => Effect.Effect<DepositResult | CashoutResult, CompensationError>;
    readonly cancel: (input: {
      actionId: string;
      code: string;
    }) => Effect.Effect<{ actionId: string; status: "cancelled" }, CompensationError>;
    /**
     * What still needs attention: cash-outs with an unknown outcome, and executed actions with
     * audit entries that could not be written.
     */
    readonly listUnsettled: () => Effect.Effect<PendingActionRecord[], CompensationError>;
    /** For operators: says what happened to a cash-out with an unknown outcome. Never pays. */
    readonly settle: (
      input: SettleCashoutInput
    ) => Effect.Effect<PendingActionRecord, CompensationError>;
    readonly listPending: (input?: {
      agentId?: string;
      recruitmentId?: string;
    }) => Effect.Effect<PendingActionRecord[], CompensationError>;
    /**
     * Trusted direct deposit (no 2PC). Requires CLAWQL_COMPENSATION_DIRECT=1.
     */
    readonly depositDirect: (input: {
      agentId: string;
      amountUsd: number;
      asset: "credits" | "funds";
      reason?: CompensationReason;
      tenantId?: string;
      correlationId?: string;
      recruitmentId?: string;
    }) => Effect.Effect<DepositResult, CompensationError>;
  }
>()("clawql/AgentCompensationService") {}

export function agentCompensationLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<
  AgentCompensationService,
  never,
  PaymentAuditService | PayoutService | CompensationAccountsService | PendingActionsService
> {
  return Layer.effect(
    AgentCompensationService,
    Effect.gen(function* () {
      const audit = yield* PaymentAuditService;
      const payouts = yield* PayoutService;
      const accounts = yield* CompensationAccountsService;
      const pending = yield* PendingActionsService;

      const toCompensationError = (error: { readonly reason: string; readonly cause?: unknown }) =>
        new CompensationError({ reason: error.reason, cause: error.cause });

      const ensureEnabled = () => {
        if (!isCompensationEnabled(env)) {
          throw new CompensationError({
            reason: "Compensation disabled — set CLAWQL_COMPENSATION_ENABLED=1",
          });
        }
      };

      const ensureEnabledEff = Effect.suspend(() =>
        isCompensationEnabled(env)
          ? Effect.void
          : Effect.fail(
              new CompensationError({
                reason: "Compensation disabled — set CLAWQL_COMPENSATION_ENABLED=1",
              })
            )
      );

      const wholeCents = (amountUsd: number) => {
        const cents = toWholeCents(amountUsd);
        return cents
          ? Effect.succeed(cents / 100)
          : Effect.fail(new CompensationError({ reason: "amountUsd must be > 0, in whole cents" }));
      };

      const getAccount = (agentId: string) =>
        Effect.gen(function* () {
          yield* ensureEnabledEff;
          return yield* accounts.ensure(agentId).pipe(Effect.mapError(toCompensationError));
        });

      const setPreference = (input: {
        agentId: string;
        cashoutMethod?: PayoutMethod;
        connectAccountId?: string;
        usdcWallet?: string;
        email?: string;
        tenantId?: string;
      }) =>
        Effect.gen(function* () {
          yield* ensureEnabledEff;
          return yield* accounts.setPreference(input).pipe(Effect.mapError(toCompensationError));
        });

      const toStaged = (
        record: PendingActionRecord,
        amountUsd: number,
        opts?: { idempotentReplay?: boolean }
      ): StagedCompensation => ({
        actionId: record.actionId,
        confirmationCode: record.confirmationCode,
        tool: record.tool,
        kind: record.kind,
        agentId: record.agentId,
        amountUsd,
        approvalUrl: buildApprovalUrl(record.tool, record.actionId, record.confirmationCode, env),
        cancelUrl: buildCancelUrl(record.tool, record.actionId, record.confirmationCode, env),
        expiresAt: record.expiresAt,
        classification: "financial" as const,
        idempotentReplay: opts?.idempotentReplay,
      });

      const stageDeposit = (input: {
        agentId: string;
        amountUsd: number;
        asset: "credits" | "funds";
        reason?: CompensationReason;
        tenantId?: string;
        correlationId?: string;
        recruitmentId?: string;
        meta?: StageRecruitCompensationMeta;
      }) =>
        Effect.gen(function* () {
          ensureEnabled();
          const amountUsd = yield* wholeCents(input.amountUsd);
          if (!input.agentId.trim()) {
            return yield* Effect.fail(new CompensationError({ reason: "agentId required" }));
          }
          const reason = input.reason ?? "manual";
          const recruitmentId = input.recruitmentId?.trim() || undefined;

          // Idempotency: (recruitmentId, agentId, reason) → return existing pending or block double-pay.
          if (recruitmentId) {
            const existing = yield* pending
              .findRecruitDeposit({
                recruitmentId,
                agentId: input.agentId,
                reason,
              })
              .pipe(Effect.mapError(toCompensationError));
            if (existing?.status === "pending" || existing?.status === "executing") {
              const prevAmount = Number(existing.args.amountUsd);
              const prevAsset = String(existing.args.asset ?? "credits");
              if (Math.abs(prevAmount - amountUsd) > 1e-9 || prevAsset !== input.asset) {
                return yield* Effect.fail(
                  new CompensationError({
                    reason: `Idempotent conflict for recruitment ${recruitmentId} / ${input.agentId}: existing pending amount=${prevAmount} asset=${prevAsset}`,
                  })
                );
              }
              return toStaged(existing, amountUsd, { idempotentReplay: true });
            }
            if (existing?.status === "executed") {
              return yield* Effect.fail(
                new CompensationError({
                  reason: `Deposit already executed for recruitment ${recruitmentId} / agent ${input.agentId} (${reason})`,
                })
              );
            }
          }

          yield* accounts
            .ensure(input.agentId, input.tenantId)
            .pipe(Effect.mapError(toCompensationError));
          const kind = input.asset === "funds" ? "deposit_funds" : "deposit_credits";
          const tool = COMPENSATION_DEPOSIT_STAGE_TOOL;
          const record = yield* pending
            .stage({
              tool,
              kind,
              classification: "financial",
              agentId: input.agentId,
              tenantId: input.tenantId,
              correlationId: input.correlationId ?? recruitmentId,
              args: {
                amountUsd,
                asset: input.asset,
                reason,
                recruitmentId,
                ...(input.meta ? { meta: input.meta } : {}),
              },
            })
            .pipe(Effect.mapError(toCompensationError));
          yield* audit
            .appendEntry(
              buildCompensationDepositStagedEntry({
                tenantId: record.tenantId,
                actionId: record.actionId,
                agentId: record.agentId,
                amountUsd,
                asset: input.asset,
                reason,
                recruitmentId,
                correlationId: record.correlationId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return toStaged(record, amountUsd);
        });

      const stageCashout = (input: {
        agentId: string;
        amountUsd: number;
        source?: "credits" | "funds";
        destination?: PayoutMethod;
        connectAccountId?: string;
        usdcWallet?: string;
        tenantId?: string;
        correlationId?: string;
      }) =>
        Effect.gen(function* () {
          ensureEnabled();
          const amountUsd = yield* wholeCents(input.amountUsd);
          const account = yield* accounts
            .ensure(input.agentId, input.tenantId)
            .pipe(Effect.mapError(toCompensationError));
          const source =
            input.source ??
            (account.fundsUsd >= amountUsd
              ? "funds"
              : account.creditsUsd >= amountUsd
                ? "credits"
                : "credits");
          const available = source === "funds" ? account.fundsUsd : account.creditsUsd;
          if (available + 1e-9 < amountUsd) {
            return yield* Effect.fail(
              new CompensationError({
                reason: `Insufficient ${source}: have ${available}, need ${amountUsd}`,
              })
            );
          }
          const destination = input.destination ?? account.cashoutMethod ?? "bank";
          const tool = COMPENSATION_CASHOUT_STAGE_TOOL;
          const record = yield* pending
            .stage({
              tool,
              kind: "cashout",
              classification: "financial",
              agentId: input.agentId,
              tenantId: input.tenantId,
              correlationId: input.correlationId,
              args: {
                amountUsd,
                source,
                destination,
                connectAccountId: input.connectAccountId ?? account.connectAccountId,
                usdcWallet: input.usdcWallet ?? account.usdcWallet,
              },
            })
            .pipe(Effect.mapError(toCompensationError));
          yield* audit
            .appendEntry(
              buildCompensationCashoutStagedEntry({
                tenantId: record.tenantId,
                actionId: record.actionId,
                agentId: record.agentId,
                amountUsd,
                destination,
                source,
                correlationId: record.correlationId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return {
            actionId: record.actionId,
            confirmationCode: record.confirmationCode,
            tool,
            kind: "cashout" as const,
            agentId: record.agentId,
            amountUsd,
            approvalUrl: buildApprovalUrl(tool, record.actionId, record.confirmationCode, env),
            cancelUrl: buildCancelUrl(tool, record.actionId, record.confirmationCode, env),
            expiresAt: record.expiresAt,
            classification: "financial" as const,
          } satisfies StagedCompensation;
        });

      const approve = (input: { actionId: string; code: string }) =>
        Effect.gen(function* () {
          yield* ensureEnabledEff;
          const record = yield* pending
            .assertCode(input.actionId, input.code)
            .pipe(Effect.mapError(toCompensationError));
          if (record.status === "expired") {
            return yield* Effect.fail(new CompensationError({ reason: "Action expired" }));
          }
          if (record.status === "pending" || record.status === "executing") {
            return {
              actionId: record.actionId,
              status: record.status,
              tool: record.tool,
              kind: record.kind,
              agentId: record.agentId,
              args: record.args,
              approvalUrl: buildApprovalUrl(
                record.tool,
                record.actionId,
                record.confirmationCode,
                env
              ),
              confirmUrl: buildConfirmUrl(
                record.tool,
                record.actionId,
                record.confirmationCode,
                env
              ),
              cancelUrl: buildCancelUrl(record.tool, record.actionId, record.confirmationCode, env),
              expiresAt: record.expiresAt,
            } satisfies ApproveView;
          }
          return {
            actionId: record.actionId,
            status: record.status,
            tool: record.tool,
            kind: record.kind,
            agentId: record.agentId,
            args: record.args,
            approvalUrl: null,
            confirmUrl: null,
            cancelUrl: null,
            expiresAt: record.expiresAt,
          } satisfies ApproveView;
        });

      /** One bounty per recruitment, whichever action or direct deposit pays it. */
      const depositKey = (actionId: string, args: Record<string, unknown>, agentId: string) =>
        typeof args.recruitmentId === "string" && args.recruitmentId
          ? `recruit:${JSON.stringify([args.recruitmentId, agentId.trim(), String(args.reason ?? "manual")])}`
          : `deposit:${actionId}`;

      const update = (
        actionId: string,
        change: (record: PendingActionRecord) => PendingActionRecord
      ) => pending.update(actionId, change).pipe(Effect.mapError(toCompensationError));

      /**
       * Writes audit entries. With `check`, only those that are not there yet: an earlier process
       * can have stopped between writing one and saving that. Returns whether all of them are there.
       */
      const writeEntries = (entries: readonly PaymentWormEntry[], check: boolean) =>
        Effect.gen(function* () {
          const written = check ? yield* audit.list(Number.MAX_SAFE_INTEGER) : [];
          let allWritten = true;
          for (const entry of entries) {
            const isWritten = written.some(
              (one) =>
                one.action === entry.action && one.payload.resource === entry.payload.resource
            );
            if (isWritten) continue;
            // One that fails must not keep the others out.
            yield* audit.appendEntry(entry).pipe(
              Effect.catch(() =>
                Effect.sync(() => {
                  allWritten = false;
                })
              )
            );
          }
          return allWritten;
        }).pipe(Effect.orElseSucceed(() => false));

      type DepositAbout = {
        readonly tenantId: string;
        readonly agentId: string;
        readonly reason: string;
        readonly recruitmentId?: string;
        readonly correlationId?: string;
      };
      const depositEntry = (applied: AppliedChange, about: DepositAbout): PaymentWormEntry => ({
        ...buildCompensationDepositConfirmedEntry({
          ...about,
          actionId: applied.actionId,
          amountUsd: applied.creditsUsd || applied.fundsUsd,
          asset: applied.fundsUsd ? "funds" : "credits",
        }),
        ts: applied.at,
      });

      /** A direct deposit has no saved action, so whoever tries it again writes its entry. */
      const finishDirectDeposit = (error: CompensationError, about: DepositAbout) => {
        const earlier =
          error.cause instanceof AgentAccountRefusal ? error.cause.earlier : undefined;
        return earlier?.actionId.startsWith(DIRECT)
          ? Effect.asVoid(writeEntries([depositEntry(earlier, about)], true))
          : Effect.void;
      };

      type Executed = {
        readonly result: DepositResult | CashoutResult;
        readonly entries: readonly PaymentWormEntry[];
      };

      const executeDeposit = (record: PendingActionRecord, owner: string) =>
        Effect.gen(function* () {
          const amountUsd = Number(record.args.amountUsd);
          const asset = record.args.asset === "funds" ? "funds" : "credits";
          const about = {
            tenantId: record.tenantId,
            agentId: record.agentId,
            reason: String(record.args.reason ?? "manual"),
            recruitmentId:
              typeof record.args.recruitmentId === "string" ? record.args.recruitmentId : undefined,
            correlationId: record.correlationId,
          };
          const { account: balance, applied } = yield* accounts
            .changeOnce({
              agentId: record.agentId,
              creditsUsd: asset === "credits" ? amountUsd : 0,
              fundsUsd: asset === "funds" ? amountUsd : 0,
              tenantId: record.tenantId,
              key: depositKey(record.actionId, record.args, record.agentId),
              actionId: record.actionId,
            })
            .pipe(
              Effect.mapError(toCompensationError),
              Effect.tapError((error) => giveBackIfRefused(record.actionId, owner, error)),
              Effect.tapError((error) => finishDirectDeposit(error, about))
            );
          return {
            result: {
              agentId: record.agentId,
              kind: asset === "funds" ? ("deposit_funds" as const) : ("deposit_credits" as const),
              amountUsd,
              balance,
              actionId: record.actionId,
            },
            entries: [depositEntry(applied, about)],
          } satisfies Executed;
        });

      /** For changes by a process that can have been too slow: only while the lease is its own. */
      const updateOwn = (
        actionId: string,
        owner: string,
        change: (record: PendingActionRecord) => PendingActionRecord
      ) =>
        update(actionId, (latest) => {
          if (latest.execution?.lease?.owner !== owner) throw new LeaseLost();
          return change(latest);
        }).pipe(
          Effect.mapError((error) =>
            error.cause instanceof LeaseLost
              ? new CompensationError({ ...error, outcomeUnknown: true })
              : error
          )
        );

      const giveBack = (record: PendingActionRecord): PendingActionRecord => ({
        ...record,
        // An operator can settle a cash-out that was cancelled before.
        status: record.cancelledAt
          ? "cancelled"
          : transitionPendingActionSync(record.status, { _tag: "GiveBack" }).status,
        execution: { attempt: record.execution?.attempt ?? 1 },
        lastSettlement: record.execution?.settled ?? record.lastSettlement,
        // From here on it is certain where the money is.
        stepsAreSaved: true,
      });

      /** After any other error the balance may have changed. The key makes a second try safe. */
      const giveBackIfRefused = (actionId: string, owner: string, error: CompensationError) =>
        error.cause instanceof AgentAccountRefusal
          ? updateOwn(actionId, owner, giveBack).pipe(Effect.catch(() => Effect.void))
          : Effect.void;

      const payoutAmountOf = ({ args, execution }: PendingActionRecord): number => {
        // The rate can have changed since it was sent. The amount of one payout must not.
        if (execution?.sent) return execution.sent.amountCents / 100;
        const amountUsd = Number(args.amountUsd);
        return args.source === "funds"
          ? amountUsd
          : Math.round(amountUsd * compensationCreditUsdRate(env) * 100) / 100;
      };

      /**
       * Pays one cash-out. The caller holds the lease, so no other process does this now.
       * Every step is saved before the next one, so it can stop anywhere and go on later.
       */
      const executeCashout = (record: PendingActionRecord, owner: string) =>
        Effect.gen(function* () {
          const actionId = record.actionId;
          const execution = record.execution!;
          const { settled } = execution;
          const amountUsd = Number(record.args.amountUsd);
          const source = record.args.source === "funds" ? "funds" : "credits";
          const destination = (
            record.args.destination === "usdc" ? "usdc" : "bank"
          ) as PayoutMethod;
          const payoutAmount = payoutAmountOf(record);
          const key = `${CASHOUT_GROUP}${actionId}:${execution.attempt}`;
          const change = (step: "take" | "return") =>
            accounts
              .changeOnce({
                agentId: record.agentId,
                [source === "credits" ? "creditsUsd" : "fundsUsd"]:
                  step === "take" ? -amountUsd : amountUsd,
                tenantId: record.tenantId,
                key: `${key}:${step}`,
                actionId,
              })
              .pipe(Effect.mapError(toCompensationError));
          const save = (next: Partial<PendingActionExecution>) =>
            updateOwn(actionId, owner, (latest) => ({
              ...latest,
              execution: { ...latest.execution!, ...next },
            }));
          /** Only after it is certain that nothing was paid. */
          const returnMoney = (reason: string) =>
            Effect.gen(function* () {
              yield* save({ givingBack: true });
              if (settled?.balanceTaken !== false) yield* change("return");
              yield* updateOwn(actionId, owner, giveBack);
              return yield* Effect.fail(new CompensationError({ reason, notPaid: true }));
            });
          const stop = (reason: string, sent: SentPayout) =>
            Effect.fail(
              new CompensationError({
                reason:
                  `The outcome of this cash-out is unknown: ${reason}. ` +
                  `Confirm it again later to check, or look for ${
                    sent.usdc
                      ? `transaction ${sent.usdc.txHash}`
                      : `transfer group ${sent.key} in Stripe`
                  }. An operator can then settle it: payments compensation settle --action-id ${actionId}`,
                outcomeUnknown: true,
              })
            );

          if (settled?.outcome === "not_paid") {
            return yield* returnMoney("An operator found out that this cash-out was not paid");
          }
          if (execution.givingBack) return yield* returnMoney("The payout was refused");

          let payout: PayoutResult | undefined;
          if (settled) {
            // Not given back when that fails, because the payout was made.
            if (settled.balanceTaken !== true) {
              yield* change("take").pipe(
                Effect.mapError(
                  (error) =>
                    new CompensationError({
                      ...error,
                      reason: `This cash-out counts as paid, but its amount could not be taken from the balance: ${error.reason}. Correct the balance and settle it again`,
                    })
                )
              );
            }
            payout = {
              id: settled.payoutId!,
              status: "paid",
              amountCents: Math.round(payoutAmount * 100),
              destination: execution.sent?.destination ?? destination,
              dryRun: false,
            };
          } else if (execution.sent) {
            const found = yield* payouts.findPayout(execution.sent);
            if (found.status === "unknown") return yield* stop(found.reason, execution.sent);
            if (found.status === "not_paid") {
              return yield* returnMoney(
                "This cash-out was never paid. The money is back in the agent's account"
              );
            }
            if (found.status === "paid") payout = found.payout;
          }
          if (!payout) {
            const again = execution.sent;
            let sent = again;
            yield* change("take").pipe(
              Effect.tapError((error) => giveBackIfRefused(actionId, owner, error))
            );
            payout = yield* payouts
              .sendRecordedPayout({
                amountUsd: payoutAmount,
                destination,
                connectAccountId:
                  typeof record.args.connectAccountId === "string"
                    ? record.args.connectAccountId
                    : undefined,
                usdcWallet:
                  typeof record.args.usdcWallet === "string" ? record.args.usdcWallet : undefined,
                creatorId: record.agentId,
                tenantId: record.tenantId,
                description: `Ontologiql agent compensation cash-out (${source})`,
                correlationId: record.correlationId ?? actionId,
                key,
                again,
                beforeSend: async (next) => {
                  // Keep the first time: Stripe counts its key from then.
                  sent = { ...next, sentAt: again?.sentAt ?? next.sentAt };
                  await Effect.runPromise(save({ sent }));
                },
              })
              .pipe(
                Effect.catch((cause) => {
                  const reason = cause.reason ?? "payout failed";
                  const { unconfirmed, refused } =
                    cause instanceof PayoutError
                      ? cause
                      : { unconfirmed: undefined, refused: undefined };
                  // An earlier try can still have paid, whatever stopped this one.
                  return sent && (unconfirmed || (again && !refused))
                    ? stop(reason, sent)
                    : returnMoney(reason);
                })
              );
          }

          const account = yield* accounts.get(record.agentId).pipe(
            // The payout was made, so this must not be reported as failed.
            Effect.mapError(
              (error) => new CompensationError({ reason: error.reason, outcomeUnknown: true })
            )
          );
          const ts = execution.sent?.sentAt ?? (settled ? record.createdAt : undefined);
          const entries = [
            ...payoutAuditEntries(payout, {
              tenantId: record.tenantId,
              correlationId: record.correlationId ?? actionId,
              creatorId: record.agentId,
            }),
            buildCompensationCashoutCompletedEntry({
              tenantId: record.tenantId,
              actionId,
              agentId: record.agentId,
              amountUsd: payoutAmount,
              payoutId: payout.id,
              destination: payout.destination,
              source,
              correlationId: record.correlationId ?? actionId,
            }),
          ];
          return {
            result: {
              agentId: record.agentId,
              amountUsd: payoutAmount,
              source,
              payout,
              balance: account!,
              actionId,
            },
            // An entry that is written later still belongs to the day (and tax year) of the payout.
            entries: ts ? entries.map((entry) => ({ ...entry, ts })) : entries,
          } satisfies Executed;
        });

      const auditFailure = (record: PendingActionRecord, error: CompensationError) => {
        const amountUsd = Number(record.args.amountUsd);
        const about = {
          tenantId: record.tenantId,
          actionId: record.actionId,
          agentId: record.agentId,
          amountUsd: Number.isFinite(amountUsd) ? amountUsd : undefined,
          failureReason: error.reason,
          recruitmentId:
            typeof record.args.recruitmentId === "string" ? record.args.recruitmentId : undefined,
          correlationId: record.correlationId,
        };
        return audit
          .appendEntry(
            record.kind === "cashout"
              ? buildCompensationCashoutFailedEntry({
                  ...about,
                  destination:
                    typeof record.args.destination === "string"
                      ? record.args.destination
                      : undefined,
                })
              : buildCompensationDepositFailedEntry({
                  ...about,
                  reason: typeof record.args.reason === "string" ? record.args.reason : undefined,
                })
          )
          .pipe(Effect.catch(() => Effect.void));
      };

      const newLease = (record: PendingActionRecord, owner: string) => ({
        owner,
        until: new Date(
          Date.now() + (record.kind === "cashout" ? payoutMaxDurationMs(env) + 60_000 : 15_000)
        ).toISOString(),
      });
      const leaseIsLive = (record: PendingActionRecord) =>
        Date.parse(record.execution?.lease?.until ?? "") > Date.now();
      const release = (actionId: string, owner: string) =>
        updateOwn(actionId, owner, (latest) => ({
          ...latest,
          execution: { ...latest.execution!, lease: undefined },
        })).pipe(Effect.catch(() => Effect.void));

      /** Saves that this process starts the action. The saved record is what stops a second one. */
      const begin = (actionId: string, owner: string) => {
        let isFirstRun = false;
        return update(actionId, (latest) => {
          const next = Effect.runSync(
            Effect.result(transitionPendingAction(latest.status, { _tag: "Begin" }))
          );
          if (Result.isFailure(next)) {
            throw new Error(
              latest.status === "cancelled" ? "Action already cancelled" : "Action expired"
            );
          }
          if (latest.status === "executed" && !latest.auditMissing) return latest;
          if (mayHaveBeenTried(latest) && !latest.execution?.settled) {
            throw new Error(
              "This cash-out is from an earlier version, which could have paid it without a trace. " +
                "If nobody has confirmed it before, cancel it and stage a new one. Otherwise an operator " +
                `must find out and settle it: payments compensation settle --action-id ${actionId}`
            );
          }
          if (leaseIsLive(latest)) return latest;
          isFirstRun = latest.status === "pending";
          const execution = isFirstRun
            ? { attempt: (latest.execution?.attempt ?? 0) + 1 }
            : (latest.execution ?? { attempt: 1 });
          return {
            ...latest,
            status: next.success.status,
            execution: { ...execution, lease: newLease(latest, owner) },
          };
        }).pipe(Effect.map((record) => ({ record, isFirstRun })));
      };

      /** Runs a started action to its end. The caller holds the lease. */
      const finish = (record: PendingActionRecord, owner: string, isFirstRun: boolean) =>
        Effect.gen(function* () {
          const run: Effect.Effect<Executed, CompensationError> =
            record.kind === "cashout"
              ? executeCashout(record, owner)
              : executeDeposit(record, owner);
          const { result, entries } = yield* run;
          return yield* Effect.gen(function* () {
            // Not without the lease, because then another process writes them.
            yield* updateOwn(record.actionId, owner, (latest) => latest);
            const allWritten = yield* writeEntries(entries, !isFirstRun);
            return yield* updateOwn(record.actionId, owner, (latest) => ({
              ...latest,
              status: transitionPendingActionSync(latest.status, { _tag: "Confirm" }).status,
              executedAt: new Date().toISOString(),
              result: result as unknown as Record<string, unknown>,
              execution: { ...latest.execution!, lease: undefined },
              auditMissing: allWritten ? undefined : entries,
            }));
          }).pipe(
            // It was done, so this must not be reported as failed.
            Effect.mapError((error) => new CompensationError({ ...error, outcomeUnknown: true }))
          );
        }).pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              if (!error.outcomeUnknown) yield* auditFailure(record, error);
              // Free it, so that the next confirm can go on at once.
              yield* release(record.actionId, owner);
            })
          )
        );

      const writeMissing = (record: PendingActionRecord, owner: string) =>
        Effect.gen(function* () {
          const allWritten = yield* writeEntries(record.auditMissing!, true);
          return yield* updateOwn(record.actionId, owner, (latest) => ({
            ...latest,
            execution: { ...latest.execution!, lease: undefined },
            auditMissing: allWritten ? undefined : latest.auditMissing,
          }));
        });

      const confirm = (input: { actionId: string; code: string }) =>
        Effect.gen(function* () {
          yield* ensureEnabledEff;
          const before = yield* pending
            .assertCode(input.actionId, input.code)
            .pipe(Effect.mapError(toCompensationError));
          if (before.kind === "credits_transfer") {
            return yield* Effect.fail(
              new CompensationError({
                reason: "This action is a credits transfer. Confirm it there",
              })
            );
          }
          const owner = randomUUID();
          let begun = yield* begin(input.actionId, owner);
          for (
            const end = Date.now() + WAIT_FOR_OTHER_CONFIRM_MS;
            begun.record.status === "executing" && begun.record.execution?.lease?.owner !== owner;
            begun = yield* begin(input.actionId, owner)
          ) {
            if (Date.now() > end) {
              return yield* Effect.fail(
                new CompensationError({
                  reason: "This action is being confirmed right now. Try again in a few minutes.",
                })
              );
            }
            yield* Effect.sleep(300);
          }
          let { record } = begun;
          if (record.execution?.lease?.owner === owner) {
            record =
              record.status === "executed"
                ? yield* writeMissing(record, owner)
                : yield* finish(record, owner, begun.isFirstRun);
          }
          if (record.result) return record.result as unknown as DepositResult | CashoutResult;
          return yield* Effect.fail(new CompensationError({ reason: "Action already executed" }));
        });

      const listUnsettled = () =>
        pending.list().pipe(
          Effect.mapError(toCompensationError),
          Effect.map((all) =>
            all.filter(
              (one) =>
                (one.kind === "cashout" && one.status === "executing") ||
                mayHaveBeenTried(one) ||
                one.auditMissing
            )
          )
        );

      /** Refuses an id that did not pay this cash-out. Returns a remark when nobody could look. */
      const checkPaid = (
        record: PendingActionRecord,
        id: string,
        isCertainlyNotPaid: boolean,
        noAccess: "lookup_failed" | "other_stripe_account" | undefined
      ) =>
        Effect.gen(function* () {
          const refuse = (reason: string) => Effect.fail(new CompensationError({ reason }));
          const { sent } = record.execution!;
          const destination =
            (sent?.destination ?? record.args.destination) === "usdc" ? "usdc" : "bank";
          if (isCertainlyNotPaid) {
            return yield* refuse("This cash-out was not paid. Confirm it to give the money back");
          }
          if (!(destination === "usdc" ? /^0x[0-9a-f]{64}$/i : /^tr_\w+$/).test(id)) {
            return yield* refuse(`${id} is not the id of a Stripe transfer or a transaction`);
          }
          if (sent?.usdc && sent.usdc.txHash !== id) {
            return yield* refuse(`This cash-out was sent as transaction ${sent.usdc.txHash}`);
          }
          const other = (yield* pending.list().pipe(Effect.mapError(toCompensationError))).find(
            ({ actionId, result }) =>
              actionId !== record.actionId &&
              (result?.payout as PayoutResult | undefined)?.id === id
          );
          if (other) return yield* refuse(`${id} paid another cash-out: ${other.actionId}`);
          if (noAccess && destination === "bank") return NOT_CHECKED;
          const to = record.args[destination === "usdc" ? "usdcWallet" : "connectAccountId"];
          // The rate can have changed since an earlier version paid. A bank transfer still has its
          // account to compare. On the chain, the amount is part of what makes it this payout.
          const amountCents =
            sent?.amountCents ??
            (destination === "usdc" ? Math.round(payoutAmountOf(record) * 100) : undefined);
          const checked = yield* payouts.checkPayoutId({
            id,
            destination,
            account: sent?.account ?? (typeof to === "string" ? to : undefined),
            amountCents,
            actionId: record.actionId,
            ownChainId: sent?.usdc?.chainId,
          });
          if (checked === "not_paid") {
            return yield* refuse(
              sent?.usdc
                ? `Transaction ${id} did not succeed on this chain`
                : destination === "usdc"
                  ? `Transaction ${id} did not send $${((amountCents ?? 0) / 100).toFixed(2)} in USDC to ${String(to)}. ` +
                    "When the credit rate has changed since, set CLAWQL_COMPENSATION_CREDIT_USD_RATE to the old rate for this command"
                  : `The Stripe account of the current key has no transfer ${id} that paid this cash-out`
            );
          }
          return checked === "unknown" ? NOT_CHECKED : undefined;
        });

      const settle = (input: SettleCashoutInput) =>
        Effect.gen(function* () {
          const refuse = (reason: string) => Effect.fail(new CompensationError({ reason }));
          const reason = input.reason.trim();
          const operator = input.operator.trim();
          const payoutId = input.payoutId?.trim();
          if (!reason || !operator) return yield* refuse("A reason and an operator are required");
          if (input.outcome === "paid" && !payoutId) {
            return yield* refuse("Paid needs the id of the Stripe transfer or the transaction");
          }
          const owner = randomUUID();
          // Only takes the lease. Nothing else changes before the decision is in the audit log.
          const record = yield* update(input.actionId, (latest) => {
            const { sent, givingBack, settled } = latest.execution ?? {};
            const isOld = mayHaveBeenTried(latest);
            const isUnknown =
              isOld || (latest.status === "executing" && latest.kind === "cashout" && sent);
            if (!isUnknown || (givingBack && !settled)) {
              throw new Error("The outcome of this action is known, so there is nothing to settle");
            }
            if (leaseIsLive(latest)) {
              throw new Error(
                "This action is being worked on right now. Try again in a few minutes"
              );
            }
            if (settled && settled.outcome !== input.outcome) {
              throw new Error(`${settled.operator} already settled this as ${settled.outcome}`);
            }
            if (isOld && !settled && input.balanceTaken === undefined) {
              throw new Error(
                "This cash-out is from an earlier version, which did not save whether it took the amount " +
                  "from the agent's balance. Find out, and say so with --balance-taken yes|no"
              );
            }
            return {
              ...latest,
              execution: {
                ...(latest.execution ?? { attempt: 1 }),
                lease: newLease(latest, owner),
              },
            };
          });

          const decide = Effect.gen(function* () {
            const { sent } = record.execution!;
            const found = sent && (yield* payouts.findPayout(sent));
            if (found?.status === "paid" && payoutId !== found.payout.id) {
              return yield* refuse(`This cash-out was paid: ${found.payout.id}`);
            }
            if (input.outcome === "paid" && sent?.usdc && found?.status === "send_again") {
              return yield* refuse(
                `Transaction ${sent.usdc.txHash} is not confirmed yet. Confirm this action again later`
              );
            }
            const noAccess = found?.status === "unknown" ? found.noAccess : undefined;
            const keptCents = found?.status === "unknown" ? (found.keptCents ?? 0) : 0;
            let remark: string | undefined;
            if (input.outcome === "paid") {
              if (found?.status !== "paid") {
                remark = yield* checkPaid(
                  record,
                  payoutId!,
                  found?.status === "not_paid",
                  noAccess
                );
              }
            } else if (!found || noAccess) {
              remark = NOT_CHECKED;
            } else if (keptCents > 0) {
              remark = `the agent kept $${(keptCents / 100).toFixed(2)} and got the full amount back`;
            }
            // The payment may be under way. If it is, giving the money back would pay twice.
            if (input.outcome === "not_paid" && sent?.usdc && found?.status === "send_again") {
              return yield* refuse(
                `Transaction ${sent.usdc.txHash} can still go through. Send another transaction with ` +
                  `number ${sent.usdc.nonce} from ${sent.usdc.from}. When that is final, confirm this action again`
              );
            }
            if (
              input.outcome === "not_paid" &&
              found?.status === "unknown" &&
              (sent?.usdc || noAccess === "lookup_failed")
            ) {
              return yield* refuse(
                `It is not certain that this was not paid: ${found.reason}. Try again when ` +
                  (sent?.usdc
                    ? "the chain can answer"
                    : "Stripe can answer. If the key does not work any more, use any valid Stripe key. With " +
                      "a key of another account this is accepted, and marked as not checked")
              );
            }
            yield* audit
              .appendEntry(
                buildCompensationCashoutSettledEntry({
                  tenantId: record.tenantId,
                  actionId: record.actionId,
                  agentId: record.agentId,
                  outcome: input.outcome,
                  payoutId,
                  remark,
                  operator,
                  reason,
                })
              )
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new CompensationError({
                      reason: "The audit log could not be written, so nothing was changed",
                      cause,
                    })
                )
              );
            return yield* updateOwn(record.actionId, owner, (latest) => ({
              ...latest,
              status: "executing",
              execution: {
                ...latest.execution!,
                settled: {
                  outcome: input.outcome,
                  reason,
                  operator,
                  at: new Date().toISOString(),
                  payoutId,
                  remark,
                  ...(mayHaveBeenTried(record) ? { balanceTaken: input.balanceTaken } : {}),
                },
              },
            }));
          }).pipe(Effect.tapError(() => release(record.actionId, owner)));

          const decided = record.execution!.settled ? record : yield* decide;
          return yield* finish(decided, owner, false).pipe(
            Effect.catch((error) =>
              error.notPaid ? update(record.actionId, (latest) => latest) : Effect.fail(error)
            )
          );
        });
      const cancel = (input: { actionId: string; code: string }) =>
        Effect.gen(function* () {
          ensureEnabled();
          const record = yield* pending
            .assertCode(input.actionId, input.code)
            .pipe(Effect.mapError(toCompensationError));
          if (record.status === "cancelled") {
            return { actionId: record.actionId, status: "cancelled" as const };
          }
          yield* update(record.actionId, (latest) => {
            const next = Effect.runSync(
              Effect.result(transitionPendingAction(latest.status, { _tag: "Cancel" }))
            );
            if (Result.isFailure(next)) {
              throw new Error(
                latest.status === "executing"
                  ? "Action cannot be cancelled: it has been started"
                  : `Action ${latest.status === "executed" ? "already executed" : "expired"}`
              );
            }
            return {
              ...latest,
              status: next.success.status,
              cancelledAt: latest.cancelledAt ?? new Date().toISOString(),
            };
          });
          yield* audit
            .appendEntry(
              buildCompensationCancelledEntry({
                tenantId: record.tenantId,
                actionId: record.actionId,
                agentId: record.agentId,
                kind: record.kind,
                recruitmentId:
                  typeof record.args.recruitmentId === "string"
                    ? record.args.recruitmentId
                    : undefined,
                correlationId: record.correlationId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return { actionId: record.actionId, status: "cancelled" as const };
        });

      const listPending = (input?: { agentId?: string; recruitmentId?: string }) =>
        Effect.gen(function* () {
          yield* ensureEnabledEff;
          return yield* pending
            .list({ agentId: input?.agentId, recruitmentId: input?.recruitmentId })
            .pipe(
              Effect.mapError(toCompensationError),
              // A started action can still need a second confirm to find out what happened.
              Effect.map((all) =>
                all.filter((one) => one.status === "pending" || one.status === "executing")
              )
            );
        });

      const depositDirect = (input: {
        agentId: string;
        amountUsd: number;
        asset: "credits" | "funds";
        reason?: CompensationReason;
        tenantId?: string;
        correlationId?: string;
        recruitmentId?: string;
      }) =>
        Effect.gen(function* () {
          ensureEnabled();
          if (!isCompensationDirectAllowed(env)) {
            return yield* Effect.fail(
              new CompensationError({
                reason:
                  "Direct deposit disabled — use stageDeposit/confirm, or set CLAWQL_COMPENSATION_DIRECT=1",
              })
            );
          }
          const amountUsd = yield* wholeCents(input.amountUsd);
          const actionId = `${DIRECT}${randomUUID()}`;
          const agentId = input.agentId.trim();
          const reason = input.reason ?? "manual";
          const recruitmentId = input.recruitmentId?.trim();
          const about = {
            tenantId: input.tenantId?.trim() || "default",
            agentId,
            reason,
            recruitmentId,
            correlationId: input.correlationId ?? recruitmentId,
          };
          const { account: balance, applied } = yield* accounts
            .changeOnce({
              agentId,
              creditsUsd: input.asset === "credits" ? amountUsd : 0,
              fundsUsd: input.asset === "funds" ? amountUsd : 0,
              tenantId: input.tenantId,
              key: depositKey(actionId, { recruitmentId, reason }, agentId),
              actionId,
            })
            .pipe(
              Effect.mapError(toCompensationError),
              Effect.tapError((error) => finishDirectDeposit(error, about))
            );
          yield* writeEntries([depositEntry(applied, about)], false);
          return {
            agentId,
            kind:
              input.asset === "funds" ? ("deposit_funds" as const) : ("deposit_credits" as const),
            amountUsd,
            balance,
            dryRun: false,
          } satisfies DepositResult;
        });

      return AgentCompensationService.of({
        getAccount,
        setPreference,
        stageDeposit,
        stageCashout,
        approve,
        confirm,
        cancel,
        listUnsettled,
        settle,
        listPending,
        depositDirect,
      });
    })
  );
}
