import { join } from "node:path";
import { Effect } from "effect";
import { resolvePendingActionsDir } from "../config/paths.js";
import { AgentCompensationService } from "../compensation/agent-compensation-service.js";
import type { CompensationReason } from "../compensation/agent-compensation-service.js";
import type { PayoutMethod } from "../payouts/preferences.js";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";

export type PaymentsCompensationBalanceOptions = {
  agentId?: string;
  json?: boolean;
};

export type PaymentsCompensationDepositOptions = {
  agentId?: string;
  amountUsd?: number;
  asset?: "credits" | "funds";
  reason?: CompensationReason;
  recruitmentId?: string;
  tenantId?: string;
  correlationId?: string;
  /** Confirm immediately after stage (still goes through 2PC locally). */
  confirm?: boolean;
  code?: string;
  actionId?: string;
  json?: boolean;
};

export type PaymentsCompensationCashoutOptions = {
  agentId?: string;
  amountUsd?: number;
  source?: "credits" | "funds";
  destination?: PayoutMethod;
  account?: string;
  wallet?: string;
  tenantId?: string;
  confirm?: boolean;
  code?: string;
  actionId?: string;
  json?: boolean;
};

export type PaymentsCompensationApproveOptions = {
  actionId?: string;
  code?: string;
  json?: boolean;
};

export async function runPaymentsCompensationBalance(
  options: PaymentsCompensationBalanceOptions = {}
): Promise<number> {
  if (!options.agentId?.trim()) {
    console.error("Usage: clawql payments compensation balance --agent AGENT_ID");
    return 1;
  }
  const account = await runPaymentsEffect(
    Effect.gen(function* () {
      const comp = yield* AgentCompensationService;
      return yield* comp.getAccount(options.agentId!);
    })
  );
  if (options.json) {
    console.log(JSON.stringify(account, null, 2));
  } else {
    console.log(`Agent ${account.agentId}`);
    console.log(`  credits: $${account.creditsUsd.toFixed(2)}`);
    console.log(`  funds:   $${account.fundsUsd.toFixed(2)}`);
    if (account.cashoutMethod) console.log(`  cashout: ${account.cashoutMethod}`);
  }
  return 0;
}

export async function runPaymentsCompensationDeposit(
  options: PaymentsCompensationDepositOptions = {}
): Promise<number> {
  if (
    !options.agentId?.trim() ||
    options.amountUsd === undefined ||
    !Number.isFinite(options.amountUsd)
  ) {
    console.error(
      "Usage: clawql payments compensation deposit --agent AGENT --amount 25 [--asset credits|funds] [--reason sgdop_recruit]"
    );
    return 1;
  }
  const staged = await runPaymentsEffect(
    Effect.gen(function* () {
      const comp = yield* AgentCompensationService;
      return yield* comp.stageDeposit({
        agentId: options.agentId!,
        amountUsd: options.amountUsd!,
        asset: options.asset ?? "credits",
        reason: options.reason ?? "manual",
        recruitmentId: options.recruitmentId,
        tenantId: options.tenantId,
        correlationId: options.correlationId,
      });
    })
  );
  if (options.confirm) {
    const result = await runPaymentsEffect(
      Effect.gen(function* () {
        const comp = yield* AgentCompensationService;
        return yield* comp.confirm({
          actionId: staged.actionId,
          code: staged.confirmationCode,
        });
      })
    );
    if (options.json) {
      console.log(JSON.stringify({ staged, result }, null, 2));
    } else {
      console.log(
        `Deposited $${staged.amountUsd} ${staged.kind} → ${staged.agentId} (action ${staged.actionId})`
      );
    }
    return 0;
  }
  if (options.json) {
    console.log(JSON.stringify(staged, null, 2));
  } else {
    console.log(`Staged ${staged.kind} $${staged.amountUsd} for ${staged.agentId}`);
    console.log(`  action_id: ${staged.actionId}`);
    console.log(`  code:      ${staged.confirmationCode}`);
    console.log(`  approve:   ${staged.approvalUrl}`);
    console.log(`  cancel:    ${staged.cancelUrl}`);
    console.log(
      `Confirm: clawql payments compensation confirm --action-id ${staged.actionId} --code ${staged.confirmationCode}`
    );
  }
  return 0;
}

