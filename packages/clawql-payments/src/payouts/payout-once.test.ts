/** Payouts against a fake Stripe and a fake chain. No real key and no real network. */
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentAccount } from "../compensation/accounts.js";
import { loadPendingAction, savePendingAction } from "../compensation/pending-actions.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import { compensation } from "../testing/compensation-once-cases.js";
import { startFakeStripe, type FakeStripe } from "../testing/fake-stripe-server.js";
import { PayoutService } from "./payout-service.js";
import { USDC_BASE_SEPOLIA } from "./usdc-send.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "payout-once-"));
  resetPaymentsEffectRuntimeForTests();
});
afterEach(async () => {
  resetPaymentsEffectRuntimeForTests();
  await rm(home, { recursive: true, force: true });
});

const baseEnv = () => ({
  ...process.env,
  CLAWQL_HOME: home,
  CLAWQL_COMPENSATION_ENABLED: "1",
  CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
});

describe("a payout without a staged action", () => {
  let stripe: FakeStripe;
  beforeEach(async () => {
    stripe = await startFakeStripe();
  });
  afterEach(() => stripe.close());

  const pay = (idempotencyKey?: string, amountUsd = 25, connectAccountId = "acct_1") =>
    runPaymentsEffect(
      Effect.gen(function* () {
        const payouts = yield* PayoutService;
        return yield* payouts.createPayout({
          amountUsd,
          destination: "bank",
          connectAccountId,
          idempotencyKey,
        });
      }),
      { ...baseEnv(), ...stripe.env }
    );

  it("is paid once per idempotency key, also after Stripe has forgotten the key", async () => {
    const first = await pay("invoice-7");
    stripe.forgetKeys();
    expect(await pay("invoice-7")).toEqual(first);
    expect(stripe.transfers).toHaveLength(1);
    await expect(pay("invoice-7", 30)).rejects.toMatchObject({
      reason: expect.stringContaining("already paid $25.00"),
    });
    await pay();
    await pay();
    expect(stripe.transfers).toHaveLength(3);
    expect(stripe.transfers.every((transfer) => transfer.idempotencyKey)).toBe(true);
  });

  it("does not say that another account was paid with the same idempotency key", async () => {
    await pay("invoice-8");
    await expect(pay("invoice-8", 25, "acct_2")).rejects.toMatchObject({
      reason: expect.stringContaining("already paid $25.00 to acct_1"),
    });
    expect(stripe.transfers).toHaveLength(1);
  });

  it("takes whole cents only", async () => {
    for (const amountUsd of [0.004, 10.005]) {
      await expect(pay(undefined, amountUsd)).rejects.toMatchObject({
        reason: expect.stringContaining("whole cents"),
      });
    }
    expect(stripe.state.creates).toBe(0);
  });

  it("says how to check when the answer is lost", async () => {
    stripe.state.mode = "lose_answer";
    const error = await pay().then(
      () => undefined,
      (cause: { reason: string }) => cause
    );
    const id = /idempotency key (\S+),/.exec(error!.reason)?.[1];
    expect(error!.reason).toContain(`transfer group clawql-payout:${id} in Stripe`);
    stripe.state.mode = "ok";
    stripe.forgetKeys();
    expect((await pay(id)).id).toBe("tr_1");
    expect(stripe.transfers).toHaveLength(1);
  });
});

