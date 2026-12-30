/** Agent deposits and cash-outs happen once. The same cases run on files and on Postgres. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { readJsonObjectFile } from "clawql-core";
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import { buildTaxEvidencePack } from "../accounting/tax-evidence.js";
import { listPaymentAuditEntries, resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { CompensationAccountsService, getAgentAccount } from "../compensation/accounts.js";
import {
  agentCompensationLiveLayer,
  AgentCompensationService,
  type SettleCashoutInput,
  type StagedCompensation,
} from "../compensation/agent-compensation-service.js";
import {
  loadPendingAction,
  savePendingAction,
  stagePendingAction,
  type PendingActionRecord,
  type PendingActionStatus,
} from "../compensation/pending-actions.js";
import { transitionPendingActionSync } from "../compensation/pending-action-transition.js";
import { resolvePendingActionsDir } from "../config/paths.js";
import { PaymentError } from "../errors/payment-errors.js";
import { PaymentAuditService } from "../plugin/payment-audit-service.js";
import {
  paymentsServicesLiveLayer,
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import * as earlier from "./agent-accounts-before-marks.js";
import { startFakeStripe, type FakeStripe } from "./fake-stripe-server.js";

type Env = NodeJS.ProcessEnv;
const WORKER = fileURLToPath(new URL("../compensation/confirm-worker.ts", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

export function compensation<A, E>(
  env: Env,
  use: (service: AgentCompensationService["Service"]) => Effect.Effect<A, E>
): Promise<A> {
  return runPaymentsEffect(
    Effect.gen(function* () {
      return yield* use(yield* AgentCompensationService);
    }),
    env
  );
}

async function withOtherSettings<A, E>(
  env: Env,
  use: (service: AgentCompensationService["Service"]) => Effect.Effect<A, E>
): Promise<A> {
  resetPaymentsEffectRuntimeForTests();
  try {
    return await compensation(env, use);
  } finally {
    resetPaymentsEffectRuntimeForTests();
  }
}

/** An agent with $50 of credits, and a cash-out of $20 that waits for its confirm. */
async function setUp(env: Env, stripe: FakeStripe) {
  const all = { ...env, ...stripe.env };
  const confirm = ({ actionId, confirmationCode: code }: StagedCompensation) =>
    compensation(all, (service) => service.confirm({ actionId, code }));
  const deposit = await compensation(all, (service) =>
    service.stageDeposit({ agentId: "agent", amountUsd: 50, asset: "credits" })
  );
  await confirm(deposit);
  const cashout = await compensation(all, (service) =>
    service.stageCashout({
      agentId: "agent",
      amountUsd: 20,
      source: "credits",
      destination: "bank",
      connectAccountId: "acct_agent",
    })
  );
  const load = async () => (await loadPendingAction(cashout.actionId, all))!;
  return {
    env: all,
    deposit,
    cashout,
    load,
    confirm: () => confirm(cashout),
    /** As a process with other settings. */
    confirmWith: (more: Env) =>
      withOtherSettings({ ...all, ...more }, (service) =>
        service.confirm({ actionId: cashout.actionId, code: cashout.confirmationCode })
      ),
    settleWith: (more: Env, input: Omit<SettleCashoutInput, "actionId" | "operator">) =>
      withOtherSettings({ ...all, ...more }, (service) =>
        service.settle({ ...input, actionId: cashout.actionId, operator: "operator:test" })
      ),
    settle: (input: Omit<SettleCashoutInput, "actionId" | "operator">) =>
      compensation(all, (service) =>
        service.settle({ ...input, actionId: cashout.actionId, operator: "operator:test" })
      ),
    confirmAction: confirm,
    /** Changes the saved record, for example to move it back in time. */
    edit: async (change: (record: PendingActionRecord) => PendingActionRecord) =>
      savePendingAction(change(await load()), all),
    credits: async () => (await getAgentAccount("agent", all))?.creditsUsd,
    expectPaidOnce: async () => {
      expect(stripe.transfers.map((transfer) => transfer.amount)).toEqual([2_000]);
      expect((await getAgentAccount("agent", all))?.creditsUsd).toBe(30);
      expect((await load()).status).toBe("executed");
    },
  };
}

async function startWorker(staged: StagedCompensation, env: Env) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", WORKER, staged.actionId, staged.confirmationCode],
    {
      env,
      stdio: ["pipe", "pipe", "inherit"],
    }
  );
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  expect((await lines.next()).value).toBe("ready");
  return {
    kill: () => child.kill("SIGKILL"),
    confirm: async () => {
      child.stdin.write("go\n");
      const { value } = await lines.next();
      const [code, signal] = (await exit) as [number | null, string | null];
      return { value: value as string | undefined, code, signal };
    },
  };
}

