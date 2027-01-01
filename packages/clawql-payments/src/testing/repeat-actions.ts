/** Every action that moves credits, and the balances it must leave when it is sent twice. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { CreditsService } from "../credits/credits-service.js";
import { DeductionService } from "../credits/deduction-service.js";
import {
  appendCreditEntry,
  captureHold,
  getCreditAccount,
  holdCredits,
  releaseHold,
  settleTopupByPaymentIntent,
} from "../credits/ledger.js";
import {
  addOrgMember,
  allocateFromPoolToMember,
  createOrg,
  distributeOrgPeriod,
  transferWithinOrg,
} from "../credits/org.js";
import { holdOrgWaterfall } from "../credits/org-waterfall.js";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
import { processStripeWebhookEvent } from "../stripe/webhook.js";

type Env = NodeJS.ProcessEnv;

export type RepeatWay =
  "8 times at once in one process" | "at once from two processes" | "one after the other";

export type RepeatAction = {
  readonly prepare?: (env: Env) => Promise<unknown>;
  readonly run: (env: Env) => Promise<unknown>;
  /** What one run changes, in cents. The pool, Ann and Ben start with 10,000 each. */
  readonly changes: Partial<Record<"pool" | "ann" | "ben" | "admin", number>>;
  /** Why it counts twice today. A test of a known problem passes only while the problem exists. */
  readonly knownProblem?: string;
  /** The ways in which the known problem always shows. Default: all. */
  readonly problemWays?: readonly RepeatWay[];
  /** Ways whose result depends on timing, so they prove nothing. */
  readonly skipWays?: readonly RepeatWay[];
};

const START = 10_000;
const POOL = "org:acme:pool";
const idempotencyKey = "repeat-1";

const hold = (env: Env) => holdCredits({ tenantId: "ann", amountCents: 500, idempotencyKey }, env);
export const REPEAT_ACTIONS: Record<string, RepeatAction> = {
  "top-up settlement": {
    run: (env) =>
      settleTopupByPaymentIntent(
        { tenantId: "ann", paymentIntentId: "pi_1", amountCents: 500 },
        env
      ),
    changes: { ann: 500 },
  },
  "top-up webhook from Stripe": {
    run: (env) =>
      processStripeWebhookEvent(
        {
          id: "evt_1",
          type: "payment_intent.succeeded",
          created: 1,
          data: {
            object: {
              id: "pi_1",
              object: "payment_intent",
              amount: 500,
              amount_received: 500,
              currency: "usd",
              metadata: { clawql_credit_topup: "1", tenant_id: "ann" },
            },
          },
        } as never,
        { env }
      ),
    changes: { ann: 500 },
  },
  "usage hold": { run: hold, changes: { ann: -500 } },
  "usage capture, with a refund of the unused part": {
    prepare: hold,
    run: (env) => captureHold({ tenantId: "ann", idempotencyKey, actualAmountCents: 200 }, env),
    changes: { ann: -200 },
  },
  "usage refund": {
    prepare: hold,
    run: (env) => releaseHold({ tenantId: "ann", idempotencyKey }, env),
    changes: {},
  },
  "usage debit with a key": {
    run: (env) =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const deduction = yield* DeductionService;
          return yield* deduction.debit({ tenantId: "ann", amountCents: 500, idempotencyKey });
        }),
        env
      ),
    changes: { ann: -500 },
  },
  "usage debit without a key": {
    run: (env) =>
      runPaymentsEffect(
        Effect.gen(function* () {
          const credits = yield* CreditsService;
          return yield* credits.debit({ tenantId: "ann", amountCents: 500 });
        }),
        env
      ),
    changes: { ann: -500 },
    knownProblem: "CreditsService.debit takes no key. Nothing calls it.",
  },
  "org allocation with a key": {
    run: (env) =>
      allocateFromPoolToMember(
        {
          orgId: "acme",
          toMemberTenantId: "ann",
          amountCents: 500,
          actorTenantId: "admin",
          idempotencyKey,
        },
        env
      ),
    changes: { pool: -500, ann: 500 },
  },
  "org allocation without a key": {
    run: (env) =>
      allocateFromPoolToMember(
        { orgId: "acme", toMemberTenantId: "ann", amountCents: 500, actorTenantId: "admin" },
        env
      ),
    changes: { pool: -500, ann: 500 },
    knownProblem: "The key is optional, and the CLI sends none.",
  },
  "org transfer with a key": {
    run: (env) =>
      transferWithinOrg(
        {
          orgId: "acme",
          fromMemberTenantId: "ann",
          toMemberTenantId: "ben",
          amountCents: 500,
          idempotencyKey,
        },
        env
      ),
    changes: { ann: -500, ben: 500 },
  },
  "org transfer without a key": {
    run: (env) =>
      transferWithinOrg(
        {
          orgId: "acme",
          fromMemberTenantId: "ann",
          toMemberTenantId: "ben",
          amountCents: 500,
        },
        env
      ),
    changes: { ann: -500, ben: 500 },
    knownProblem: "The key is optional. Nothing calls this.",
  },
  "org monthly distribution": {
    run: (env) =>
      distributeOrgPeriod(
        { orgId: "acme", actorTenantId: "admin", idempotencyPrefix: "2027-01" },
        env
      ),
    // Ann and Ben give back 10,000 each. Then they get 2,000 and the admin gets 5,000.
    changes: { pool: 11_000, ann: -8_000, ben: -8_000, admin: 5_000 },
    knownProblem: "A second run takes back what the first run gave to a member who had nothing.",
    problemWays: ["one after the other"],
    skipWays: ["8 times at once in one process", "at once from two processes"],
  },
  "org spend from the member, then the pool": {
    run: (env) =>
      holdOrgWaterfall(
        { orgId: "acme", memberTenantId: "ann", amountCents: 8_000, idempotencyKey },
        env
      ),
    changes: { ann: -8_000 },
    knownProblem:
      "The second run works out the split again from the lower balance, so the pool pays as well. Nothing calls it.",
    problemWays: ["one after the other"],
    skipWays: ["8 times at once in one process", "at once from two processes"],
  },
  "promo grant with a key": {
    run: (env) =>
      appendCreditEntry(
        { tenantId: "ann", kind: "grant", deltaCents: 500, grantSource: "promo", idempotencyKey },
        env
      ),
    changes: { ann: 500 },
  },
};

