/** Agent deposits and cash-outs happen once. The same cases run on files and on Postgres. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { expect } from "vitest";
import { getAgentAccount } from "../compensation/accounts.js";
import {
  AgentCompensationService,
  type StagedCompensation,
} from "../compensation/agent-compensation-service.js";
import {
  loadPendingAction,
  savePendingAction,
  type PendingActionRecord,
} from "../compensation/pending-actions.js";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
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
  const child = spawn(process.execPath, ["--import", "tsx", WORKER], {
    env: {
      ...env,
      CLAWQL_CONFIRM_ACTION: staged.actionId,
      CLAWQL_CONFIRM_CODE: staged.confirmationCode,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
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

export const RECOVERY_CASES: Record<string, Case> = {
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

  "stops when it was sent with another Stripe key": async (env, stripe) => {
    const { confirm, edit, credits } = await setUp(env, stripe);
    stripe.state.mode = "lose_request";
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    stripe.state.mode = "ok";
    await edit((record) => ({
      ...record,
      execution: {
        ...record.execution!,
        sent: { ...record.execution!.sent!, stripeKeyId: "other" },
      },
    }));
    await expect(confirm()).rejects.toMatchObject({
      outcomeUnknown: true,
      reason: expect.stringContaining("another Stripe key"),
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
  try {
    await run(env, stripe);
  } finally {
    await stripe.close();
  }
}