/** As if the lease of a dead process has run out. */
const leaseIsOver = (record: PendingActionRecord): PendingActionRecord => ({
  ...record,
  execution: {
    ...record.execution!,
    lease: { owner: "dead", until: new Date(0).toISOString() },
  },
});
const sentLongAgo = (record: PendingActionRecord): PendingActionRecord => ({
  ...record,
  execution: {
    ...record.execution!,
    sent: {
      ...record.execution!.sent!,
      sentAt: new Date(Date.now() - 2 * DAY).toISOString(),
    },
  },
});

type Case = (env: Env, stripe: FakeStripe) => Promise<void>;

/** These use nothing that is new, so they also run on code without the fix. */
export const PAY_ONCE_CASES: Record<string, Case> = {
  "a cash-out confirmed eight times at once in one process": async (env, stripe) => {
    const { confirm, expectPaidOnce } = await setUp(env, stripe);
    const results = await Promise.all(Array.from({ length: 8 }, confirm));
    await expectPaidOnce();
    expect(new Set(results.map((result) => JSON.stringify(result))).size).toBe(1);
  },

  "a cash-out confirmed at once from two processes": async (env, stripe) => {
    const { cashout, env: all, expectPaidOnce } = await setUp(env, stripe);
    const workers = await Promise.all([1, 2].map(() => startWorker(cashout, all)));
    const ends = await Promise.all(workers.map((worker) => worker.confirm()));
    await expectPaidOnce();
    expect(ends.map((end) => [end.code, end.value])).toEqual([
      [0, "tr_1"],
      [0, "tr_1"],
    ]);
  },

  "a deposit confirmed eight times at once in one process": async (env, stripe) => {
    const { env: all, confirmAction, credits } = await setUp(env, stripe);
    const more = await compensation(all, (service) =>
      service.stageDeposit({ agentId: "agent", amountUsd: 5, asset: "credits" })
    );
    await Promise.all(Array.from({ length: 8 }, () => confirmAction(more)));
    expect(await credits()).toBe(55);
  },

  "a deposit confirmed at once from two processes": async (env, stripe) => {
    const { env: all, credits } = await setUp(env, stripe);
    const more = await compensation(all, (service) =>
      service.stageDeposit({ agentId: "agent", amountUsd: 5, asset: "credits" })
    );
    const workers = await Promise.all([1, 2].map(() => startWorker(more, all)));
    await Promise.all(workers.map((worker) => worker.confirm()));
    expect(await credits()).toBe(55);
  },

  "a cash-out whose answer from Stripe was lost": async (env, stripe) => {
    const { confirm, credits, load, expectPaidOnce } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    stripe.state.listWorks = false;
    await expect(confirm()).rejects.toBeDefined();
    // The transfer exists, so the agent must not get the money back as well.
    expect([stripe.transfers.length, await credits()]).toEqual([1, 30]);
    expect((await load()).status).toBe("executing");

    stripe.state.mode = "ok";
    stripe.state.listWorks = true;
    stripe.forgetKeys();
    await confirm();
    await expectPaidOnce();
  },

  "a cash-out whose process was killed after Stripe paid": async (env, stripe) => {
    const { cashout, env: all, confirm, edit, expectPaidOnce } = await setUp(env, stripe);
    const worker = await startWorker(cashout, all);
    stripe.state.onCreate = () => worker.kill();
    expect((await worker.confirm()).signal).toBe("SIGKILL");
    stripe.state.onCreate = undefined;
    stripe.forgetKeys();
    await edit((record) => (record.execution ? leaseIsOver(record) : record));
    await confirm();
    await expectPaidOnce();
  },
};

const paidThen =
  (status: 401 | 403): Case =>
  async (env, stripe) => {
    const { confirm, credits, load, expectPaidOnce } = await setUp(env, stripe);
    stripe.state.mode = `lose_answer_then_${status}`;
    await expect(confirm()).rejects.toBeDefined();
    expect(stripe.state.creates).toBeGreaterThan(1);
    expect([stripe.transfers.length, await credits()]).toEqual([1, 30]);
    expect((await load()).status).toBe("executing");
    stripe.state.mode = "ok";
    await confirm();
    await expectPaidOnce();
  };

/** Audit entries of one cash-out, or of one deposit, by kind. */
async function auditOf(env: Env, resources: readonly string[]) {
  const entries = await listPaymentAuditEntries(1_000, env);
  return entries.filter((entry) => resources.includes(entry.payload.resource ?? ""));
}
const settledAs = async (env: Env, actionId: string) =>
  (await auditOf(env, [actionId])).find((entry) => entry.action === "COMPENSATION_CASHOUT_SETTLED")
    ?.summary;
const actionsOf = async (env: Env, resources: readonly string[]) =>
  (await auditOf(env, resources)).map((entry) => entry.action).sort();

/** As an earlier version saved a cash-out: it did not say whether every step is saved. */
const fromEarlierVersion = ({
  stepsAreSaved: _new,
  ...record
}: PendingActionRecord): PendingActionRecord => record;

