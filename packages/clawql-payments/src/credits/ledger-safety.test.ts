/**
 * Credits ledger safety: transfer ids, history scan cost, started-transfer recovery.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  damageState,
  listState,
  readState,
  readStateText,
  removeState,
  seedState,
} from "../../../../scripts/testing/postgres-state/state-store.mjs";
import {
  resolveCreditsBalancesDir,
  resolveCreditsHistoryDir,
  resolveCreditsTransfersDir,
} from "../config/paths.js";
import {
  appendCreditEntry,
  crashCreditsLedgerAfterWriteForTests,
  creditsHistoryRowReadCountForTests,
  creditsTransferRecordReadCountForTests,
  finishStartedCreditTransfers,
  getCreditAccount,
  getCreditHistory,
  holdCredits,
  resetCreditsHistoryRowReadCountForTests,
  resetCreditsTransferRecordReadCountForTests,
  settleTopupByPaymentIntent,
  transferCredits,
} from "./ledger.js";

describe("credits ledger safety", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    crashCreditsLedgerAfterWriteForTests(null);
    resetCreditsHistoryRowReadCountForTests();
    resetCreditsTransferRecordReadCountForTests();
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function tempEnv(): Promise<NodeJS.ProcessEnv> {
    const dir = await mkdtemp(join(tmpdir(), "clawql-ledger-safe-"));
    dirs.push(dir);
    return { ...process.env, CLAWQL_HOME: dir };
  }

  it("pays the same member from two orgs that share a period grant key", async () => {
    const env = await tempEnv();
    await appendCreditEntry(
      { tenantId: "org:a:pool", kind: "topup_settled", deltaCents: 1000 },
      env
    );
    await appendCreditEntry(
      { tenantId: "org:b:pool", kind: "topup_settled", deltaCents: 1000 },
      env
    );
    const key = "period-2026-12-25:grant:member1";

    const first = await transferCredits(
      {
        fromTenantId: "org:a:pool",
        toTenantId: "member1",
        amountCents: 250,
        idempotencyKey: key,
      },
      env
    );
    const second = await transferCredits(
      {
        fromTenantId: "org:b:pool",
        toTenantId: "member1",
        amountCents: 250,
        idempotencyKey: key,
      },
      env
    );

    expect(first.transferId).not.toBe(second.transferId);
    expect(first.alreadyExisted).toBe(false);
    expect(second.alreadyExisted).toBe(false);
    expect((await getCreditAccount("org:a:pool", env)).balanceCents).toBe(750);
    expect((await getCreditAccount("org:b:pool", env)).balanceCents).toBe(750);
    expect((await getCreditAccount("member1", env)).balanceCents).toBe(500);
  });

  it("refuses a saved transfer record that does not match the request", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "from", kind: "topup_settled", deltaCents: 1000 }, env);
    const first = await transferCredits(
      { fromTenantId: "from", toTenantId: "to", amountCents: 200, idempotencyKey: "same-key" },
      env
    );
    expect(first.alreadyExisted).toBe(false);

    await expect(
      transferCredits(
        { fromTenantId: "from", toTenantId: "to", amountCents: 300, idempotencyKey: "same-key" },
        env
      )
    ).rejects.toThrow(/does not match this request/i);

    expect((await getCreditAccount("from", env)).balanceCents).toBe(800);
    expect((await getCreditAccount("to", env)).balanceCents).toBe(200);
  });

  it("does not scan 10,000 history rows on a balance read or a repeat charge", async () => {
    const env = await tempEnv();
    const tenantId = "bulk";
    const historyDir = join(resolveCreditsHistoryDir(env), tenantId);
    const balancesDir = resolveCreditsBalancesDir(env);

    const historyIds: string[] = [];
    const repeatMarks: Array<{ id: string; kind: string }> = [];
    const batch = 250;
    for (let start = 0; start < 10_000; start += batch) {
      const writes: Promise<void>[] = [];
      for (let i = start; i < Math.min(start + batch, 10_000); i++) {
        const id = `cred_hist_${i}`;
        historyIds.push(id);
        repeatMarks.push({ id, kind: "debit" });
        writes.push(
          seedState(
            join(historyDir, `${id}.json`),
            {
              id,
              ts: "2026-01-01T00:00:00.000Z",
              tenantId,
              kind: "debit",
              deltaCents: -1,
              balanceAfterCents: 20_000 - i,
            },
            env
          )
        );
      }
      await Promise.all(writes);
    }

    await seedState(
      join(balancesDir, `${tenantId}.json`),
      {
        tenantId,
        balanceCents: 10_000,
        updatedAt: "2026-01-01T00:00:00.000Z",
        grants: [
          {
            id: "grant_bulk",
            source: "topup",
            balanceCents: 10_000,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        holds: [],
        historyIds,
        pendingHistory: [],
        repeatMarks,
      },
      env
    );

    resetCreditsHistoryRowReadCountForTests();
    const balanceStarted = performance.now();
    const balance = await getCreditAccount(tenantId, env);
    const balanceMs = performance.now() - balanceStarted;
    const balanceReads = creditsHistoryRowReadCountForTests();
    expect(balance.balanceCents).toBe(10_000);
    expect(balanceReads).toBe(0);

    await holdCredits({ tenantId, amountCents: 100, idempotencyKey: "charge-once" }, env);

    resetCreditsHistoryRowReadCountForTests();
    const repeatStarted = performance.now();
    const repeat = await holdCredits(
      { tenantId, amountCents: 100, idempotencyKey: "charge-once" },
      env
    );
    const repeatMs = performance.now() - repeatStarted;
    const repeatReads = creditsHistoryRowReadCountForTests();
    expect(repeat.alreadyExisted).toBe(true);
    expect(repeatReads).toBeLessThan(10);
    expect((await getCreditAccount(tenantId, env)).balanceCents).toBe(9_900);

    resetCreditsHistoryRowReadCountForTests();
    const historyStarted = performance.now();
    const history = await getCreditHistory(tenantId, env);
    const historyMs = performance.now() - historyStarted;
    const historyReads = creditsHistoryRowReadCountForTests();
    expect(history.entries.length).toBeGreaterThanOrEqual(10_000);
    expect(historyReads).toBeGreaterThanOrEqual(10_000);

    // Printed so the run log carries the 10,000-row measurement.
    console.log(
      JSON.stringify({
        rows: 10_000,
        balanceMs: Number(balanceMs.toFixed(2)),
        balanceHistoryReads: balanceReads,
        repeatChargeMs: Number(repeatMs.toFixed(2)),
        repeatChargeHistoryReads: repeatReads,
        historyScreenMs: Number(historyMs.toFixed(2)),
        historyScreenReads: historyReads,
      })
    );
  }, 60_000);

  it("finishes a started transfer without the original caller, and a second run is a no-op", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "from", kind: "topup_settled", deltaCents: 1000 }, env);
    crashCreditsLedgerAfterWriteForTests("sender");
    await expect(
      transferCredits(
        { fromTenantId: "from", toTenantId: "to", amountCents: 300, idempotencyKey: "recover-me" },
        env
      )
    ).rejects.toThrow(/crash after sender/);

    expect((await getCreditAccount("from", env)).balanceCents).toBe(700);
    expect((await getCreditAccount("to", env)).balanceCents).toBe(0);

    const first = await finishStartedCreditTransfers(env);
    expect(first.finished).toBe(1);
    expect(first.failed).toEqual([]);
    expect((await getCreditAccount("from", env)).balanceCents).toBe(700);
    expect((await getCreditAccount("to", env)).balanceCents).toBe(300);

    const second = await finishStartedCreditTransfers(env);
    expect(second.finished).toBe(0);
    expect((await getCreditAccount("from", env)).balanceCents).toBe(700);
    expect((await getCreditAccount("to", env)).balanceCents).toBe(300);

    const transferDir = resolveCreditsTransfersDir(env);
    const names = (await listState(transferDir, env)).filter((name) => name !== "_started.json");
    const raw = await readStateText(join(transferDir, names[0]!), env);
    expect(raw).toContain('"state": "done"');
    expect((await getCreditHistory("to", env)).entries.some((e) => e.kind === "transfer_in")).toBe(
      true
    );
  });

  it("treats a mark as a repeat when the history row is gone", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "payer", kind: "topup_settled", deltaCents: 1000 }, env);
    await settleTopupByPaymentIntent(
      { tenantId: "payer", paymentIntentId: "pi_missing_hist", amountCents: 5000 },
      env
    );
    expect((await getCreditAccount("payer", env)).balanceCents).toBe(6000);

    await appendCreditEntry(
      {
        tenantId: "payer",
        kind: "debit",
        deltaCents: -100,
        idempotencyKey: "debit-once",
      },
      env
    );
    await holdCredits({ tenantId: "payer", amountCents: 50, idempotencyKey: "hold-once" }, env);
    expect((await getCreditAccount("payer", env)).balanceCents).toBe(5850);

    const payerHistory = join(resolveCreditsHistoryDir(env), "payer");
    const removed = await Promise.all(
      (await listState(payerHistory, env)).map((name) => removeState(join(payerHistory, name), env))
    );
    expect(removed.length).toBeGreaterThan(0);
    expect(removed.every(Boolean)).toBe(true);

    const settleAgain = await settleTopupByPaymentIntent(
      { tenantId: "payer", paymentIntentId: "pi_missing_hist", amountCents: 5000 },
      env
    );
    expect(settleAgain.alreadySettled).toBe(true);
    expect((await getCreditAccount("payer", env)).balanceCents).toBe(5850);

    await appendCreditEntry(
      {
        tenantId: "payer",
        kind: "debit",
        deltaCents: -100,
        idempotencyKey: "debit-once",
      },
      env
    );
    const holdAgain = await holdCredits(
      { tenantId: "payer", amountCents: 50, idempotencyKey: "hold-once" },
      env
    );
    expect(holdAgain.alreadyExisted).toBe(true);
    expect((await getCreditAccount("payer", env)).balanceCents).toBe(5850);
  });

  it("keeps marks only for repeatable entries and leaves history ids off the balance", async () => {
    const env = await tempEnv();
    const tenantId = "compact";
    await appendCreditEntry({ tenantId, kind: "topup_settled", deltaCents: 10_000 }, env);
    for (let i = 0; i < 2_000; i++) {
      await appendCreditEntry({ tenantId, kind: "debit", deltaCents: -1 }, env);
    }
    await holdCredits({ tenantId, amountCents: 10, idempotencyKey: "keep-mark" }, env);

    const raw = await readStateText(join(resolveCreditsBalancesDir(env), `${tenantId}.json`), env);
    const parsed = JSON.parse(raw) as {
      historyIds?: unknown;
      repeatMarks?: Array<{
        idempotencyKey?: string;
        paymentIntentId?: string;
        holdId?: string;
        transferId?: string;
      }>;
      pendingHistory?: unknown[];
    };
    expect(parsed.historyIds).toBeUndefined();
    expect(raw).not.toContain("historyIds");
    expect(parsed.pendingHistory ?? []).toEqual([]);
    const marks = parsed.repeatMarks ?? [];
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.length).toBeLessThan(10);
    expect(
      marks.every(
        (mark) => mark.idempotencyKey || mark.paymentIntentId || mark.holdId || mark.transferId
      )
    ).toBe(true);
    expect(raw.length).toBeLessThan(8_192);

    console.log(
      JSON.stringify({
        entries: 2_002,
        balanceBytes: raw.length,
        repeatMarks: marks.length,
      })
    );

    const history = await getCreditHistory(tenantId, env);
    expect(history.entries.length).toBe(2_002);
    expect((await getCreditAccount(tenantId, env)).balanceCents).toBe(7_990);
  }, 60_000);

  it("recovers started transfers from the short list without reading finished ones", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "from", kind: "topup_settled", deltaCents: 5_000 }, env);
    for (let i = 0; i < 5; i++) {
      await transferCredits(
        {
          fromTenantId: "from",
          toTenantId: "to",
          amountCents: 100,
          idempotencyKey: `done-${i}`,
        },
        env
      );
    }

    const transferDir = resolveCreditsTransfersDir(env);
    const startedList = await readState<{ transferIds: string[] }>(
      join(transferDir, "_started.json"),
      env
    );
    expect(startedList.transferIds).toEqual([]);

    const names = await listState(transferDir, env);
    for (const name of names) {
      if (name === "_started.json") continue;
      await damageState(join(transferDir, name), env);
    }

    crashCreditsLedgerAfterWriteForTests("sender");
    await expect(
      transferCredits(
        {
          fromTenantId: "from",
          toTenantId: "to",
          amountCents: 300,
          idempotencyKey: "recover-list",
        },
        env
      )
    ).rejects.toThrow(/crash after sender/);

    const afterCrash = await readState<{ transferIds: string[] }>(
      join(transferDir, "_started.json"),
      env
    );
    expect(afterCrash.transferIds).toHaveLength(1);

    resetCreditsTransferRecordReadCountForTests();
    const recovered = await finishStartedCreditTransfers(env);
    const reads = creditsTransferRecordReadCountForTests();
    expect(recovered.finished).toBe(1);
    expect(recovered.failed).toEqual([]);
    expect(reads).toBeLessThan(5);
    expect((await getCreditAccount("from", env)).balanceCents).toBe(4_200);
    expect((await getCreditAccount("to", env)).balanceCents).toBe(800);

    const afterDone = await readState<{ transferIds: string[] }>(
      join(transferDir, "_started.json"),
      env
    );
    expect(afterDone.transferIds).toEqual([]);

    resetCreditsTransferRecordReadCountForTests();
    const second = await finishStartedCreditTransfers(env);
    expect(second.finished).toBe(0);
    expect(creditsTransferRecordReadCountForTests()).toBe(0);
  });
});