export async function prepareRepeat(env: Env, action?: RepeatAction): Promise<void> {
  await createOrg(
    { orgId: "acme", billingAdminTenantId: "admin", billingAdminEmail: "admin@acme.test" },
    env
  );
  for (const memberTenantId of ["ann", "ben"]) {
    await addOrgMember(
      { orgId: "acme", memberTenantId, actorTenantId: "admin", allocationRoleId: "employee" },
      env
    );
  }
  for (const tenantId of [POOL, "ann", "ben"]) {
    await appendCreditEntry({ tenantId, deltaCents: START, kind: "topup_settled" }, env);
  }
  await action?.prepare?.(env);
}

export async function balancesAfterRepeat(env: Env): Promise<Record<string, number>> {
  const cents = async (tenantId: string) => (await getCreditAccount(tenantId, env)).balanceCents;
  return {
    pool: await cents(POOL),
    ann: await cents("ann"),
    ben: await cents("ben"),
    admin: await cents("admin"),
  };
}

export function expectedBalances({ changes }: RepeatAction): Record<string, number> {
  return {
    pool: START + (changes.pool ?? 0),
    ann: START + (changes.ann ?? 0),
    ben: START + (changes.ben ?? 0),
    admin: changes.admin ?? 0,
  };
}

const WORKER = fileURLToPath(new URL("../credits/repeat-worker.ts", import.meta.url));

/** Two processes on one store that start the action together. */
export async function runInTwoProcesses(name: string, env: Env): Promise<void> {
  const workers = await Promise.all(
    [1, 2].map(async () => {
      const child = spawn(process.execPath, ["--import", "tsx", WORKER, name], {
        env,
        stdio: ["pipe", "pipe", "inherit"],
      });
      const exit = once(child, "exit");
      await once(createInterface({ input: child.stdout }), "line");
      return { child, exit };
    })
  );
  for (const { child } of workers) child.stdin.write("go\n");
  for (const { exit } of workers) {
    const [code] = (await exit) as [number | null];
    if (code !== 0) throw new Error(`worker exited ${code}`);
  }
}

export const REPEAT_WAYS: Record<RepeatWay, (name: string, env: Env) => Promise<unknown>> = {
  "8 times at once in one process": (name, env) =>
    Promise.allSettled(Array.from({ length: 8 }, () => REPEAT_ACTIONS[name]!.run(env))),
  "at once from two processes": runInTwoProcesses,
  "one after the other": async (name, env) => {
    await REPEAT_ACTIONS[name]!.run(env);
    await REPEAT_ACTIONS[name]!.run(env).catch(() => undefined);
  },
};
