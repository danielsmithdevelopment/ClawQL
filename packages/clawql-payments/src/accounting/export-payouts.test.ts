/** The accounting export has one expense row per payout, in every format. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCompensationCashoutCompletedEntry,
  buildCompensationCashoutFailedEntry,
  buildCompensationCashoutStagedEntry,
  buildCompensationDepositStagedEntry,
  buildPayoutFailedEntry,
  buildPayoutInitiatedEntry,
  buildPayoutPaidEntry,
  type PaymentWormEntry,
} from "../audit/events.js";
import { appendPaymentWormEntry, resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { AgentCompensationService } from "../compensation/agent-compensation-service.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import { processStripeWebhookEvent } from "../stripe/webhook.js";
import { buildAccountingExport, serializeAccountingExport } from "./export.js";
import type { AccountingExportFormat } from "./types.js";

let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  env = {
    ...process.env,
    CLAWQL_HOME: await mkdtemp(join(tmpdir(), "export-payouts-")),
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
  };
  resetPaymentsEffectRuntimeForTests();
  await resetPaymentAuditStoreForTests(env);
});
afterEach(async () => {
  await resetPaymentAuditStoreForTests(env);
  resetPaymentsEffectRuntimeForTests();
  await rm(env.CLAWQL_HOME!, { recursive: true, force: true });
});

const TODAY = new Date().toISOString().slice(0, 10);
const YEAR = TODAY.slice(0, 4);
const write = async (entries: readonly PaymentWormEntry[], ts?: string) => {
  for (const entry of entries) await appendPaymentWormEntry(ts ? { ...entry, ts } : entry, env);
};
const book = (from = "2000-01-01", to = "2100-12-31", format: AccountingExportFormat = "json") =>
  buildAccountingExport({ from, to, format, env });
const rowsOf = async (from?: string, to?: string) =>
  (await book(from, to)).rows.map((row) => [
    row.eventKind,
    row.direction,
    row.amount,
    row.currency,
    row.counterpartyId,
  ]);

/** The entries that a cash-out writes itself, in this order. */
function cashout(payoutId: string, destination: "bank" | "usdc", amountUsd = 20) {
  const about = { tenantId: "acme", actionId: `action-${payoutId}`, agentId: "agent", amountUsd };
  const payout = {
    tenantId: "acme",
    payoutId,
    amountUsd,
    destination,
    creatorId: "agent",
    correlationId: about.actionId,
  };
  return [
    buildCompensationCashoutStagedEntry({ ...about, destination }),
    buildPayoutInitiatedEntry(payout),
    ...(destination === "usdc" ? [buildPayoutPaidEntry(payout)] : []),
    buildCompensationCashoutCompletedEntry({ ...about, payoutId, destination }),
  ];
}

const creatorPayout = (payoutId: string, destination: "bank" | "usdc") =>
  buildPayoutInitiatedEntry({
    tenantId: "acme",
    payoutId,
    amountUsd: 7,
    destination,
    creatorId: "creator",
    correlationId: payoutId,
  });

/** What Stripe tells us, handled by the real webhook code. */
let events = 0;
const fromStripe = (type: string, object: { id: string } & Record<string, unknown>) =>
  processStripeWebhookEvent(
    {
      id: `evt_${(events += 1)}`,
      type,
      created: 1,
      data: { object: { metadata: { clawql_payout: "1", clawql_tenant: "acme" }, ...object } },
    } as never,
    { env }
  );

