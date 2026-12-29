/**
 * Credits ledger durable IO: atomic writes + fail-closed corrupt reads.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  damageState,
  readState,
  readStateText,
  seedState,
  stateRevision,
} from "../../../../scripts/testing/postgres-state/state-store.mjs";
import {
  appendCreditEntry,
  crashCreditsLedgerAfterWriteForTests,
  deleteCreditAccount,
  getCreditAccount,
  getCreditHistory,
  resolveCreditsLedgerPath,
  settleTopupByPaymentIntent,
  transferCredits,
} from "./ledger.js";
import { resolveCreditsBalancesDir, resolveCreditsHistoryDir } from "../config/paths.js";

describe("credits ledger atomic IO", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function tempEnv(): Promise<NodeJS.ProcessEnv> {
    const dir = await mkdtemp(join(tmpdir(), "clawql-ledger-"));
    dirs.push(dir);
    return { ...process.env, CLAWQL_HOME: dir };
  }

  function balancePath(env: NodeJS.ProcessEnv, tenantId: string): string {
    return join(resolveCreditsBalancesDir(env), `${tenantId}.json`);
  }

  it("persists grants via atomic write and reloads them", async () => {
    const env = await tempEnv();
    await appendCreditEntry(
      {
        tenantId: "t1",
        kind: "topup_settled",
        deltaCents: 500,
        note: "test topup",
      },
      env
    );
    const account = await getCreditAccount("t1", env);
    expect(account.balanceCents).toBe(500);
    const historyAccount = await getCreditHistory("t1", env);
    expect(historyAccount.entries).toHaveLength(1);
    const raw = await readStateText(balancePath(env, "t1"), env);
    expect(raw).toContain("t1");
    expect(raw).not.toContain('"entries"');
    expect(raw).not.toContain("historyIds");
    expect(raw.trimEnd().endsWith("}")).toBe(true);
    const entryId = historyAccount.entries[0]?.id ?? "";
    const history = await readStateText(
      join(resolveCreditsHistoryDir(env), "t1", `${entryId}.json`),
      env
    );
    expect(history).toContain("test topup");
  });

  it("fails closed on a corrupt tenant balance", async () => {
    const env = await tempEnv();
    await appendCreditEntry(
      {
        tenantId: "t-keep",
        kind: "topup_settled",
        deltaCents: 1000,
      },
      env
    );
    const path = balancePath(env, "t-keep");
    await damageState(path, env);
    const damaged = await stateRevision(path, env);

    await expect(getCreditAccount("t-keep", env)).rejects.toThrow(/corrupt/i);

    await expect(
      appendCreditEntry(
        {
          tenantId: "t-keep",
          kind: "topup_settled",
          deltaCents: 1,
        },
        env
      )
    ).rejects.toThrow(/corrupt/i);

    expect(await stateRevision(path, env)).toBe(damaged);
    await appendCreditEntry(
      {
        tenantId: "t-new",
        kind: "topup_settled",
        deltaCents: 1,
      },
      env
    );
    expect((await getCreditAccount("t-new", env)).balanceCents).toBe(1);
  });

  it("reads a legacy shared ledger and then stores that tenant alone", async () => {
    const env = await tempEnv();
    await seedState(
      resolveCreditsLedgerPath(env),
      {
        accounts: {
          legacy: {
            tenantId: "legacy",
            balanceCents: 250,
            updatedAt: "2026-01-01T00:00:00.000Z",
            grants: [
              {
                id: "grant_legacy",
                source: "topup",
                balanceCents: 250,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            holds: [],
            entries: [],
          },
        },
      },
      env
    );
    expect((await getCreditAccount("legacy", env)).balanceCents).toBe(250);
    await expect(readStateText(balancePath(env, "legacy"), env)).rejects.toThrow(
      /ENOENT|no state row/
    );
    await appendCreditEntry({ tenantId: "legacy", kind: "debit", deltaCents: -50 }, env);
    expect((await getCreditAccount("legacy", env)).balanceCents).toBe(200);
    const shared = await readState<{
      accounts: Record<string, unknown>;
    }>(resolveCreditsLedgerPath(env), env);
    expect(shared.accounts.legacy).toBeUndefined();
    await deleteCreditAccount("legacy", env);
    expect((await getCreditAccount("legacy", env)).balanceCents).toBe(0);
    expect((await getCreditHistory("legacy", env)).entries).toEqual([]);
  });

  it("keeps a paid top-up after a crash before history is written", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "payer", kind: "topup_settled", deltaCents: 1000 }, env);
    crashCreditsLedgerAfterWriteForTests("balance");
    await expect(
      settleTopupByPaymentIntent(
        { tenantId: "payer", paymentIntentId: "pi_50", amountCents: 5000 },
        env
      )
    ).rejects.toThrow(/crash after balance/);
    const retry = await settleTopupByPaymentIntent(
      { tenantId: "payer", paymentIntentId: "pi_50", amountCents: 5000 },
      env
    );
    expect(retry.alreadySettled).toBe(true);
    expect((await getCreditAccount("payer", env)).balanceCents).toBe(6000);
  });

  it("finishes a transfer after a crash without charging the sender twice", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "from", kind: "topup_settled", deltaCents: 1000 }, env);
    crashCreditsLedgerAfterWriteForTests("sender");
    await expect(
      transferCredits(
        { fromTenantId: "from", toTenantId: "to", amountCents: 300, idempotencyKey: "once" },
        env
      )
    ).rejects.toThrow(/crash after sender/);
    await transferCredits(
      { fromTenantId: "from", toTenantId: "to", amountCents: 300, idempotencyKey: "once" },
      env
    );
    expect((await getCreditAccount("from", env)).balanceCents).toBe(700);
    expect((await getCreditAccount("to", env)).balanceCents).toBe(300);
  });

  it("keeps both charges when two writers debit the same tenant", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "shared", kind: "topup_settled", deltaCents: 1000 }, env);
    await Promise.all([
      appendCreditEntry({ tenantId: "shared", kind: "debit", deltaCents: -400 }, env),
      appendCreditEntry({ tenantId: "shared", kind: "debit", deltaCents: -400 }, env),
    ]);
    expect((await getCreditAccount("shared", env)).balanceCents).toBe(200);
  });

  it("does not undo a charge when a read overlaps it", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "reader", kind: "topup_settled", deltaCents: 1000 }, env);
    await Promise.all([
      getCreditAccount("reader", env),
      appendCreditEntry({ tenantId: "reader", kind: "debit", deltaCents: -400 }, env),
    ]);
    expect((await getCreditAccount("reader", env)).balanceCents).toBe(600);
  });

  it("charges 50 tenants at once", async () => {
    const env = await tempEnv();
    const tenants = Array.from({ length: 50 }, (_, index) => `org_${index}`);
    await Promise.all(
      tenants.map((tenantId) =>
        appendCreditEntry({ tenantId, kind: "topup_settled", deltaCents: 100 }, env)
      )
    );
    await Promise.all(
      tenants.map((tenantId) =>
        appendCreditEntry({ tenantId, kind: "debit", deltaCents: -40 }, env)
      )
    );
    const balances = await Promise.all(
      tenants.map(async (tenantId) => (await getCreditAccount(tenantId, env)).balanceCents)
    );
    expect(balances).toEqual(Array.from({ length: 50 }, () => 60));
  });

  it("retries cleanly after a crash on each write", async () => {
    for (const point of ["balance", "history"] as const) {
      const env = await tempEnv();
      await appendCreditEntry({ tenantId: "retry", kind: "topup_settled", deltaCents: 1000 }, env);
      crashCreditsLedgerAfterWriteForTests(point);
      await expect(
        settleTopupByPaymentIntent(
          { tenantId: "retry", paymentIntentId: `pi_${point}`, amountCents: 500 },
          env
        )
      ).rejects.toThrow(new RegExp(`crash after ${point}`));
      await settleTopupByPaymentIntent(
        { tenantId: "retry", paymentIntentId: `pi_${point}`, amountCents: 500 },
        env
      );
      expect((await getCreditAccount("retry", env)).balanceCents).toBe(1500);
    }
  });

  it("keeps both charges when two processes debit one tenant", async () => {
    const env = await tempEnv();
    await appendCreditEntry({ tenantId: "proc", kind: "topup_settled", deltaCents: 1000 }, env);
    const worker = fileURLToPath(new URL("./ledger-charge-worker.ts", import.meta.url));
    const run = () =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", worker], {
          env: {
            ...env,
            CLAWQL_LEDGER_TENANT: "proc",
            CLAWQL_LEDGER_DELTA: "-400",
          },
          stdio: "inherit",
        });
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker exited ${code}`));
        });
      });
    await Promise.all([run(), run()]);
    expect((await getCreditAccount("proc", env)).balanceCents).toBe(200);
  });
});
