/**
 * P4 — Payment idempotency (fast-check).
 *
 * Same durable Stripe Idempotency-Key → at most one charge; a metadata lookup
 * past the ~24h TTL fails closed when search is unavailable. Intent JSON is
 * written atomically and corrupt files fail closed (never treated as empty).
 *
 * Multiprocess workers call the real AchTopupService / AcpCheckoutService with
 * a shared-home fake Stripe client (not a re-implemented decision path).
 *
 * Named regression seeds: 003b61bdf (ACH/ACP write-ahead), 0c0fe0b0b (MPP +
 * fail-closed post-TTL). Seed is logged by fast-check on failure; shrinking
 * stays on (default).
 */
import { existsSync } from "node:fs";
import { fork } from "node:child_process";
import { mkdtemp, open, readFile, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { Effect } from "effect";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type Stripe from "stripe";
import {
  decidePostTtlPaymentIntentAction,
  stripeIdempotencyKeyForAchTopup,
  stripeIdempotencyKeyForMpp,
  STRIPE_IDEMPOTENCY_TTL_MS,
  type PaymentIntentMetadataLookup,
} from "./stripe-idempotency.js";
import {
  achTopupIntentsPath,
  ensureAchTopupIntent,
  loadAchTopupIntent,
} from "../credits/ach-topup-intent-store.js";
import { loadMppStripeIntent } from "../mpp/mpp-stripe-intent-store.js";
import { AchTopupService } from "../credits/ach-topup-service.js";
import { AcpCheckoutService, acpCheckoutSessionsPath } from "../acp/acp-checkout-service.js";
import {
  achTopupHarnessLayer,
  acpCheckoutHarnessLayer,
  runWithLayer,
} from "./p4-harness-layers.js";
import { countFakeStripeCreates, fakeStripeClientLayer } from "./fake-stripe-shared.js";

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "..", "dist", "index.js");
const achWorkerPath = join(here, "..", "..", "testdata", "multiprocess-ach-intent-worker.mjs");
const mppWorkerPath = join(here, "..", "..", "testdata", "multiprocess-mpp-intent-worker.mjs");
const acpWorkerPath = join(here, "..", "..", "testdata", "multiprocess-acp-complete-worker.mjs");

type AchWorkerMsg = {
  label: string;
  durableId: string;
  idempotencyKey: string | null;
  paymentIntentId: string | null;
  created: number;
  reused: number;
  failClosed: number;
  error: string | null;
};

type MppWorkerMsg = {
  label: string;
  durableId: string;
  idempotencyKey: string;
};

type AcpWorkerMsg = {
  label: string;
  sessionId: string;
  stripeIdempotencyKey: string | null;
  paymentIntentId: string | null;
  status: string | null;
  created: number;
  error: string | null;
};

async function cleanupEnv(prevHome: string | undefined): Promise<void> {
  if (prevHome === undefined) delete process.env.CLAWQL_HOME;
  else process.env.CLAWQL_HOME = prevHome;
  delete process.env.CLAWQL_CREDITS_ENABLED;
  delete process.env.CLAWQL_ACH_TOPUP_ENABLED;
  delete process.env.CLAWQL_ACH_TOPUP_DRY_RUN;
  delete process.env.CLAWQL_ACP_ENABLED;
  delete process.env.CLAWQL_ACP_DRY_RUN;
  delete process.env.CLAWQL_PAYMENTS_AUDIT_STORE;
  delete process.env.STRIPE_SECRET_KEY;
}

function forkWorker<T>(workerPath: string, env: NodeJS.ProcessEnv): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = fork(workerPath, [], { env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.on("message", (msg) => {
      settled = true;
      resolve(msg as T);
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (!settled) {
        reject(new Error(`worker exited ${code} without message${stderr ? `: ${stderr}` : ""}`));
      }
    });
  });
}

function paymentsEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_ACH_TOPUP_ENABLED: "1",
    CLAWQL_ACH_TOPUP_DRY_RUN: "0",
    CLAWQL_ACP_ENABLED: "1",
    CLAWQL_ACP_DRY_RUN: "0",
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
    STRIPE_SECRET_KEY: "sk_test_p4_fake",
  };
}