describe("one expense row per payout", () => {
  it("books bank, USDC and direct creator payouts once, in all four formats", async () => {
    await write([...cashout("tr_1", "bank"), ...cashout("0xaa", "usdc", 30)]);
    await write([creatorPayout("tr_2", "bank"), creatorPayout("0xbb", "usdc")]);
    await write([creatorPayout("tr_3", "bank")]);
    await write([
      buildPayoutPaidEntry({
        tenantId: "acme",
        payoutId: "0xbb",
        amountUsd: 7,
        destination: "usdc",
        creatorId: "creator",
        correlationId: "0xbb",
      }),
    ]);
    await fromStripe("transfer.created", { id: "tr_1", amount: 2_000 });
    await fromStripe("transfer.created", { id: "tr_2", amount: 700 });

    const expected = [
      [
        "COMPENSATION_CASHOUT_COMPLETED",
        "agent_compensation",
        "20",
        "USD",
        "agent",
        "tr_1",
        "6100",
      ],
      [
        "COMPENSATION_CASHOUT_COMPLETED",
        "agent_compensation",
        "30",
        "USD",
        "agent",
        "0xaa",
        "6100",
      ],
      ["PAYOUT_PAID", "creator_payout", "7", "USD", "creator", "tr_2", "6000"],
      ["PAYOUT_PAID", "creator_payout", "7", "USDC", "creator", "0xbb", "6000"],
      ["PAYOUT_INITIATED", "creator_payout", "7", "USD", "creator", "tr_3", "6000"],
    ];
    const serialize = async (format: AccountingExportFormat) =>
      serializeAccountingExport(await book(undefined, undefined, format), format);
    const sorted = (rows: string[][]) => rows.map((row) => row.join(" ")).sort();
    const lines = async (format: AccountingExportFormat) =>
      (await serialize(format))
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.split(","));

    const { rows } = JSON.parse(await serialize("json")) as {
      rows: Record<string, string | number>[];
    };
    expect(
      sorted(
        rows.map((row) =>
          [
            "eventKind",
            "category",
            "amount",
            "currency",
            "counterpartyId",
            "resource",
            "glCode",
          ].map((field) => String(row[field]))
        )
      )
    ).toEqual(sorted(expected));
    expect(
      sorted((await lines("csv")).map((c) => [c[1]!, c[2]!, c[5]!, c[6]!, c[8]!, c[12]!, c[13]!]))
    ).toEqual(sorted(expected));
    // Date, Description, Amount, Account, Currency
    expect(sorted((await lines("qb-csv")).map((c) => [c[1]!, c[2]!, c[3]!, c[4]!]))).toEqual(
      sorted(
        expected.map(([kind, category, amount, currency, , , account]) => [
          `${kind} ${category}`,
          (-Number(amount)).toFixed(2),
          account!,
          currency!,
        ])
      )
    );
    // Date, Amount, Payee, Description, Reference, AccountCode
    expect(
      sorted((await lines("xero-csv")).map((c) => [c[1]!, c[2]!, c[3]!.split(" ")[0]!, c.at(-1)!]))
    ).toEqual(
      sorted(
        expected.map(([kind, , amount, , payee, , account]) => [
          (-Number(amount)).toFixed(2),
          payee!,
          kind!,
          account!,
        ])
      )
    );
  });

  it("books a payout when it was sent, whenever it is confirmed or exported", async () => {
    await write([creatorPayout("tr_1", "bank")], `${Number(YEAR) - 1}-12-31T23:30:00.000Z`);
    const december = [`${Number(YEAR) - 1}-12-01`, `${Number(YEAR) - 1}-12-31`] as const;
    const thisYear = [`${YEAR}-01-01`, `${YEAR}-12-31`] as const;
    expect(await rowsOf(...december)).toEqual([
      ["PAYOUT_INITIATED", "outflow", 7, "USD", "creator"],
    ]);
    // December is in the books when Stripe confirms the payout. It must not be booked again.
    await fromStripe("transfer.created", { id: "tr_1", amount: 700 });
    expect(await rowsOf(...thisYear)).toEqual([]);
    expect(await rowsOf(...december)).toEqual([["PAYOUT_PAID", "outflow", 7, "USD", "creator"]]);
  });

  it("books what was reversed as money back, in the period of the reversal", async () => {
    await write(cashout("tr_1", "bank"), `${Number(YEAR) - 1}-12-31T12:00:00.000Z`);
    await fromStripe("transfer.reversed", { id: "tr_1", amount: 2_000, amount_reversed: 500 });
    expect(await rowsOf(`${Number(YEAR) - 1}-01-01`, `${Number(YEAR) - 1}-12-31`)).toEqual([
      ["COMPENSATION_CASHOUT_COMPLETED", "outflow", 20, "USD", "agent"],
    ]);
    const thisYear = [`${YEAR}-01-01`, `${YEAR}-12-31`] as const;
    const back = (amount: number) => ["PAYOUT_FAILED", "inflow", amount, "USD", "agent"];
    expect(await rowsOf(...thisYear)).toEqual([back(5)]);
    // Stripe says how much was reversed in total, and can say it more than once.
    await fromStripe("transfer.reversed", {
      id: "tr_1",
      amount: 2_000,
      amount_reversed: 2_000,
      reversed: true,
    });
    await fromStripe("transfer.updated", {
      id: "tr_1",
      amount: 2_000,
      amount_reversed: 2_000,
      reversed: true,
    });
    expect(await rowsOf(...thisYear)).toEqual([back(5), back(15)]);
    const [row] = (await book(...thisYear)).rows;
    expect([row!.category, row!.glCode]).toEqual(["agent_compensation", "6100"]);
    const quickBooks = serializeAccountingExport(
      await book(undefined, undefined, "qb-csv"),
      "qb-csv"
    );
    expect(quickBooks.match(/,-?\d+\.\d\d,6100/g)).toEqual([
      ",-20.00,6100",
      ",5.00,6100",
      ",15.00,6100",
    ]);
  });

  it("assumes a full reversal when an older entry does not say how much", async () => {
    await write([
      ...cashout("tr_1", "bank"),
      buildPayoutFailedEntry({ tenantId: "acme", payoutId: "tr_1", reason: "transfer.reversed" }),
    ]);
    const { rows } = await book();
    expect(rows.map((row) => [row.direction, row.amount])).toEqual([
      ["outflow", 20],
      ["inflow", 20],
    ]);
    expect(rows[1]!.summary).toContain("full amount is assumed");
  });

  it("has no row when no money left", async () => {
    const about = { tenantId: "acme", actionId: "a", agentId: "agent", amountUsd: 20 };
    await write([
      buildCompensationDepositStagedEntry({ ...about, asset: "credits" }),
      buildCompensationCashoutStagedEntry({ ...about, destination: "bank" }),
      buildPayoutFailedEntry({ tenantId: "acme", reason: "Insufficient funds" }),
      buildCompensationCashoutFailedEntry({ ...about, failureReason: "Insufficient funds" }),
    ]);
    // Stripe moves its balance to the owner's own bank account.
    await fromStripe("payout.paid", { id: "po_1", amount: 9_900, metadata: {} });
    await fromStripe("payout.failed", { id: "po_1", amount: 9_900, metadata: {} });
    expect(await rowsOf()).toEqual([]);
  });

  it("has no expense row for a dry run", async () => {
    Object.assign(env, {
      CLAWQL_COMPENSATION_ENABLED: "1",
      CLAWQL_COMPENSATION_DIRECT: "1",
      CLAWQL_PAYOUTS_ENABLED: "1",
      CLAWQL_PAYOUTS_DRY_RUN: "1",
    });
    resetPaymentsEffectRuntimeForTests();
    await runPaymentsEffect(
      Effect.gen(function* () {
        const service = yield* AgentCompensationService;
        yield* service.depositDirect({ agentId: "agent", amountUsd: 50, asset: "credits" });
        for (const destination of ["bank", "usdc"] as const) {
          const staged = yield* service.stageCashout({
            agentId: "agent",
            amountUsd: 20,
            destination,
            connectAccountId: "acct_1",
            usdcWallet: `0x${"3".repeat(40)}`,
          });
          yield* service.confirm({ actionId: staged.actionId, code: staged.confirmationCode });
        }
      }),
      env
    );
    expect((await rowsOf()).filter(([, direction]) => direction === "outflow")).toEqual([]);
  });
});
