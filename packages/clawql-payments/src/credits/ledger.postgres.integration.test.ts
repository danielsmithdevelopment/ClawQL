/**
 * Credits ledger against Postgres JSON state.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";

import { CONFIRM_ONCE_CASES } from "../testing/confirm-once-cases.js";
import {
  appendCreditEntry,
  crashCreditsLedgerAfterWriteForTests,
  getCreditAccount,
  settleTopupByPaymentIntent,
  transferCredits,
} from "./ledger.js";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("credits ledger on Postgres", () => {
  const homes: string[] = [];
  const previousHome = process.env.CLAWQL_HOME;

  afterEach(async () => {
    crashCreditsLedgerAfterWriteForTests(null);
    if (previousHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = previousHome;
    await releaseStatePostgresTestLock().catch(() => undefined);
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  });

  async function pgEnv(): Promise<NodeJS.ProcessEnv> {
    await acquireStatePostgresTestLock();
    await truncateStateTableForTests();
    const home = await mkdtemp(join(tmpdir(), "clawql-ledger-pg-"));
    homes.push(home);
    process.env.CLAWQL_HOME = home;
    return { ...process.env, CLAWQL_HOME: home, CLAWQL_STATE_DATABASE_URL: dbUrl! };
  }

  it("retries a crashed top-up and a crashed transfer", async () => {
    const env = await pgEnv();
    await appendCreditEntry({ tenantId: "payer", kind: "topup_settled", deltaCents: 1000 }, env);
    crashCreditsLedgerAfterWriteForTests("balance");
    await expect(
      settleTopupByPaymentIntent(
        { tenantId: "payer", paymentIntentId: "pi_pg", amountCents: 5000 },
        env
      )
    ).rejects.toThrow(/crash after balance/);
    await settleTopupByPaymentIntent(
      { tenantId: "payer", paymentIntentId: "pi_pg", amountCents: 5000 },
      env
    );
    expect((await getCreditAccount("payer", env)).balanceCents).toBe(6000);

    await appendCreditEntry({ tenantId: "from", kind: "topup_settled", deltaCents: 1000 }, env);
    crashCreditsLedgerAfterWriteForTests("sender");
    await expect(
      transferCredits(
        { fromTenantId: "from", toTenantId: "to", amountCents: 300, idempotencyKey: "pg-once" },
        env
      )
    ).rejects.toThrow(/crash after sender/);
    await transferCredits(
      { fromTenantId: "from", toTenantId: "to", amountCents: 300, idempotencyKey: "pg-once" },
      env
    );
    expect((await getCreditAccount("from", env)).balanceCents).toBe(700);
    expect((await getCreditAccount("to", env)).balanceCents).toBe(300);

    await appendCreditEntry({ tenantId: "proc", kind: "topup_settled", deltaCents: 1000 }, env);
    const worker = fileURLToPath(new URL("./ledger-charge-worker.ts", import.meta.url));
    const run = () =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", worker], {
          env: { ...env, CLAWQL_LEDGER_TENANT: "proc", CLAWQL_LEDGER_DELTA: "-400" },
          stdio: "inherit",
        });
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker exited ${code}`));
        });
      });
    await Promise.all([run(), run()]);
    expect((await getCreditAccount("proc", env)).balanceCents).toBe(200);
  }, 60_000);

  for (const [when, run] of Object.entries(CONFIRM_ONCE_CASES)) {
    it(`pays a transfer once when it is confirmed ${when}`, async () => {
      await run({
        ...(await pgEnv()),
        CLAWQL_CREDITS_ENABLED: "1",
        CLAWQL_CREDITS_P2P_ENABLED: "1",
        CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
      });
    }, 60_000);
  }
});