export async function runPaymentsCompensationCashout(
  options: PaymentsCompensationCashoutOptions = {}
): Promise<number> {
  if (
    !options.agentId?.trim() ||
    options.amountUsd === undefined ||
    !Number.isFinite(options.amountUsd)
  ) {
    console.error(
      "Usage: clawql payments compensation cashout --agent AGENT --amount 25 [--source credits|funds] [--destination bank|usdc]"
    );
    return 1;
  }
  const staged = await runPaymentsEffect(
    Effect.gen(function* () {
      const comp = yield* AgentCompensationService;
      return yield* comp.stageCashout({
        agentId: options.agentId!,
        amountUsd: options.amountUsd!,
        source: options.source,
        destination: options.destination,
        connectAccountId: options.account,
        usdcWallet: options.wallet,
        tenantId: options.tenantId,
      });
    })
  );
  if (options.confirm) {
    // Needed to confirm again when the outcome is unknown.
    console.error(`action_id: ${staged.actionId}\ncode:      ${staged.confirmationCode}`);
    const result = await runPaymentsEffect(
      Effect.gen(function* () {
        const comp = yield* AgentCompensationService;
        return yield* comp.confirm({
          actionId: staged.actionId,
          code: staged.confirmationCode,
        });
      })
    );
    if (options.json) {
      console.log(JSON.stringify({ staged, result }, null, 2));
    } else {
      console.log(`Cash-out confirmed for ${staged.agentId} (action ${staged.actionId})`);
    }
    return 0;
  }
  if (options.json) {
    console.log(JSON.stringify(staged, null, 2));
  } else {
    console.log(`Staged cashout $${staged.amountUsd} for ${staged.agentId}`);
    console.log(`  action_id: ${staged.actionId}`);
    console.log(`  code:      ${staged.confirmationCode}`);
    console.log(`  approve:   ${staged.approvalUrl}`);
  }
  return 0;
}

export async function runPaymentsCompensationApprove(
  options: PaymentsCompensationApproveOptions = {}
): Promise<number> {
  if (!options.actionId?.trim() || !options.code?.trim()) {
    console.error("Usage: clawql payments compensation approve --action-id ID --code CODE");
    return 1;
  }
  const view = await runPaymentsEffect(
    Effect.gen(function* () {
      const comp = yield* AgentCompensationService;
      return yield* comp.approve({
        actionId: options.actionId!,
        code: options.code!,
      });
    })
  );
  if (options.json) {
    console.log(JSON.stringify(view, null, 2));
  } else {
    console.log(`Action ${view.actionId} status=${view.status} kind=${view.kind}`);
    if (view.confirmUrl) console.log(`  confirm: ${view.confirmUrl}`);
    if (view.cancelUrl) console.log(`  cancel:  ${view.cancelUrl}`);
  }
  return 0;
}

