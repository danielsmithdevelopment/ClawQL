/**
 * P4 — Payment idempotency (fast-check).
 *
 * Same durable Stripe Idempotency-Key → at most one charge; a metadata lookup
 * past the ~24h TTL fails closed when search is unavailable.
 *
 * Production write-ahead lives in ACH / MPP / ACP JSON stores under
 * `$CLAWQL_HOME/Payments`. Races use separate processes against a shared home
 * (not Promise.all in one process), matching P1/P3.
 *
 * Named regression seeds: 003b61bdf (ACH/ACP write-ahead), 0c0fe0b0b (MPP +
 * fail-closed post-TTL). Seed is logged by fast-check on failure; shrinking
 * stays on (default).
 */
import { existsSync } from "node:fs";
import { fork } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type Stripe from "stripe";
import {
  decidePostTtlPaymentIntentAction,
  stripeIdempotencyKeyForAchTopup,
  stripeIdempotencyKeyForMpp,
  type PaymentIntentMetadataLookup,
} from "./stripe-idempotency.js";
import { loadAchTopupIntent } from "../credits/ach-topup-intent-store.js";
import { loadMppStripeIntent } from "../mpp/mpp-stripe-intent-store.js";

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, "..", "..", "dist", "index.js");
const achWorkerPath = join(here, "..", "..", "testdata", "multiprocess-ach-intent-worker.mjs");
const mppWorkerPath = join(here, "..", "..", "testdata", "multiprocess-mpp-intent-worker.mjs");

type AchWorkerMsg = {
  label: string;
  durableId: string;
  idempotencyKey: string;
  paymentIntentId: string | null;
  created: number;
  reused: number;
  failClosed: number;
};

type MppWorkerMsg = {
  label: string;
  durableId: string;
  idempotencyKey: string;
};

async function cleanupEnv(prevHome: string | undefined): Promise<void> {
  if (prevHome === undefined) delete process.env.CLAWQL_HOME;
  else process.env.CLAWQL_HOME = prevHome;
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
            if (decision.action === "reuse") expect(decision.intent.id).toBe(`pi_${piId}`);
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
                  ...process.env,
                  CLAWQL_HOME: home,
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
            const winningKey = sharedWorkers[0]!.idempotencyKey;
            expect(winningKey.startsWith(`${stripeIdempotencyKeyForAchTopup(sharedId)}:`)).toBe(
              true
            );
            const shared = await loadAchTopupIntent(sharedId, { CLAWQL_HOME: home });
            expect(shared?.idempotencyKey).toBe(winningKey);

            const siblingStart = Date.now() + 200;
            const siblingWorkers = await Promise.all(
              Array.from({ length: siblingCount }, (_, i) =>
                forkWorker<AchWorkerMsg>(achWorkerPath, {
                  ...process.env,
                  CLAWQL_HOME: home,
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
            // Shared row still present after sibling writes.
            expect(
              (await loadAchTopupIntent(sharedId, { CLAWQL_HOME: home }))?.idempotencyKey
            ).toBe(sharedWorkers[0]!.idempotencyKey);
            return true;
          } finally {
            await rm(home, { recursive: true, force: true });
            await cleanupEnv(prevHome);
          }
        }
      ),
      { numRuns: 6, verbose: true }
    );
  }, 120_000);

  it("multiprocess ACH charge within TTL: at most one create (AtMostOneCharge)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (processCount) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p4-ach-charge-"));
        prevHome = process.env.CLAWQL_HOME;
        process.env.CLAWQL_HOME = home;
        const durableId = "top_charge";
        const startAtMs = Date.now() + 300;
        try {
          const workers = await Promise.all(
            Array.from({ length: processCount }, (_, i) =>
              forkWorker<AchWorkerMsg>(achWorkerPath, {
                ...process.env,
                CLAWQL_HOME: home,
                DURABLE_ID: durableId,
                MODE: "charge",
                PROPOSED_KEY_SUFFIX: `charge-${i}`,
                WORKER_LABEL: `charge-${i}`,
                CONSUME_START_AT_MS: String(startAtMs),
              })
            )
          );
          const totalCreated = workers.reduce((s, w) => s + w.created, 0);
          expect(totalCreated).toBe(1);
          const keys = new Set(workers.map((w) => w.idempotencyKey));
          expect(keys.size).toBe(1);
          const piIds = new Set(workers.map((w) => w.paymentIntentId).filter(Boolean));
          expect(piIds.size).toBe(1);
          const stored = await loadAchTopupIntent(durableId, { CLAWQL_HOME: home });
          expect(stored?.paymentIntentId).toBe([...piIds][0]);
          const createsRaw = await readFile(join(home, "Payments", "p4-fake-creates.json"), "utf8");
          const creates = JSON.parse(createsRaw) as Record<string, string>;
          expect(Object.keys(creates)).toHaveLength(1);
          expect(creates[stored!.idempotencyKey]).toBe(stored!.paymentIntentId);
          return true;
        } finally {
          await rm(home, { recursive: true, force: true });
          await cleanupEnv(prevHome);
        }
      }),
      { numRuns: 6, verbose: true }
    );
  }, 120_000);

  it("multiprocess ACH post-TTL search_unavailable: all fail closed, zero creates (0c0fe0b0b)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (processCount) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p4-ach-ttl-"));
        prevHome = process.env.CLAWQL_HOME;
        process.env.CLAWQL_HOME = home;
        const durableId = "top_expired";
        const startAtMs = Date.now() + 300;
        try {
          const workers = await Promise.all(
            Array.from({ length: processCount }, (_, i) =>
              forkWorker<AchWorkerMsg>(achWorkerPath, {
                ...process.env,
                CLAWQL_HOME: home,
                DURABLE_ID: durableId,
                MODE: "charge",
                FORCE_EXPIRED: "1",
                LOOKUP_STATUS: "search_unavailable",
                PROPOSED_KEY_SUFFIX: `ttl-${i}`,
                WORKER_LABEL: `ttl-${i}`,
                CONSUME_START_AT_MS: String(startAtMs),
              })
            )
          );
          expect(workers.every((w) => w.failClosed === 1)).toBe(true);
          expect(workers.reduce((s, w) => s + w.created, 0)).toBe(0);
          const stored = await loadAchTopupIntent(durableId, { CLAWQL_HOME: home });
          expect(stored?.paymentIntentId).toBeUndefined();
          return true;
        } finally {
          await rm(home, { recursive: true, force: true });
          await cleanupEnv(prevHome);
        }
      }),
      { numRuns: 5, verbose: true }
    );
  }, 120_000);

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
      { numRuns: 6, verbose: true }
    );
  }, 120_000);
});