describe("a USDC cash-out", () => {
  const initial = {
    /** Every transaction that the network took, also when it lost it again. */
    sent: [] as string[],
    mined: true,
    /** The network takes the transaction, but the answer is lost. */
    loseAnswer: false,
    /** The RPC server does not answer. */
    down: false,
    chainId: 84_532,
    /** The transaction does not even arrive. */
    loseRequest: false,
    receiptStatus: "0x1",
    head: 0x10,
    finalizedBlock: 0x10,
    finalizedNonce: 0,
    /** Who got how much in USDC, in the logs of every receipt. */
    paidTo: undefined as { to: string; usd: number } | undefined,
    /** Another transaction with the same number, which is mined instead. */
    replacement: undefined as { hash: string; from: string } | undefined,
  };
  let chain = { ...initial };
  let server: Server;
  const hex = (value: number) => `0x${value.toString(16)}`;
  beforeEach(async () => {
    chain = { ...initial, sent: [] };
    const replacementTx = () => ({
      hash: chain.replacement!.hash,
      from: chain.replacement!.from,
      nonce: "0x0",
      blockNumber: "0x10",
      type: "0x2",
    });
    const block = (tag: unknown, withTransactions?: unknown) => ({
      number: hex(tag === "finalized" ? chain.finalizedBlock : chain.head),
      hash: `0x${"1".repeat(64)}`,
      baseFeePerGas: "0x1",
      gasLimit: "0x1c9c380",
      gasUsed: "0x0",
      timestamp: "0x1",
      transactions: withTransactions && chain.replacement ? [replacementTx()] : [],
    });
    const isMined = (hash: unknown) =>
      chain.replacement ? hash === chain.replacement.hash : chain.mined && chain.sent.length > 0;
    const answers: Partial<Record<string, (params: unknown[]) => unknown>> = {
      eth_chainId: () => hex(chain.chainId),
      eth_blockNumber: () => hex(chain.head),
      eth_getBlockByNumber: ([tag, full]) => block(tag, full),
      eth_maxPriorityFeePerGas: () => "0x1",
      eth_estimateGas: () => "0xffff",
      eth_getTransactionCount: ([, tag]) => hex(tag === "finalized" ? chain.finalizedNonce : 0),
      eth_sendRawTransaction: ([raw]) => {
        if (!chain.loseRequest) chain.sent.push(String(raw));
        return `0x${"2".repeat(64)}`;
      },
      eth_getTransactionReceipt: ([hash]) =>
        isMined(hash)
          ? {
              transactionHash: hash,
              status: chain.receiptStatus,
              blockNumber: "0x10",
              blockHash: block("latest").hash,
              logs: chain.paidTo
                ? [
                    {
                      address: USDC_BASE_SEPOLIA,
                      topics: [
                        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                        `0x${"0".repeat(64)}`,
                        `0x${"0".repeat(24)}${chain.paidTo.to.slice(2)}`,
                      ],
                      data: `0x${(chain.paidTo.usd * 1_000_000).toString(16).padStart(64, "0")}`,
                    },
                  ]
                : [],
              gasUsed: "0x1",
              cumulativeGasUsed: "0x1",
              effectiveGasPrice: "0x1",
              transactionIndex: "0x0",
              type: "0x2",
            }
          : null,
      eth_getTransactionByHash: ([hash]) =>
        chain.replacement ? { ...replacementTx(), hash, blockNumber: null } : null,
    };
    server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const call = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      if (chain.down) return req.socket.destroy();
      const answer = answers[call.method];
      const result = answer?.(call.params ?? []);
      if (call.method === "eth_sendRawTransaction" && (chain.loseAnswer || chain.loseRequest)) {
        return req.socket.destroy();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          answer
            ? { jsonrpc: "2.0", id: call.id, result }
            : { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "no such method" } }
        )
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const PRIVATE_KEY = `0x${"ab".repeat(32)}` as const;

  async function stage(more: NodeJS.ProcessEnv = {}) {
    const env = {
      ...baseEnv(),
      CLAWQL_PAYOUTS_ENABLED: "1",
      CLAWQL_PAYOUTS_DRY_RUN: "0",
      CLAWQL_PAYOUTS_USDC_CHAIN_ID: "84532",
      // A made-up key that is only used against the fake chain.
      CLAWQL_PAYOUTS_USDC_PRIVATE_KEY: PRIVATE_KEY,
      CLAWQL_PAYOUTS_USDC_RECEIPT_TIMEOUT_MS: "300",
      CLAWQL_PAYOUTS_USDC_RPC_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ...more,
    };
    const confirm = (staged: { actionId: string; confirmationCode: string }) =>
      compensation(env, (service) =>
        service.confirm({ actionId: staged.actionId, code: staged.confirmationCode })
      );
    await confirm(
      await compensation(env, (service) =>
        service.stageDeposit({ agentId: "agent", amountUsd: 50, asset: "credits" })
      )
    );
    const cashout = await compensation(env, (service) =>
      service.stageCashout({
        agentId: "agent",
        amountUsd: 20,
        source: "credits",
        destination: "usdc",
        usdcWallet: `0x${"3".repeat(40)}`,
      })
    );
    return {
      confirm: () => confirm(cashout),
      credits: async () => (await getAgentAccount("agent", env))?.creditsUsd,
      /** As if an earlier version had staged it. */
      makeOld: async () => {
        const { stepsAreSaved: _new, ...old } = (await loadPendingAction(cashout.actionId, env))!;
        await savePendingAction(old, env);
      },
      settle: (
        outcome: "paid" | "not_paid",
        payoutId = `0x${"9".repeat(64)}`,
        balanceTaken?: boolean
      ) =>
        compensation(env, (service) =>
          service.settle({
            balanceTaken,
            actionId: cashout.actionId,
            outcome,
            payoutId: outcome === "paid" ? payoutId : undefined,
            reason: "looked at the chain",
            operator: "operator:test",
          })
        ),
    };
  }

  it("is sent once when it is confirmed several times at once", async () => {
    const { confirm, credits } = await stage();
    await Promise.all([confirm(), confirm(), confirm()]);
    expect([chain.sent.length, await credits()]).toEqual([1, 30]);
  });

  it("is never sent as another transaction, or credited back, while it is not on the chain", async () => {
    const { confirm, credits } = await stage();
    chain.mined = false;
    for (let i = 0; i < 2; i += 1) {
      await expect(confirm()).rejects.toMatchObject({
        outcomeUnknown: true,
        reason: expect.stringMatching(/transaction 0x[0-9a-f]{64}/),
      });
      // Sending exactly the same transaction again is safe, because the chain takes it once.
      expect([new Set(chain.sent).size, await credits()]).toEqual([1, 30]);
    }
    chain.mined = true;
    const paid = await confirm();
    expect("payout" in paid && paid.payout.status).toBe("paid");
    expect([new Set(chain.sent).size, await credits()]).toEqual([1, 30]);
  });

  it("is found on the chain when the answer was lost", async () => {
    const { confirm, credits } = await stage();
    chain.loseAnswer = true;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    chain.loseAnswer = false;
    await confirm();
    expect(new Set(chain.sent).size).toBe(1);
    expect(await credits()).toBe(30);
  });

  it("gives the money back when another transaction has used its number", async () => {
    const { confirm, credits } = await stage();
    chain.mined = false;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    chain.finalizedNonce = 1;
    await expect(confirm()).rejects.toMatchObject({
      reason: expect.stringContaining("never paid"),
    });
    expect([chain.sent.length, await credits()]).toEqual([1, 50]);
  });

  it("sends exactly the saved transaction when it never reached the network", async () => {
    const { confirm, credits } = await stage();
    chain.loseRequest = true;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    expect([chain.sent.length, await credits()]).toEqual([0, 30]);
    chain.loseRequest = false;
    const paid = await confirm();
    expect("payout" in paid && paid.payout.txHash).toBe(keccak256(chain.sent[0] as `0x${string}`));
    expect([chain.sent.length, await credits()]).toEqual([1, 30]);
  });

  it("sends it again when the network has dropped it", async () => {
    const { confirm, credits } = await stage();
    chain.mined = false;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    const [dropped] = chain.sent.splice(0);
    chain.mined = true;
    await confirm();
    expect([chain.sent, await credits()]).toEqual([[dropped], 30]);
  });

  it("is not paid when another transaction with its number is mined", async () => {
    const { confirm, credits } = await stage();
    chain.replacement = {
      hash: `0x${"7".repeat(64)}`,
      from: privateKeyToAccount(PRIVATE_KEY).address.toLowerCase(),
    };
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    expect(await credits()).toBe(30);
    chain.finalizedNonce = 1;
    await expect(confirm()).rejects.toMatchObject({ notPaid: true });
    expect(await credits()).toBe(50);
  });

  it("gives the money back for a failed transaction only when that is final", async () => {
    const { confirm, credits } = await stage();
    Object.assign(chain, { receiptStatus: "0x0", finalizedBlock: 0xf });
    for (let i = 0; i < 2; i += 1) {
      await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
      expect(await credits()).toBe(30);
    }
    chain.finalizedBlock = 0x10;
    await expect(confirm()).rejects.toMatchObject({ notPaid: true });
    expect(await credits()).toBe(50);
  });

  it("waits for the confirmations also when it is looked up", async () => {
    const { confirm } = await stage({ CLAWQL_PAYOUTS_USDC_CONFIRMATIONS: "3" });
    for (let i = 0; i < 2; i += 1) {
      await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    }
    chain.head = 0x12;
    const paid = await confirm();
    expect("payout" in paid && paid.payout.status).toBe("paid");
    expect(new Set(chain.sent).size).toBe(1);
  });

  it.each([
    ["the chain cannot be asked", { down: true }],
    ["the RPC address is for another chain", { chainId: 8_453 }],
    ["a failed transaction is not final", { mined: true, receiptStatus: "0x0", finalizedBlock: 1 }],
  ])("cannot be settled as not paid while %s", async (_when, problem) => {
    const { confirm, credits, settle } = await stage();
    chain.mined = false;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    const working = { ...chain };
    Object.assign(chain, problem);
    await expect(settle("not_paid")).rejects.toMatchObject({
      reason: expect.stringContaining("not certain that this was not paid"),
    });
    expect(await credits()).toBe(30);
    // The payment that was waiting goes through after all.
    Object.assign(chain, working, { mined: true });
    await confirm();
    expect([new Set(chain.sent).size, await credits()]).toEqual([1, 30]);
  });

  it("cannot be settled as paid with another transaction, or when the chain says no", async () => {
    const { confirm, credits, settle } = await stage();
    chain.mined = false;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    const own = keccak256(chain.sent[0] as `0x${string}`);
    await expect(settle("paid", own)).rejects.toMatchObject({
      reason: expect.stringContaining("not confirmed yet"),
    });
    chain.down = true;
    await expect(settle("paid")).rejects.toMatchObject({
      reason: expect.stringContaining(`was sent as transaction ${own}`),
    });
    Object.assign(chain, { down: false, finalizedNonce: 1 });
    await expect(settle("paid", own)).rejects.toMatchObject({
      reason: expect.stringContaining("was not paid"),
    });
    await expect(confirm()).rejects.toMatchObject({ notPaid: true });
    expect(await credits()).toBe(50);
  });

  it("of an earlier version is only paid by a transaction with its wallet and amount", async () => {
    const { settle, credits, makeOld } = await stage();
    await makeOld();
    chain.sent.push("0xold");
    const wallet = `0x${"3".repeat(40)}`;
    for (const paidTo of [
      undefined,
      { to: `0x${"4".repeat(40)}`, usd: 20 },
      { to: wallet, usd: 19 },
    ]) {
      chain.paidTo = paidTo;
      await expect(settle("paid", undefined, false)).rejects.toMatchObject({
        reason: expect.stringContaining(`did not send $20.00 in USDC to ${wallet}`),
      });
    }
    expect(await credits()).toBe(50);
    chain.paidTo = { to: wallet, usd: 20 };
    await settle("paid", undefined, false);
    expect(await credits()).toBe(30);
  });

  it("cannot be settled as not paid while the transaction can still go through", async () => {
    const { confirm, credits, settle } = await stage();
    chain.mined = false;
    await expect(confirm()).rejects.toMatchObject({ outcomeUnknown: true });
    await expect(settle("not_paid")).rejects.toMatchObject({
      reason: expect.stringMatching(/can still go through.*number 0 from 0x/),
    });
    expect(await credits()).toBe(30);
    chain.mined = true;
    await expect(settle("not_paid")).rejects.toMatchObject({
      reason: expect.stringContaining("was paid"),
    });
    await confirm();
    expect(await credits()).toBe(30);
  });
});