export const RECOVERY_CASES: Record<string, Case> = {
  "does not take a 401 for a refusal after Stripe paid": paidThen(401),
  "does not take a 403 for a refusal after Stripe paid": paidThen(403),

  "after an unclear try, gives the money back only when Stripe refuses": async (env, stripe) => {
    const { confirm, confirmWith, credits, load } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    for (const setting of [{ CLAWQL_PAYOUTS_ENABLED: "0" }, { CLAWQL_PAYOUTS_DRY_RUN: "1" }]) {
      await expect(confirmWith(setting)).rejects.toMatchObject({ outcomeUnknown: true });
      expect([await credits(), (await load()).status]).toEqual([30, "executing"]);
    }
    stripe.state.mode = "refuse";
    await expect(confirm()).rejects.toMatchObject({ notPaid: true });
    expect([await credits(), (await load()).status]).toEqual([50, "pending"]);
  },

  "stops when the transfer was reversed": async (env, stripe) => {
    const { confirm, credits, settle, load } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    stripe.transfers[0]!.reversed = true;
    await expect(confirm()).rejects.toMatchObject({
      outcomeUnknown: true,
      reason: expect.stringContaining("tr_1 was made and then reversed"),
    });
    expect(await credits()).toBe(30);
    await settle({ outcome: "not_paid", reason: "reversed in the dashboard" });
    expect([await credits(), (await load()).status]).toEqual([50, "pending"]);
  },

  "an operator settles an unknown cash-out as paid": async (env, stripe) => {
    const { confirm, settle, credits, load, cashout, env: all } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.listWorks = false;
    await expect(settle({ outcome: "paid", reason: "seen" })).rejects.toMatchObject({
      reason: expect.stringContaining("id of the Stripe transfer"),
    });
    await expect(settle({ outcome: "not_paid", reason: " " })).rejects.toMatchObject({
      reason: expect.stringContaining("reason"),
    });
    await settle({ outcome: "paid", reason: "seen in the dashboard", payoutId: "tr_1" });
    expect([stripe.state.creates > 0, await credits()]).toEqual([true, 30]);
    expect((await load()).status).toBe("executed");
    expect(await confirm()).toMatchObject({ payout: { id: "tr_1", status: "paid" } });
    expect(await actionsOf(all, ["tr_1"])).toEqual([
      "COMPENSATION_CASHOUT_COMPLETED",
      "PAYOUT_INITIATED",
      "PAYOUT_PAID",
    ]);
    const settled = (await auditOf(all, [cashout.actionId])).find(
      (entry) => entry.action === "COMPENSATION_CASHOUT_SETTLED"
    );
    // Stripe could not be asked, so this is only what the operator says.
    expect(settled?.summary).toMatch(
      /paid \(tr_1, could not be checked\) by operator:test: seen in the dashboard/
    );
    await expect(settle({ outcome: "not_paid", reason: "wrong" })).rejects.toMatchObject({
      reason: expect.stringContaining("nothing to settle"),
    });
  },

  "an operator settles an unknown cash-out as not paid": async (env, stripe) => {
    const {
      confirm,
      settle,
      credits,
      load,
      expectPaidOnce,
      cashout,
      env: all,
    } = await setUp(env, stripe);
    await expect(settle({ outcome: "not_paid", reason: "early" })).rejects.toMatchObject({
      reason: expect.stringContaining("nothing to settle"),
    });
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    expect(
      (await compensation(all, (service) => service.listUnsettled())).map((one) => one.actionId)
    ).toEqual([cashout.actionId]);
    await settle({ outcome: "not_paid", reason: "Stripe support says no" });
    expect([await credits(), (await load()).status]).toEqual([50, "pending"]);
    expect(await actionsOf(all, [cashout.actionId])).toContain("COMPENSATION_CASHOUT_SETTLED");
    stripe.state.mode = "ok";
    await confirm();
    await expectPaidOnce();
  },

  "cannot be settled as not paid while Stripe cannot be asked": async (env, stripe) => {
    const { confirm, settle, credits, load, expectPaidOnce } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.listWorks = false;
    await expect(settle({ outcome: "not_paid", reason: "guess" })).rejects.toMatchObject({
      reason: expect.stringMatching(/not certain that this was not paid.*when Stripe can answer/),
    });
    expect([await credits(), (await load()).status]).toEqual([30, "executing"]);
    stripe.state.mode = "ok";
    stripe.state.listWorks = true;
    await confirm();
    await expectPaidOnce();
  },

  "can be settled as not paid when the Stripe account was changed": async (env, stripe) => {
    const { confirm, edit, settle, credits, cashout } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    await edit((record) => ({
      ...record,
      execution: {
        ...record.execution!,
        sent: {
          ...record.execution!.sent!,
          stripeKeyId: "other",
          stripeAccount: "acct_closed:test",
        },
      },
    }));
    await settle({ outcome: "not_paid", reason: "looked in the old account" });
    expect(await credits()).toBe(50);
    expect(await settledAs(env, cashout.actionId)).toContain("as not paid (could not be checked)");
  },

  "needs any working Stripe key to be settled as not paid": async (env, stripe) => {
    const { confirm, settle, settleWith, credits, cashout } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.listWorks = false;
    const notPaid = { outcome: "not_paid" as const, reason: "looked in the closed account" };
    await expect(settle(notPaid)).rejects.toMatchObject({
      reason: expect.stringContaining("use any valid Stripe key"),
    });
    stripe.state.listWorks = true;
    stripe.state.account = "acct_new";
    await settleWith({ STRIPE_SECRET_KEY: "sk_test_new" }, notPaid);
    expect(await credits()).toBe(50);
    expect(await settledAs(env, cashout.actionId)).toContain("(could not be checked)");
  },

  "says what the agent kept of a transfer that was partly reversed": async (env, stripe) => {
    const { confirm, settle, credits, cashout, load } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    stripe.transfers[0]!.amount_reversed = 500;
    await expect(confirm()).rejects.toMatchObject({
      reason: expect.stringMatching(
        /tr_1 of \$20\.00 was made, and \$5\.00 of it was reversed\. .*full amount, although the agent kept \$15\.00/
      ),
    });
    await settle({ outcome: "not_paid", reason: "agreed with the agent" });
    expect(await credits()).toBe(50);
    expect(await settledAs(env, cashout.actionId)).toContain(
      "as not paid (the agent kept $15.00 and got the full amount back)"
    );
    expect((await load()).lastSettlement?.remark).toContain("$15.00");
  },

  "does not take the transfer of another cash-out as proof": async (env, stripe) => {
    const { edit, settle, credits, env: all, confirmAction } = await setUp(env, stripe);
    await edit(fromEarlierVersion);
    const other = await compensation(all, (service) =>
      service.stageCashout({
        agentId: "agent",
        amountUsd: 20,
        source: "credits",
        destination: "bank",
        connectAccountId: "acct_agent",
      })
    );
    await confirmAction(other);
    const paid = {
      outcome: "paid" as const,
      reason: "seen",
      payoutId: "tr_1",
      balanceTaken: false,
    };
    await expect(settle(paid)).rejects.toMatchObject({
      reason: `tr_1 paid another cash-out: ${other.actionId}`,
    });
    // Also without the record of the other one: its transfer group names it.
    await rm(join(resolvePendingActionsDir(all), `${other.actionId}.json`));
    await expect(settle(paid)).rejects.toMatchObject({
      reason: expect.stringContaining("no transfer tr_1 that paid this cash-out"),
    });
    expect(await credits()).toBe(30);
  },

  "checks the id of a cash-out that is settled as paid": async (env, stripe) => {
    const { confirm, edit, settle, credits, load, expectPaidOnce } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    const other = { transfer_group: undefined, idempotencyKey: undefined, reversed: false };
    stripe.transfers.push(
      { ...other, id: "tr_else", amount: 2_000, destination: "acct_x", account: "acct_platform" },
      {
        ...other,
        id: "tr_less",
        amount: 1_900,
        destination: "acct_agent",
        account: "acct_platform",
      }
    );
    for (const payoutId of ["tr_typo", "tr_else", "tr_less", "pi_1"]) {
      await expect(settle({ outcome: "paid", reason: "seen", payoutId })).rejects.toMatchObject({
        reason: expect.stringContaining(payoutId),
      });
    }
    stripe.transfers.length = 0;
    stripe.state.mode = "ok";
    const { execution } = await load();
    await edit(sentLongAgo);
    await expect(
      settle({ outcome: "paid", reason: "seen", payoutId: "tr_1" })
    ).rejects.toMatchObject({ reason: expect.stringContaining("was not paid") });
    expect([await credits(), (await load()).status]).toEqual([30, "executing"]);
    await edit((record) => ({ ...record, execution }));
    await confirm();
    await expectPaidOnce();
  },

  "an operator cannot settle a paid cash-out as not paid": async (env, stripe) => {
    const { confirm, settle, expectPaidOnce } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    await expect(settle({ outcome: "not_paid", reason: "guess" })).rejects.toMatchObject({
      reason: "This cash-out was paid: tr_1",
    });
    await confirm();
    await expectPaidOnce();
  },

  "a process that lost its lease does not reset the action": async (env, stripe) => {
    const {
      confirm,
      edit,
      credits,
      load,
      cashout,
      env: all,
      expectPaidOnce,
    } = await setUp(env, stripe);
    let slowOnes = 0;
    // This process stops right after it gave the money back, until others have gone on.
    const slowAccounts = Layer.effect(
      CompensationAccountsService,
      Effect.map(CompensationAccountsService, (service) =>
        CompensationAccountsService.of({
          ...service,
          changeOnce: (input) =>
            service.changeOnce(input).pipe(
              Effect.tap(() =>
                input.key.endsWith(":return") && slowOnes++ === 0
                  ? Effect.promise(async () => {
                      await edit(leaseIsOver);
                      await expect(confirm()).rejects.toMatchObject({
                        reason: "The payout was refused",
                      });
                      stripe.state.mode = "lose_answer";
                      stripe.state.listWorks = false;
                      await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
                    })
                  : Effect.void
              )
            ),
        })
      )
    ).pipe(Layer.provide(paymentsServicesLiveLayer(all)));
    const slow = agentCompensationLiveLayer(all).pipe(
      Layer.provide(Layer.merge(paymentsServicesLiveLayer(all), slowAccounts))
    );
    stripe.state.mode = "refuse";
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* AgentCompensationService;
          yield* service.confirm({ actionId: cashout.actionId, code: cashout.confirmationCode });
        }).pipe(Effect.provide(slow))
      )
    ).rejects.toMatchObject({ outcomeUnknown: true });
    expect(slowOnes).toBeGreaterThan(0);
    expect([(await load()).status, await credits()]).toEqual(["executing", 30]);
    stripe.state.mode = "ok";
    stripe.state.listWorks = true;
    await confirm();
    await expectPaidOnce();
  },

  "refuses a cash-out from an earlier version, until it is settled": async (env, stripe) => {
    const { confirm, edit, settle, credits, load, cashout, env: all } = await setUp(env, stripe);
    await edit(fromEarlierVersion);
    await expect(confirm()).rejects.toMatchObject({
      reason: expect.stringMatching(/earlier version.*settle --action-id/),
    });
    expect([stripe.state.creates, await credits(), (await load()).status]).toEqual([
      0,
      50,
      "pending",
    ]);
    expect(
      (await compensation(all, (service) => service.listUnsettled())).map((one) => one.actionId)
    ).toEqual([cashout.actionId]);
    // It has expired by the time that somebody looks.
    await edit((record) => ({ ...record, expiresAt: new Date(0).toISOString() }));
    const paid = { outcome: "paid" as const, reason: "seen in Stripe", payoutId: "tr_old" };
    await expect(settle({ ...paid, balanceTaken: false })).rejects.toMatchObject({
      reason: expect.stringContaining("no transfer tr_old"),
    });
    stripe.transfers.push({
      id: "tr_old",
      amount: 2_000,
      destination: "acct_agent",
      transfer_group: undefined,
      idempotencyKey: undefined,
      account: "acct_platform",
      reversed: false,
    });
    await expect(settle(paid)).rejects.toMatchObject({
      reason: expect.stringContaining("--balance-taken"),
    });
    await settle({ ...paid, balanceTaken: false });
    expect([await credits(), (await load()).status]).toEqual([30, "executed"]);
    expect(await actionsOf(all, ["tr_old"])).toContain("COMPENSATION_CASHOUT_COMPLETED");
  },

  "gives back what an earlier version took for a payout that was not made": async (env, stripe) => {
    const { edit, settle, credits, confirm, load } = await setUp(env, stripe);
    await edit(fromEarlierVersion);
    await settle({ outcome: "not_paid", reason: "not in Stripe", balanceTaken: false });
    expect([await credits(), (await load()).status]).toEqual([50, "pending"]);
    await edit(fromEarlierVersion);
    await settle({ outcome: "not_paid", reason: "not in Stripe", balanceTaken: true });
    expect(await credits()).toBe(70);
    await confirm();
    expect([stripe.transfers.length, await credits()]).toEqual([1, 50]);
  },

  "stores a new action so that an earlier version cannot run it": async (env, stripe) => {
    const { cashout, env: all } = await setUp(env, stripe);
    const file = join(resolvePendingActionsDir(all), `${cashout.actionId}.json`);
    const { status } = (await readJsonObjectFile(file, all))!;
    // What an earlier version does when it confirms.
    expect(() =>
      transitionPendingActionSync(status as PendingActionStatus, { _tag: "Confirm" })
    ).toThrow();
  },

  "an earlier version keeps the marks of what was already done": async (env, stripe) => {
    const { env: all, deposit, confirmAction, credits } = await setUp(env, stripe);
    await earlier.creditAgentAccountImpl({ agentId: "agent", creditsUsd: 7 }, all);
    await earlier.debitAgentAccountImpl({ agentId: "agent", creditsUsd: 5 }, all);
    await earlier.setAgentAccountPreferenceImpl({ agentId: "agent", email: "a@b.test" }, all);
    await earlier.ensureAgentAccountImpl("agent", all);
    await earlier.ensureAgentAccountImpl("other", all);
    const saved = (await loadPendingAction(deposit.actionId, all))!;
    await savePendingAction(leaseIsOver({ ...saved, status: "executing", result: undefined }), all);
    await confirmAction(deposit);
    expect(await credits()).toBe(52);
    expect(await getAgentAccount("agent", all)).not.toHaveProperty("applied");
  },

  "writes the audit entries of a cash-out that a crash lost": async (env, stripe) => {
    const { cashout, env: all, confirm, edit } = await setUp(env, stripe);
    const worker = await startWorker(cashout, all);
    stripe.state.onCreate = () => worker.kill();
    expect((await worker.confirm()).signal).toBe("SIGKILL");
    stripe.state.onCreate = undefined;
    const lastYear = new Date().getUTCFullYear() - 1;
    await edit(leaseIsOver);
    await edit((record) => ({
      ...record,
      execution: {
        ...record.execution!,
        sent: { ...record.execution!.sent!, sentAt: `${lastYear}-12-31T23:59:00.000Z` },
      },
    }));
    await confirm();
    const expected = ["COMPENSATION_CASHOUT_COMPLETED", "PAYOUT_INITIATED"];
    expect(await actionsOf(all, ["tr_1"])).toEqual(expected);
    // It counts in the year in which it was paid.
    const evidence = await buildTaxEvidencePack({ taxYear: lastYear, env: all, skipVerify: true });
    expect(evidence.rows.map((row) => [row.eventKind, row.amount])).toEqual([
      ["COMPENSATION_CASHOUT_COMPLETED", 20],
    ]);
    // A crash after they were written: they are not written again.
    await edit((record) => leaseIsOver({ ...record, status: "executing", result: undefined }));
    await confirm();
    expect(await actionsOf(all, ["tr_1"])).toEqual(expected);
  },

  "writes the audit entry of a deposit that a crash lost": async (env, stripe) => {
    const { deposit, env: all, confirmAction } = await setUp(env, stripe);
    const crash = async () => {
      const saved = (await loadPendingAction(deposit.actionId, all))!;
      await savePendingAction(
        leaseIsOver({ ...saved, status: "executing", result: undefined }),
        all
      );
    };
    const confirmed = async () =>
      (await actionsOf(all, [deposit.actionId])).filter((kind) => kind.endsWith("_CONFIRMED"));
    await resetPaymentAuditStoreForTests(all);
    await crash();
    await confirmAction(deposit);
    expect(await confirmed()).toEqual(["COMPENSATION_DEPOSIT_CONFIRMED"]);
    await crash();
    await confirmAction(deposit);
    expect(await confirmed()).toEqual(["COMPENSATION_DEPOSIT_CONFIRMED"]);
  },

  "writes the audit entries later when the audit log did not work": async (env, stripe) => {
    const { cashout, env: all, confirm, credits } = await setUp(env, stripe);
    const audit = Layer.effect(
      PaymentAuditService,
      Effect.map(PaymentAuditService, (service) =>
        PaymentAuditService.of({
          ...service,
          appendEntry: () => Effect.fail(new PaymentError({ reason: "the disk is full" })),
        })
      )
    ).pipe(Layer.provide(paymentsServicesLiveLayer(all)));
    const broken = agentCompensationLiveLayer(all).pipe(
      Layer.provide(Layer.merge(paymentsServicesLiveLayer(all), audit))
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* AgentCompensationService;
        yield* service.confirm({ actionId: cashout.actionId, code: cashout.confirmationCode });
      }).pipe(Effect.provide(broken))
    );
    expect(await actionsOf(all, ["tr_1"])).toEqual([]);
    for (let i = 0; i < 2; i += 1) {
      await confirm();
      expect(await actionsOf(all, ["tr_1"])).toEqual([
        "COMPENSATION_CASHOUT_COMPLETED",
        "PAYOUT_INITIATED",
      ]);
    }
    expect([stripe.transfers.length, await credits()]).toEqual([1, 30]);
  },

  "one audit entry that fails does not keep the others out": async (env, stripe) => {
    const { cashout, env: all, confirm } = await setUp(env, stripe);
    let writes = 0;
    const audit = Layer.effect(
      PaymentAuditService,
      Effect.map(PaymentAuditService, (service) =>
        PaymentAuditService.of({
          ...service,
          appendEntry: (entry) =>
            writes++ === 0
              ? Effect.fail(new PaymentError({ reason: "the disk is full" }))
              : service.appendEntry(entry),
        })
      )
    ).pipe(Layer.provide(paymentsServicesLiveLayer(all)));
    const flaky = agentCompensationLiveLayer(all).pipe(
      Layer.provide(Layer.merge(paymentsServicesLiveLayer(all), audit))
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* AgentCompensationService;
        yield* service.confirm({ actionId: cashout.actionId, code: cashout.confirmationCode });
      }).pipe(Effect.provide(flaky))
    );
    expect(await actionsOf(all, ["tr_1"])).toEqual(["COMPENSATION_CASHOUT_COMPLETED"]);
    const open = async () =>
      (await compensation(all, (service) => service.listUnsettled())).map((one) => one.actionId);
    expect(await open()).toEqual([cashout.actionId]);
    await confirm();
    expect(await actionsOf(all, ["tr_1"])).toEqual([
      "COMPENSATION_CASHOUT_COMPLETED",
      "PAYOUT_INITIATED",
    ]);
    expect(await open()).toEqual([]);
  },

  "writes the lost audit entry of a direct deposit when it is repeated": async (env, stripe) => {
    const { env: all } = await setUp(env, stripe);
    const deposit = () =>
      compensation(all, (service) =>
        service.depositDirect({
          agentId: "recruit",
          amountUsd: 7,
          asset: "funds",
          recruitmentId: "spot-2",
        })
      );
    await deposit();
    await resetPaymentAuditStoreForTests(all);
    for (let i = 0; i < 2; i += 1) {
      await expect(deposit()).rejects.toMatchObject({
        reason: expect.stringContaining("Already done by action direct_"),
      });
      const entries = await listPaymentAuditEntries(1_000, all);
      expect(entries.map((entry) => [entry.action, entry.payload.amount_usd])).toEqual([
        ["COMPENSATION_DEPOSIT_CONFIRMED", 7],
      ]);
    }
  },

  "takes whole cents only": async (env, stripe) => {
    const { env: all, credits, edit, confirm, confirmAction } = await setUp(env, stripe);
    for (const amountUsd of [0.004, 0.001, 10.005, 0, -1, Number.NaN]) {
      const about = { agentId: "agent", amountUsd, asset: "credits" as const };
      for (const run of [
        (service: AgentCompensationService["Service"]) => service.stageDeposit(about),
        (service: AgentCompensationService["Service"]) => service.depositDirect(about),
        (service: AgentCompensationService["Service"]) => service.stageCashout(about),
      ]) {
        await expect(compensation<unknown, unknown>(all, run)).rejects.toMatchObject({
          reason: expect.stringContaining("whole cents"),
        });
      }
    }
    // 0.1 + 0.2 is not exactly 0.3.
    await confirmAction(
      await compensation(all, (service) =>
        service.stageDeposit({ agentId: "agent", amountUsd: 0.1 + 0.2, asset: "credits" })
      )
    );
    expect(await credits()).toBe(50.3);
    // An action that was already staged.
    await edit((record) => ({ ...record, args: { ...record.args, amountUsd: 0.004 } }));
    await expect(confirm()).rejects.toMatchObject({
      reason: expect.stringContaining("whole cents"),
    });
    expect([stripe.state.creates, await credits()]).toEqual([0, 50.3]);
  },

  "tells two recruitments with a colon apart": async (env, stripe) => {
    const { env: all } = await setUp(env, stripe);
    const deposit = (recruitmentId: string, agentId: string) =>
      compensation(all, (service) =>
        service.depositDirect({ agentId, amountUsd: 7, asset: "credits", recruitmentId })
      );
    await deposit("a", "b:c");
    await deposit("a:b", "c");
    expect((await getAgentAccount("c", all))?.creditsUsd).toBe(7);
  },

  "does not run a credits transfer": async (env, stripe) => {
    const { env: all } = await setUp(env, stripe);
    const transfer = await stagePendingAction(
      {
        tool: "payments_credits_transfer_stage",
        kind: "credits_transfer",
        classification: "financial",
        args: {},
        agentId: "agent",
      },
      all
    );
    await expect(
      compensation(all, (service) =>
        service.confirm({ actionId: transfer.actionId, code: transfer.confirmationCode })
      )
    ).rejects.toMatchObject({ reason: expect.stringContaining("credits transfer") });
    expect((await loadPendingAction(transfer.actionId, all))?.status).toBe("pending");
    expect((await getAgentAccount("agent", all))?.creditsUsd).toBe(50);
  },

  "sends again when the first request never reached Stripe": async (env, stripe) => {
    const { cashout, env: all, confirm, edit, expectPaidOnce } = await setUp(env, stripe);
    const worker = await startWorker(cashout, all);
    stripe.state.mode = "lose_request";
    stripe.state.onCreate = () => worker.kill();
    expect((await worker.confirm()).signal).toBe("SIGKILL");
    stripe.state.onCreate = undefined;
    stripe.state.mode = "ok";
    await edit(leaseIsOver);
    await confirm();
    await expectPaidOnce();
  },

  "stops while Stripe cannot say what happened": async (env, stripe) => {
    const { confirm, cashout, env: all, credits } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    await expect(confirm()).rejects.toMatchObject({
      outcomeUnknown: true,
      reason: expect.stringContaining(`clawql-agent-cashout:${cashout.actionId}:1`),
    });
    stripe.state.listWorks = false;
    const sent = stripe.state.creates;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    expect([stripe.state.creates, await credits()]).toEqual([sent, 30]);
    // It is listed, and it can no longer be cancelled.
    const open = await compensation(all, (service) => service.listPending());
    expect(open.map((action) => action.actionId)).toEqual([cashout.actionId]);
    await expect(
      compensation(all, (service) =>
        service.cancel({ actionId: cashout.actionId, code: cashout.confirmationCode })
      )
    ).rejects.toMatchObject({ reason: expect.stringMatching(/has been started/) });
  },

  "gives the money back when Stripe has no trace after two days": async (env, stripe) => {
    const { confirm, edit, credits } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    await edit(sentLongAgo);
    await expect(confirm()).rejects.toMatchObject({
      reason: expect.stringMatching(/never paid.*back in the agent's account/),
    });
    expect([stripe.transfers.length, await credits()]).toEqual([0, 50]);
  },

  "sends again with a new key of the same Stripe account": async (env, stripe) => {
    const { confirm, confirmWith, expectPaidOnce } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    await confirmWith({ STRIPE_SECRET_KEY: "sk_test_rolled" });
    await expectPaidOnce();
  },

  "stops with a key of another Stripe account": async (env, stripe) => {
    const { confirm, confirmWith, credits, edit } = await setUp(env, stripe);
    stripe.state.mode = "lose_answer";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    stripe.state.account = "acct_other";
    await edit(sentLongAgo);
    await expect(confirmWith({ STRIPE_SECRET_KEY: "sk_test_other" })).rejects.toMatchObject({
      outcomeUnknown: true,
      reason: expect.stringContaining("account acct_platform:test"),
    });
    expect([stripe.transfers.length, await credits()]).toEqual([1, 30]);
  },

  "stops with a test key when it was sent with a live key": async (env, stripe) => {
    const { confirm, confirmWith, credits, edit } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    await edit(sentLongAgo);
    await edit((record) => ({
      ...record,
      execution: {
        ...record.execution!,
        sent: { ...record.execution!.sent!, stripeAccount: "acct_platform:live" },
      },
    }));
    await expect(confirmWith({ STRIPE_SECRET_KEY: "sk_test_rolled" })).rejects.toMatchObject({
      outcomeUnknown: true,
    });
    expect([stripe.transfers.length, await credits()]).toEqual([0, 30]);
  },

  "gives the money back when Stripe refuses, and can pay later": async (env, stripe) => {
    const { confirm, credits, load, expectPaidOnce } = await setUp(env, stripe);
    stripe.state.mode = "refuse";
    await expect(confirm()).rejects.toMatchObject({
      reason: expect.stringContaining("Insufficient funds in your Stripe balance"),
    });
    expect([await credits(), (await load()).status]).toEqual([50, "pending"]);
    stripe.state.mode = "ok";
    await confirm();
    await expectPaidOnce();
  },

  "finishes giving back after a crash, without paying": async (env, stripe) => {
    const { confirm, edit, credits, load } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    await edit((record) => ({
      ...record,
      execution: { ...record.execution!, givingBack: true },
    }));
    await expect(confirm()).rejects.toMatchObject({ reason: "The payout was refused" });
    expect([stripe.transfers.length, await credits(), (await load()).status]).toEqual([
      0,
      50,
      "pending",
    ]);
  },

  "does not credit a deposit again after a crash": async (env, stripe) => {
    const { env: all, deposit, confirmAction, credits } = await setUp(env, stripe);
    const saved = (await loadPendingAction(deposit.actionId, all))!;
    await savePendingAction(leaseIsOver({ ...saved, status: "executing", result: undefined }), all);
    await confirmAction(deposit);
    expect(await credits()).toBe(50);
  },

  "pays one bounty per recruitment": async (env, stripe) => {
    const { env: all, confirmAction } = await setUp(env, stripe);
    const bounty = {
      agentId: "recruit",
      amountUsd: 7,
      asset: "credits" as const,
      reason: "task_bounty" as const,
      recruitmentId: "spot-1",
    };
    const stage = () => compensation(all, (service) => service.stageDeposit(bounty));
    const staged = await Promise.all([stage(), stage()]);
    const ends = await Promise.allSettled(staged.map(confirmAction));
    expect(ends.some((end) => end.status === "fulfilled")).toBe(true);
    await expect(
      compensation(all, (service) => service.depositDirect(bounty))
    ).rejects.toMatchObject({ reason: expect.stringContaining("Already done by action") });
    expect((await getAgentAccount("recruit", all))?.creditsUsd).toBe(7);
  },
};

export async function runWithFakeStripe(run: Case, env: Env): Promise<void> {
  const stripe = await startFakeStripe();
  await resetPaymentAuditStoreForTests(env);
  try {
    await run(env, stripe);
  } finally {
    await stripe.close();
  }
}
