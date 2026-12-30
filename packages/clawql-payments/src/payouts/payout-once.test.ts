/** Payouts against a fake Stripe and a fake chain. No real key and no real network. */
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentAccount } from "../compensation/accounts.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import { compensation } from "../testing/compensation-once-cases.js";
import { startFakeStripe, type FakeStripe } from "../testing/fake-stripe-server.js";
import { PayoutService } from "./payout-service.js";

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
  CLAWQL_STATE_DATABASE_URL: undefined,
  CLAWQL_COMPENSATION_ENABLED: "1",
  CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
});

describe("a payout without a staged action", () => {
  let stripe: FakeStripe;
  beforeEach(async () => {
    stripe = await startFakeStripe();
  });
  afterEach(() => stripe.close());

  const pay = (idempotencyKey?: string, amountUsd = 25) =>
    runPaymentsEffect(
      Effect.gen(function* () {
        const payouts = yield* PayoutService;
        return yield* payouts.createPayout({
          amountUsd,
          destination: "bank",
          connectAccountId: "acct_1",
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
  const chain = {
    server: undefined as Server | undefined,
    sent: [] as string[],
    mined: true,
    loseAnswer: false,
    finalizedNonce: 0,
  };
  beforeEach(async () => {
    Object.assign(chain, { sent: [], mined: true, loseAnswer: false, finalizedNonce: 0 });
    const block = {
      number: "0x10",
      hash: `0x${"1".repeat(64)}`,
      baseFeePerGas: "0x1",
      gasLimit: "0x1c9c380",
      gasUsed: "0x0",
      timestamp: "0x1",
      transactions: [],
    };
    const answers: Partial<Record<string, (params: unknown[]) => unknown>> = {
      eth_chainId: () => "0x14a34",
      eth_blockNumber: () => "0x10",
      eth_getBlockByNumber: () => block,
      eth_maxPriorityFeePerGas: () => "0x1",
      eth_estimateGas: () => "0xffff",
      eth_getTransactionCount: ([, tag]) =>
        `0x${(tag === "finalized" ? chain.finalizedNonce : 0).toString(16)}`,
      eth_sendRawTransaction: ([raw]) => {
        chain.sent.push(String(raw));
        return `0x${"2".repeat(64)}`;
      },
      eth_getTransactionReceipt: ([hash]) =>
        chain.mined && chain.sent.length > 0
          ? {
              transactionHash: hash,
              status: "0x1",
              blockNumber: "0x10",
              blockHash: block.hash,
              logs: [],
              gasUsed: "0x1",
              cumulativeGasUsed: "0x1",
              effectiveGasPrice: "0x1",
              transactionIndex: "0x0",
              type: "0x2",
            }
          : null,
      eth_getTransactionByHash: () => null,
    };
    chain.server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const call = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      const answer = answers[call.method];
      const result = answer?.(call.params ?? []);
      if (call.method === "eth_sendRawTransaction" && chain.loseAnswer) return req.socket.destroy();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          answer
            ? { jsonrpc: "2.0", id: call.id, result }
            : { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "no such method" } }
        )
      );
    });
    chain.server.listen(0, "127.0.0.1");
    await once(chain.server, "listening");
  });
  afterEach(async () => {
    chain.server!.closeAllConnections();
    await new Promise((resolve) => chain.server!.close(resolve));
  });

  async function stage() {
    const env = {
      ...baseEnv(),
      CLAWQL_PAYOUTS_ENABLED: "1",
      CLAWQL_PAYOUTS_DRY_RUN: "0",
      CLAWQL_PAYOUTS_USDC_CHAIN_ID: "84532",
      // A made-up key that is only used against the fake chain.
      CLAWQL_PAYOUTS_USDC_PRIVATE_KEY: `0x${"ab".repeat(32)}`,
      CLAWQL_PAYOUTS_USDC_RECEIPT_TIMEOUT_MS: "300",
      CLAWQL_PAYOUTS_USDC_RPC_URL: `http://127.0.0.1:${(chain.server!.address() as AddressInfo).port}`,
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
    };
  }

  it("is sent once when it is confirmed several times at once", async () => {
    const { confirm, credits } = await stage();
    await Promise.all([confirm(), confirm(), confirm()]);
    expect([chain.sent.length, await credits()]).toEqual([1, 30]);
  });

  it("is not sent again or credited back while it is not on the chain yet", async () => {
    const { confirm, credits } = await stage();
    chain.mined = false;
    for (let i = 0; i < 2; i += 1) {
      await expect(confirm()).rejects.toMatchObject({
        outcomeUnknown: true,
        reason: expect.stringMatching(/transaction 0x[0-9a-f]{64}/),
      });
      expect([chain.sent.length, await credits()]).toEqual([1, 30]);
    }
    chain.mined = true;
    const paid = await confirm();
    expect("payout" in paid && paid.payout.status).toBe("paid");
    expect([chain.sent.length, await credits()]).toEqual([1, 30]);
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
});
