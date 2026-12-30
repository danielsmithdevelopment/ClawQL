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
import {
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
  buildCompensationCashoutStagedEntry,
  buildCompensationDepositConfirmedEntry,
  buildCompensationDepositFailedEntry,
  buildCompensationDepositStagedEntry,
} from "../audit/events.js";
import {
  compensationCreditUsdRate,
  isCompensationDirectAllowed,
  isCompensationEnabled,
} from "./config.js";
import { AgentAccountRefusal, CompensationAccountsService, type AgentAccount } from "./accounts.js";
import { COMPENSATION_CASHOUT_STAGE_TOOL, COMPENSATION_DEPOSIT_STAGE_TOOL } from "./high-impact.js";
import {
  PendingActionsService,
  buildApprovalUrl,
  buildCancelUrl,
  buildConfirmUrl,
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
}> {}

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
          if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
            return yield* Effect.fail(new CompensationError({ reason: "amountUsd must be > 0" }));
          }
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
              if (Math.abs(prevAmount - input.amountUsd) > 1e-9 || prevAsset !== input.asset) {
                return yield* Effect.fail(
                  new CompensationError({
                    reason: `Idempotent conflict for recruitment ${recruitmentId} / ${input.agentId}: existing pending amount=${prevAmount} asset=${prevAsset}`,
                  })
                );
              }
              return toStaged(existing, input.amountUsd, { idempotentReplay: true });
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
                amountUsd: input.amountUsd,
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
                amountUsd: input.amountUsd,
                asset: input.asset,
                reason,
                recruitmentId,
                correlationId: record.correlationId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return toStaged(record, input.amountUsd);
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
          if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
            return yield* Effect.fail(new CompensationError({ reason: "amountUsd must be > 0" }));
          }
          const account = yield* accounts
            .ensure(input.agentId, input.tenantId)
            .pipe(Effect.mapError(toCompensationError));
          const source =
            input.source ??
            (account.fundsUsd >= input.amountUsd
              ? "funds"
              : account.creditsUsd >= input.amountUsd
                ? "credits"
                : "credits");
          const available = source === "funds" ? account.fundsUsd : account.creditsUsd;
          if (available + 1e-9 < input.amountUsd) {
            return yield* Effect.fail(
              new CompensationError({
                reason: `Insufficient ${source}: have ${available}, need ${input.amountUsd}`,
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
                amountUsd: input.amountUsd,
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
                amountUsd: input.amountUsd,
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
            amountUsd: input.amountUsd,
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
          ? `recruit:${args.recruitmentId}:${agentId.trim()}:${String(args.reason ?? "manual")}`
          : `deposit:${actionId}`;

      const update = (
        actionId: string,
        change: (record: PendingActionRecord) => PendingActionRecord
      ) => pending.update(actionId, change).pipe(Effect.mapError(toCompensationError));

      const executeDeposit = (record: PendingActionRecord) =>
        Effect.gen(function* () {
          const amountUsd = Number(record.args.amountUsd);
          const asset = record.args.asset === "funds" ? "funds" : "credits";
          const { account: balance, alreadyApplied } = yield* accounts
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
              Effect.tapError((error) => giveBackIfRefused(record.actionId, error))
            );
          if (!alreadyApplied) {
            yield* audit
              .appendEntry(
                buildCompensationDepositConfirmedEntry({
                  tenantId: record.tenantId,
                  actionId: record.actionId,
                  agentId: record.agentId,
                  amountUsd,
                  asset,
                  reason: String(record.args.reason ?? "manual"),
                  recruitmentId:
                    typeof record.args.recruitmentId === "string"
                      ? record.args.recruitmentId
                      : undefined,
                  correlationId: record.correlationId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
          }
          return {
            agentId: record.agentId,
            kind: asset === "funds" ? ("deposit_funds" as const) : ("deposit_credits" as const),
            amountUsd,
            balance,
            actionId: record.actionId,
          } satisfies DepositResult;
        });

      const giveBack = (record: PendingActionRecord): PendingActionRecord =>
        record.status === "executing"
          ? {
              ...record,
              status: transitionPendingActionSync(record.status, { _tag: "GiveBack" }).status,
              execution: { attempt: record.execution?.attempt ?? 1 },
            }
          : record;

      /** After any other error the balance may have changed. The key makes a second try safe. */
      const giveBackIfRefused = (actionId: string, error: CompensationError) =>
        error.cause instanceof AgentAccountRefusal
          ? Effect.asVoid(update(actionId, giveBack))
          : Effect.void;

      /**
       * Pays one cash-out. The caller holds the lease, so no other process does this now.
       * Every step is saved before the next one, so it can stop anywhere and go on later.
       */
      const executeCashout = (record: PendingActionRecord, owner: string) =>
        Effect.gen(function* () {
          const actionId = record.actionId;
          const execution = record.execution!;
          const amountUsd = Number(record.args.amountUsd);
          const source = record.args.source === "funds" ? "funds" : "credits";
          const destination = (
            record.args.destination === "usdc" ? "usdc" : "bank"
          ) as PayoutMethod;
          const rate = compensationCreditUsdRate(env);
          // The rate can have changed since it was sent. The amount of one payout must not.
          const payoutAmount = execution.sent
            ? execution.sent.amountCents / 100
            : source === "credits"
              ? Math.round(amountUsd * rate * 100) / 100
              : amountUsd;
          const key = `clawql-agent-cashout:${actionId}:${execution.attempt}`;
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
            update(actionId, (latest) => {
              if (latest.execution?.lease?.owner !== owner) {
                throw new Error("Another process has taken over this cash-out");
              }
              return { ...latest, execution: { ...latest.execution, ...next } };
            });
          /** Only after it is certain that nothing was paid. */
          const returnMoney = (reason: string) =>
            Effect.gen(function* () {
              yield* save({ givingBack: true });
              yield* change("return");
              yield* update(actionId, giveBack);
              return yield* Effect.fail(new CompensationError({ reason }));
            });
          const stop = (reason: string, sent: SentPayout) =>
            Effect.fail(
              new CompensationError({
                reason:
                  `The outcome of this cash-out is unknown: ${reason}. It was not sent again. ` +
                  `Confirm it again later to check, or look for ${
                    sent.usdc
                      ? `transaction ${sent.usdc.txHash}`
                      : `transfer group ${sent.key} in Stripe`
                  }.`,
                outcomeUnknown: true,
              })
            );

          if (execution.givingBack) return yield* returnMoney("The payout was refused");

          let payout: PayoutResult | undefined;
          if (execution.sent) {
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
            let sent = execution.sent;
            yield* change("take").pipe(
              Effect.tapError((error) => giveBackIfRefused(actionId, error))
            );
            payout = yield* payouts
              .sendRecordedPayout({
                amountUsd: payoutAmount,
                destination: sent?.destination ?? destination,
                connectAccountId:
                  sent?.account ??
                  (typeof record.args.connectAccountId === "string"
                    ? record.args.connectAccountId
                    : undefined),
                usdcWallet:
                  typeof record.args.usdcWallet === "string" ? record.args.usdcWallet : undefined,
                creatorId: record.agentId,
                tenantId: record.tenantId,
                description: `Ontologiql agent compensation cash-out (${source})`,
                correlationId: record.correlationId ?? actionId,
                key,
                beforeSend: async (next) => {
                  // Keep the first time: Stripe counts its key from then.
                  sent = { ...next, sentAt: sent?.sentAt ?? next.sentAt };
                  await Effect.runPromise(save({ sent }));
                },
              })
              .pipe(
                Effect.catch((cause) => {
                  const reason = cause.reason ?? "payout failed";
                  return cause instanceof PayoutError && cause.unconfirmed && sent
                    ? stop(reason, sent)
                    : returnMoney(reason);
                })
              );
          }

          const account = yield* accounts
            .get(record.agentId)
            .pipe(Effect.mapError(toCompensationError));
          return {
            agentId: record.agentId,
            amountUsd: payoutAmount,
            source,
            payout,
            balance: account!,
            actionId,
          } satisfies CashoutResult;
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

      const leaseMs = (record: PendingActionRecord) =>
        record.kind === "cashout" ? payoutMaxDurationMs(env) + 60_000 : 15_000;
      const leaseIsLive = (record: PendingActionRecord) =>
        Date.parse(record.execution?.lease?.until ?? "") > Date.now();

      /** Saves that this process starts the action. The saved record is what stops a second one. */
      const begin = (actionId: string, owner: string) =>
        update(actionId, (latest) => {
          const next = Effect.runSync(
            Effect.result(transitionPendingAction(latest.status, { _tag: "Begin" }))
          );
          if (Result.isFailure(next)) {
            throw new Error(
              latest.status === "cancelled" ? "Action already cancelled" : "Action expired"
            );
          }
          if (latest.status === "executed" || leaseIsLive(latest)) return latest;
          const fresh = latest.status === "pending";
          const execution = fresh
            ? { attempt: (latest.execution?.attempt ?? 0) + 1 }
            : latest.execution!;
          const lease = { owner, until: new Date(Date.now() + leaseMs(latest)).toISOString() };
          return { ...latest, status: next.success.status, execution: { ...execution, lease } };
        });

      const confirm = (input: { actionId: string; code: string }) =>
        Effect.gen(function* () {
          yield* ensureEnabledEff;
          yield* pending
            .assertCode(input.actionId, input.code)
            .pipe(Effect.mapError(toCompensationError));
          const owner = randomUUID();
          let record = yield* begin(input.actionId, owner);
          for (
            const end = Date.now() + WAIT_FOR_OTHER_CONFIRM_MS;
            record.status === "executing" && record.execution?.lease?.owner !== owner;
            record = yield* begin(input.actionId, owner)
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
          if (record.status === "executed") {
            if (record.result) return record.result as unknown as DepositResult | CashoutResult;
            return yield* Effect.fail(new CompensationError({ reason: "Action already executed" }));
          }

          const run: Effect.Effect<DepositResult | CashoutResult, CompensationError> =
            record.kind === "cashout" ? executeCashout(record, owner) : executeDeposit(record);
          const executed = yield* run.pipe(
            Effect.tapError((error) =>
              Effect.gen(function* () {
                if (!error.outcomeUnknown) yield* auditFailure(record, error);
                // Free it, so that the next confirm can go on at once.
                yield* update(record.actionId, (latest) =>
                  latest.execution?.lease?.owner === owner
                    ? { ...latest, execution: { ...latest.execution, lease: undefined } }
                    : latest
                );
              })
            )
          );
          const saved = yield* update(record.actionId, (latest) =>
            latest.status === "executed"
              ? latest
              : {
                  ...latest,
                  status: transitionPendingActionSync(latest.status, { _tag: "Confirm" }).status,
                  executedAt: new Date().toISOString(),
                  result: executed as unknown as Record<string, unknown>,
                  execution: { ...latest.execution!, lease: undefined },
                }
          );
          if ("payout" in executed) {
            yield* audit
              .appendEntry(
                buildCompensationCashoutCompletedEntry({
                  tenantId: record.tenantId,
                  actionId: record.actionId,
                  agentId: record.agentId,
                  amountUsd: executed.amountUsd,
                  payoutId: executed.payout.id,
                  destination: executed.payout.destination,
                  source: executed.source,
                  correlationId: record.correlationId ?? record.actionId,
                })
              )
              .pipe(Effect.catch(() => Effect.void));
          }
          return saved.result as unknown as DepositResult | CashoutResult;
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
          if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
            return yield* Effect.fail(new CompensationError({ reason: "amountUsd must be > 0" }));
          }
          const actionId = `direct_${randomUUID()}`;
          const reason = input.reason ?? "manual";
          const recruitmentId = input.recruitmentId?.trim();
          const { account: balance } = yield* accounts
            .changeOnce({
              agentId: input.agentId,
              creditsUsd: input.asset === "credits" ? input.amountUsd : 0,
              fundsUsd: input.asset === "funds" ? input.amountUsd : 0,
              tenantId: input.tenantId,
              key: depositKey(actionId, { recruitmentId, reason }, input.agentId),
              actionId,
            })
            .pipe(Effect.mapError(toCompensationError));
          yield* audit
            .appendEntry(
              buildCompensationDepositConfirmedEntry({
                tenantId: input.tenantId?.trim() || "default",
                actionId,
                agentId: input.agentId.trim(),
                amountUsd: input.amountUsd,
                asset: input.asset,
                reason,
                recruitmentId: input.recruitmentId,
                correlationId: input.correlationId ?? input.recruitmentId,
              })
            )
            .pipe(Effect.catch(() => Effect.void));
          return {
            agentId: input.agentId.trim(),
            kind:
              input.asset === "funds" ? ("deposit_funds" as const) : ("deposit_credits" as const),
            amountUsd: input.amountUsd,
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
        listPending,
        depositDirect,
      });
    })
  );
}