export async function runPaymentsCompensationConfirm(
  options: PaymentsCompensationApproveOptions = {}
): Promise<number> {
  if (!options.actionId?.trim() || !options.code?.trim()) {
    console.error("Usage: clawql payments compensation confirm --action-id ID --code CODE");
    return 1;
  }
  const result = await runPaymentsEffect(
    Effect.gen(function* () {
      const comp = yield* AgentCompensationService;
      return yield* comp.confirm({
        actionId: options.actionId!,
        code: options.code!,
      });
    })
  );
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Confirmed action ${options.actionId}`);
    console.log(JSON.stringify(result, null, 2));
  }
  return 0;
}

export type PaymentsCompensationSettleOptions = {
  actionId?: string;
  outcome?: string;
  reason?: string;
  operator?: string;
  payoutId?: string;
  balanceTaken?: string;
  json?: boolean;
};

/** Without an action id it lists what still needs attention. */
export async function runPaymentsCompensationSettle(
  options: PaymentsCompensationSettleOptions = {}
): Promise<number> {
  const actionId = options.actionId?.trim();
  if (!actionId) {
    const open = await runPaymentsEffect(
      Effect.gen(function* () {
        return yield* (yield* AgentCompensationService).listUnsettled();
      })
    );
    if (options.json) {
      // Without the confirmation code: this list is for finding actions, not for running them.
      const actions = open.map(({ confirmationCode: _code, ...action }) => action);
      console.log(JSON.stringify({ actions }, null, 2));
      return 0;
    }
    if (open.length === 0) {
      console.log("No cash-out has an unknown outcome, and no audit entry is missing.");
    }
    for (const action of open) {
      const { sent } = action.execution ?? {};
      // The shell reads the code from the file, so it is not in this output.
      const file = join(resolvePendingActionsDir(), `${action.actionId}.json`).replaceAll(
        "'",
        "'\\''"
      );
      const confirm =
        `clawql payments compensation confirm --action-id ${action.actionId} ` +
        `--code "$(sed -n 's/.*"confirmationCode": "\\([^"]*\\)".*/\\1/p' '${file}')"`;
      console.log(
        `${action.actionId}  ${action.createdAt}  ${action.agentId}  $${Number(action.args.amountUsd).toFixed(2)}  ` +
          (action.auditMissing
            ? `done, but audit entries are missing. To write them: ${confirm}`
            : sent
              ? `look for ${sent.usdc ? `transaction ${sent.usdc.txHash}` : `transfer group ${sent.key} in Stripe`}`
              : action.stepsAreSaved
                ? `started, but nothing was sent. To go on: ${confirm}`
                : `earlier version, ${action.status}: it may have been tried`)
      );
    }
    return 0;
  }
  const outcome = { paid: "paid", "not-paid": "not_paid" }[options.outcome ?? ""] as
    "paid" | "not_paid" | undefined;
  const balanceTaken = { yes: true, no: false }[options.balanceTaken ?? ""];
  if (
    !outcome ||
    !options.reason?.trim() ||
    (outcome === "paid" && !options.payoutId?.trim()) ||
    (options.balanceTaken !== undefined && balanceTaken === undefined)
  ) {
    console.error(
      "Usage: clawql payments compensation settle  (lists cash-outs with an unknown outcome, and missing audit entries)\n" +
        "       clawql payments compensation settle --action-id ID --outcome paid --payout-id tr_… --reason TEXT [--principal operator:name]\n" +
        "       clawql payments compensation settle --action-id ID --outcome not-paid --reason TEXT [--principal operator:name]\n" +
        "Look in Stripe or on the chain first. For a cash-out from an earlier version, also say whether the amount\n" +
        "is already gone from the agent's balance: --balance-taken yes|no"
    );
    return 1;
  }
  const operator = options.operator?.trim() || process.env.USER?.trim() || "operator:cli";
  const record = await runPaymentsEffect(
    Effect.gen(function* () {
      const comp = yield* AgentCompensationService;
      return yield* comp.settle({
        actionId,
        outcome,
        reason: options.reason!,
        operator,
        payoutId: options.payoutId,
        balanceTaken,
      });
    })
  );
  if (options.json) {
    const { confirmationCode: _code, ...action } = record;
    console.log(JSON.stringify(action, null, 2));
  } else {
    console.log(
      outcome === "paid"
        ? `Settled ${actionId} as paid (${options.payoutId})`
        : `Settled ${actionId} as not paid. The agent has the money, and the action is ${record.status}`
    );
  }
  const { remark } = record.execution?.settled ?? record.lastSettlement ?? {};
  if (remark && !options.json) console.log(`Please note: ${remark}.`);
  if (outcome === "paid" && !options.json) {
    if (!record.stepsAreSaved && record.args.source === "credits") {
      console.log(
        `The paid amount, $${Number(record.result?.amountUsd).toFixed(2)}, uses the current credit rate. Check it when the rate has changed since.`
      );
    }
  }
  return 0;
}

export async function runPaymentsCompensationCancel(
  options: PaymentsCompensationApproveOptions = {}
): Promise<number> {
  if (!options.actionId?.trim() || !options.code?.trim()) {
    console.error("Usage: clawql payments compensation cancel --action-id ID --code CODE");
    return 1;
  }
  const result = await runPaymentsEffect(
    Effect.gen(function* () {
      const comp = yield* AgentCompensationService;
      return yield* comp.cancel({
        actionId: options.actionId!,
        code: options.code!,
      });
    })
  );
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Cancelled ${result.actionId}`);
  }
  return 0;
}
