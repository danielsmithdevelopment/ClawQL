/** Confirming one transfer several times pays once. The same cases run on files and on Postgres. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { expect } from "vitest";
import { loadPendingAction } from "../compensation/pending-actions.js";
import { appendCreditEntry, getCreditAccount } from "../credits/ledger.js";
import { CreditsService } from "../credits/credits-service.js";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";

const WORKER = fileURLToPath(new URL("../credits/confirm-worker.ts", import.meta.url));

type Staged = { readonly actionId: string; readonly confirmationCode: string };

async function startWorker(staged: Staged, env: NodeJS.ProcessEnv, die = false) {
  const child = spawn(process.execPath, ["--import", "tsx", WORKER], {
    env: {
      ...env,
      CLAWQL_CONFIRM_ACTION: staged.actionId,
      CLAWQL_CONFIRM_CODE: staged.confirmationCode,
      CLAWQL_CONFIRM_DIE: die ? "1" : "",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  expect((await lines.next()).value).toBe("ready");
  return {
    confirm: async () => {
      child.stdin.write("go\n");
      const { value } = await lines.next();
      const [code, signal] = (await exit) as [number | null, string | null];
      return { transferId: value as string | undefined, code, signal };
    },
  };
}

async function setUp(env: NodeJS.ProcessEnv) {
  await appendCreditEntry(
    { tenantId: "payer", deltaCents: 10_000, kind: "topup_settled", grantSource: "topup" },
    env
  );
  const staged = await runPaymentsEffect(
    Effect.gen(function* () {
      const credits = yield* CreditsService;
      return yield* credits.stageTransfer({
        fromTenantId: "payer",
        toTenantId: "payee",
        amountCents: 1_000,
      });
    }),
    env
  );
  return {
    staged,
    confirm: () =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const credits = yield* CreditsService;
          return yield* credits.confirmTransfer({
            actionId: staged.actionId,
            code: staged.confirmationCode,
          });
        }),
        env
      ),
    expectPaidOnce: async () => {
      expect({
        payer: (await getCreditAccount("payer", env)).balanceCents,
        payee: (await getCreditAccount("payee", env)).balanceCents,
      }).toEqual({ payer: 9_000, payee: 1_000 });
    },
  };
}

export const CONFIRM_ONCE_CASES: Record<string, (env: NodeJS.ProcessEnv) => Promise<void>> = {
  "eight times at once in one process": async (env) => {
    const { confirm, expectPaidOnce } = await setUp(env);
    const results = await Promise.all(Array.from({ length: 8 }, confirm));
    await expectPaidOnce();
    expect(new Set(results.map((result) => result.transferId)).size).toBe(1);
  },

  "at once from two processes": async (env) => {
    const { staged, expectPaidOnce } = await setUp(env);
    const workers = await Promise.all([1, 2].map(() => startWorker(staged, env)));
    const ends = await Promise.all(workers.map((worker) => worker.confirm()));
    expect(ends.map((end) => end.code)).toEqual([0, 0]);
    await expectPaidOnce();
    expect(new Set(ends.map((end) => end.transferId)).size).toBe(1);
  },

  "again after a crash between the payment and the saved action": async (env) => {
    const { staged, confirm, expectPaidOnce } = await setUp(env);
    const worker = await startWorker(staged, env, true);
    expect((await worker.confirm()).signal).toBe("SIGKILL");
    await expectPaidOnce();
    expect((await loadPendingAction(staged.actionId, env))?.status).toBe("pending");

    await confirm();
    await expectPaidOnce();
    expect((await loadPendingAction(staged.actionId, env))?.status).toBe("executed");
  },
};