describe("P4 payment idempotency properties (fast-check)", () => {
  let prevHome: string | undefined;

  beforeAll(() => {
    if (!existsSync(distIndex)) {
      throw new Error(
        `P4 multiprocess workers need built dist at ${distIndex}. Run: npm run build -w clawql-payments`
      );
    }
  });

  afterEach(async () => {
    await cleanupEnv(prevHome);
  });

  it("decidePostTtl: found reuses, not_found creates, search_unavailable fail-closes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("found", "not_found", "search_unavailable") as fc.Arbitrary<
          "found" | "not_found" | "search_unavailable"
        >,
        fc.string({ minLength: 1, maxLength: 24 }),
        async (status, piId) => {
          const lookup: PaymentIntentMetadataLookup =
            status === "found"
              ? { status: "found", intent: { id: `pi_${piId}` } as Stripe.PaymentIntent }
              : status === "not_found"
                ? { status: "not_found" }
                : { status: "search_unavailable", cause: new Error("search down") };
          const decision = decidePostTtlPaymentIntentAction(lookup);
          if (status === "found") {
            expect(decision.action).toBe("reuse");
          } else if (status === "not_found") {
            expect(decision.action).toBe("create");
          } else {
            expect(decision.action).toBe("fail_closed");
            if (decision.action === "fail_closed") {
              expect(decision.reason).toMatch(/refusing to create a second charge/);
            }
          }
          return true;
        }
      ),
      { numRuns: 40, verbose: true }
    );
  });

  it("torn intent file fail-closes: next charge creates nothing (0c0fe0b0b)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 40 }), async (cut) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p4-torn-"));
        prevHome = process.env.CLAWQL_HOME;
        const env = paymentsEnv(home);
        Object.assign(process.env, env);
        const durableId = "top_torn";
        try {
          await ensureAchTopupIntent(
            {
              durableId,
              tenantId: "t1",
              amountCents: 2500,
              customerId: "cus_1",
              idempotencyKey: stripeIdempotencyKeyForAchTopup(durableId),
              createdAt: new Date(Date.now() - STRIPE_IDEMPOTENCY_TTL_MS - 60_000).toISOString(),
              updatedAt: new Date().toISOString(),
            },
            env
          );
          await ensureAchTopupIntent(
            {
              durableId: "top_sibling",
              tenantId: "t1",
              amountCents: 1000,
              customerId: "cus_1",
              idempotencyKey: stripeIdempotencyKeyForAchTopup("top_sibling"),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            env
          );
          const path = achTopupIntentsPath(env);
          const raw = await readFile(path);
          const at = Math.min(cut, Math.max(1, raw.length - 1));
          await truncate(path, at);
          if (at > 8) {
            const fh = await open(path, "a");
            await fh.writeFile("{");
            await fh.close();
          }

          const stripe = fakeStripeClientLayer(env, {
            lookupMode: "search_unavailable",
            forgetIdempotencyKeys: true,
          });
          const layer = achTopupHarnessLayer(env, stripe);
          await expect(
            runWithLayer(
              Effect.gen(function* () {
                const ach = yield* AchTopupService;
                return yield* ach.createTopup({
                  customerId: "cus_1",
                  amountUsd: 25,
                  tenantId: "t1",
                  correlationId: durableId,
                  paymentMethodId: "pm_us_bank_p4",
                });
              }),
              layer
            )
          ).rejects.toThrow();
          expect(await countFakeStripeCreates(env)).toBe(0);
          await expect(loadAchTopupIntent(durableId, env)).rejects.toThrow(/corrupt JSON/);
          return true;
        } finally {
          await rm(home, { recursive: true, force: true });
          await cleanupEnv(prevHome);
        }
      }),
      { numRuns: 12, verbose: true }
    );
  }, 120_000);

  it("multiprocess ACH ensure: one key wins; sibling durableIds survive (003b61bdf)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.integer({ min: 2, max: 5 }),
        async (processCount, siblingCount) => {
          const home = await mkdtemp(join(tmpdir(), "clawql-p4-ach-ensure-"));
          prevHome = process.env.CLAWQL_HOME;
          process.env.CLAWQL_HOME = home;
          const startAtMs = Date.now() + 250;
          const sharedId = "top_shared";
          try {
            const sharedWorkers = await Promise.all(
              Array.from({ length: processCount }, (_, i) =>
                forkWorker<AchWorkerMsg>(achWorkerPath, {
                  ...paymentsEnv(home),
                  DURABLE_ID: sharedId,
                  MODE: "ensure",
                  PROPOSED_KEY_SUFFIX: `proc-${i}`,
                  WORKER_LABEL: `shared-${i}`,
                  CONSUME_START_AT_MS: String(startAtMs),
                })
              )
            );
            const keys = new Set(sharedWorkers.map((w) => w.idempotencyKey));
            expect(keys.size).toBe(1);
            const winningKey = sharedWorkers[0]!.idempotencyKey!;
            expect(winningKey.startsWith(`${stripeIdempotencyKeyForAchTopup(sharedId)}:`)).toBe(
              true
            );
            const shared = await loadAchTopupIntent(sharedId, { CLAWQL_HOME: home });
            expect(shared?.idempotencyKey).toBe(winningKey);

            const siblingStart = Date.now() + 200;
            const siblingWorkers = await Promise.all(
              Array.from({ length: siblingCount }, (_, i) =>
                forkWorker<AchWorkerMsg>(achWorkerPath, {
                  ...paymentsEnv(home),
                  DURABLE_ID: `top_sib_${i}`,
                  MODE: "ensure",
                  PROPOSED_KEY_SUFFIX: `sib-${i}`,
                  WORKER_LABEL: `sib-${i}`,
                  CONSUME_START_AT_MS: String(siblingStart),
                })
              )
            );
            expect(new Set(siblingWorkers.map((w) => w.durableId)).size).toBe(siblingCount);
            for (let i = 0; i < siblingCount; i++) {
              const row = await loadAchTopupIntent(`top_sib_${i}`, { CLAWQL_HOME: home });
              expect(row).not.toBeNull();
              expect(row!.idempotencyKey).toBe(
                `${stripeIdempotencyKeyForAchTopup(`top_sib_${i}`)}:sib-${i}`
              );
            }
            expect(
              (await loadAchTopupIntent(sharedId, { CLAWQL_HOME: home }))?.idempotencyKey
            ).toBe(winningKey);
            return true;
          } finally {
            await rm(home, { recursive: true, force: true });
            await cleanupEnv(prevHome);
          }
        }
      ),
      { numRuns: 5, verbose: true }
    );
  }, 180_000);

  it("multiprocess ACH charge within TTL via AchTopupService: at most one create", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (processCount) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p4-ach-charge-"));
        prevHome = process.env.CLAWQL_HOME;
        const durableId = "top_charge";
        const startAtMs = Date.now() + 350;
        try {
          const workers = await Promise.all(
            Array.from({ length: processCount }, (_, i) =>
              forkWorker<AchWorkerMsg>(achWorkerPath, {
                ...paymentsEnv(home),
                DURABLE_ID: durableId,
                MODE: "charge",
                WORKER_LABEL: `charge-${i}`,
                CONSUME_START_AT_MS: String(startAtMs),
              })
            )
          );
          // Shared fake Stripe file is the source of truth (per-worker created
          // counters race on createsBefore snapshots).
          expect(await countFakeStripeCreates({ CLAWQL_HOME: home })).toBe(1);
          expect(workers.every((w) => !w.error)).toBe(true);
          const keys = new Set(workers.map((w) => w.idempotencyKey).filter(Boolean));
          expect(keys.size).toBe(1);
          expect([...keys][0]).toBe(stripeIdempotencyKeyForAchTopup(durableId));
          const piIds = new Set(workers.map((w) => w.paymentIntentId).filter(Boolean));
          expect(piIds.size).toBe(1);
          const stored = await loadAchTopupIntent(durableId, { CLAWQL_HOME: home });
          expect(stored?.paymentIntentId).toBe([...piIds][0]);
          return true;
        } finally {
          await rm(home, { recursive: true, force: true });
          await cleanupEnv(prevHome);
        }
      }),
      { numRuns: 5, verbose: true }
    );
  }, 180_000);

  it("multiprocess ACH post-TTL search_unavailable via AchTopupService: fail closed (0c0fe0b0b)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (processCount) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p4-ach-ttl-"));
        prevHome = process.env.CLAWQL_HOME;
        const durableId = "top_expired";
        const startAtMs = Date.now() + 350;
        try {
          await ensureAchTopupIntent(
            {
              durableId,
              tenantId: "t1",
              amountCents: 2500,
              customerId: "cus_1",
              idempotencyKey: stripeIdempotencyKeyForAchTopup(durableId),
              createdAt: new Date(Date.now() - STRIPE_IDEMPOTENCY_TTL_MS - 60_000).toISOString(),
              updatedAt: new Date().toISOString(),
            },
            { CLAWQL_HOME: home }
          );
          const workers = await Promise.all(
            Array.from({ length: processCount }, (_, i) =>
              forkWorker<AchWorkerMsg>(achWorkerPath, {
                ...paymentsEnv(home),
                DURABLE_ID: durableId,
                MODE: "charge",
                FORCE_EXPIRED: "1",
                LOOKUP_STATUS: "search_unavailable",
                FORGET_IDEMPOTENCY_KEYS: "1",
                WORKER_LABEL: `ttl-${i}`,
                CONSUME_START_AT_MS: String(startAtMs),
              })
            )
          );
          expect(workers.every((w) => w.failClosed === 1)).toBe(true);
          expect(workers.reduce((s, w) => s + w.created, 0)).toBe(0);
          expect(await countFakeStripeCreates({ CLAWQL_HOME: home })).toBe(0);
          const stored = await loadAchTopupIntent(durableId, { CLAWQL_HOME: home });
          expect(stored?.paymentIntentId).toBeUndefined();
          return true;
        } finally {
          await rm(home, { recursive: true, force: true });
          await cleanupEnv(prevHome);
        }
      }),
      { numRuns: 4, verbose: true }
    );
  }, 180_000);

  it("multiprocess MPP ensure: one key wins across processes (0c0fe0b0b)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (processCount) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p4-mpp-ensure-"));
        prevHome = process.env.CLAWQL_HOME;
        process.env.CLAWQL_HOME = home;
        const durableId = "chal_shared";
        const startAtMs = Date.now() + 250;
        try {
          const workers = await Promise.all(
            Array.from({ length: processCount }, (_, i) =>
              forkWorker<MppWorkerMsg>(mppWorkerPath, {
                ...process.env,
                CLAWQL_HOME: home,
                DURABLE_ID: durableId,
                PROPOSED_KEY_SUFFIX: `mpp-${i}`,
                WORKER_LABEL: `mpp-${i}`,
                CONSUME_START_AT_MS: String(startAtMs),
              })
            )
          );
          const keys = new Set(workers.map((w) => w.idempotencyKey));
          expect(keys.size).toBe(1);
          const winningKey = workers[0]!.idempotencyKey;
          expect(winningKey.startsWith(`${stripeIdempotencyKeyForMpp(durableId)}:`)).toBe(true);
          const stored = await loadMppStripeIntent(durableId, { CLAWQL_HOME: home });
          expect(stored?.idempotencyKey).toBe(winningKey);
          return true;
        } finally {
          await rm(home, { recursive: true, force: true });
          await cleanupEnv(prevHome);
        }
      }),
      { numRuns: 5, verbose: true }
    );
  }, 120_000);

  it("multiprocess ACP complete: one write-ahead key and one PaymentIntent", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (processCount) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p4-acp-"));
        prevHome = process.env.CLAWQL_HOME;
        const env = paymentsEnv(home);
        Object.assign(process.env, env);
        try {
          const stripe = fakeStripeClientLayer(env, { lookupMode: "search_unavailable" });
          const layer = acpCheckoutHarnessLayer(env, stripe);
          const created = await runWithLayer(
            Effect.gen(function* () {
              const acp = yield* AcpCheckoutService;
              return yield* acp.createSession({
                line_items: [{ name: "Pro seat", quantity: 1, unit_amount: 29 }],
              });
            }),
            layer
          );
          const startAtMs = Date.now() + 350;
          const workers = await Promise.all(
            Array.from({ length: processCount }, (_, i) =>
              forkWorker<AcpWorkerMsg>(acpWorkerPath, {
                ...env,
                SESSION_ID: created.id,
                WORKER_LABEL: `acp-${i}`,
                CONSUME_START_AT_MS: String(startAtMs),
              })
            )
          );
          const ok = workers.filter((w) => w.paymentIntentId && !w.error);
          expect(ok.length).toBeGreaterThanOrEqual(1);
          const keys = new Set(ok.map((w) => w.stripeIdempotencyKey));
          expect(keys.size).toBe(1);
          const piIds = new Set(ok.map((w) => w.paymentIntentId));
          expect(piIds.size).toBe(1);
          expect(await countFakeStripeCreates(env)).toBe(1);
          const raw = await readFile(acpCheckoutSessionsPath(env), "utf8");
          const store = JSON.parse(raw) as Record<string, { payment_intent_id?: string }>;
          expect(store[created.id]?.payment_intent_id).toBe([...piIds][0]);
          return true;
        } finally {
          await rm(home, { recursive: true, force: true });
          await cleanupEnv(prevHome);
        }
      }),
      { numRuns: 4, verbose: true }
    );
  }, 180_000);
});
