/**
 * P3 — Atomic consume + outcome-unknown redrive, at most once (fast-check).
 *
 * Park+approve once, then race N consumers. Exactly one consume wins; status is
 * `outcome_unknown`; at most one `MANDATE_CONSUMED` when WORM is on.
 *
 * Redrive (audit 2.18): after consume, K concurrent `retry_with_key` resolves on
 * an `idempotencyCapable` record produce exactly one claim; non-capable and
 * completed records refuse; multiprocess redrive races the same CAS.
 *
 * Paths covered:
 * - `tryConsumeApprovedMandate` (catalog resume / store CAS)
 * - Multiprocess SQLite SQL workers (`multiprocess-consume-worker.mjs`)
 * - Native resume: `gateNativeToolBeforeInvoke` → `tryConsumeApprovedMandate`
 *   including `clawql_settings_update` (CC1 / requireMandatePark); park via gate
 * - Multiprocess native gate (`multiprocess-native-resume-worker.mjs`) + shared WORM
 * - `resolvePendingOutcomeUnknown(retry_with_key)` / redrive claim CAS
 *
 * Named regression seeds: FileCAS / SqliteMP / NativeResume / CC1Settings / RedriveCAS /
 * PostgresRedrive (integration).
 * Seed is logged by fast-check on failure; shrinking stays on (default).
 */
import { existsSync } from "node:fs";
import { fork } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { bootProcessWormFromEnvEffect, resetProcessWormForTests } from "clawql-audit";
import { gateNativeToolBeforeInvoke } from "../governance/native-tool-gate.js";
import {
  decidePendingExecution,
  loadPendingExecution,
  markPendingCompleted,
  parkMandateExecute,
  resolvePendingOutcomeUnknown,
  tryConsumeApprovedMandate,
} from "./pending-execution-service.js";
import { pendingSqlitePath, resetPendingSqliteCacheForTests } from "./pending-execution-store.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const distIndex = join(here, "..", "..", "dist", "index.js");
const sqlWorkerPath = fileURLToPath(new URL("./multiprocess-consume-worker.mjs", import.meta.url));
const nativeWorkerPath = fileURLToPath(
  new URL("./multiprocess-native-resume-worker.mjs", import.meta.url)
);
const redriveWorkerPath = fileURLToPath(
  new URL("./multiprocess-redrive-worker.mjs", import.meta.url)
);

const WRITE_TOOL = "clawql_settings_update";
const DESTRUCTIVE_TOOL = "brand_new_native_tool";

async function cleanupEnv(): Promise<void> {
  await Effect.runPromise(resetProcessWormForTests());
  resetPendingSqliteCacheForTests();
  delete process.env.CLAWQL_HOME;
  delete process.env.CLAWQL_PENDING_STORE;
  delete process.env.CLAWQL_OPERATION_RISK_ENFORCE;
  process.env.CLAWQL_WORM_ENABLED = "0";
  delete process.env.CLAWQL_WORM_LOCAL;
  delete process.env.CLAWQL_WORM_REMOTE;
  delete process.env.CLAWQL_WORM_SESSION_ID;
  delete process.env.CLAWQL_WORM_RECONCILE_MS;
  delete process.env.CLAWQL_WORM_SQLITE_PATH;
}

async function parkApprove(
  home: string,
  operationId: string,
  args: Record<string, unknown>,
  opts?: {
    risk?: {
      level: "MEDIUM" | "HIGH";
      policy: "mandate";
      source: string;
      reason: string;
    };
    idempotencyCapable?: boolean;
  }
) {
  const parked = await parkMandateExecute({
    operationId,
    args,
    risk: opts?.risk ?? {
      level: "MEDIUM",
      policy: "mandate",
      source: "spec-default",
      reason: "HTTP POST",
    },
    home,
    idempotencyCapable: opts?.idempotencyCapable,
  });
  await decidePendingExecution(parked.executionId, "approve", {
    home,
    approvedBy: { kind: "operator", id: "test-operator" },
  });
  return parked;
}

/** Park through the gate (no approvedExecutionId), then approve — binds digests both sides. */
async function parkApproveViaGate(
  home: string,
  toolName: string,
  bindArgs: Record<string, unknown>
): Promise<{ executionId: string; bindArgs: Record<string, unknown> }> {
  process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
  const decision = await gateNativeToolBeforeInvoke({
    toolName,
    args: bindArgs,
    env: process.env,
  });
  expect(decision.blocked).toBe(true);
  if (!decision.blocked) throw new Error("expected gate to park");
  const body = JSON.parse(decision.errorResult.content[0]!.text) as {
    status: string;
    executionId?: string;
  };
  expect(body.status).toBe("mandate_required");
  expect(typeof body.executionId).toBe("string");
  const executionId = body.executionId!;
  await decidePendingExecution(executionId, "approve", {
    home,
    approvedBy: { kind: "operator", id: "test-operator" },
  });
  return { executionId, bindArgs };
}

function forkWorker(
  workerPath: string,
  env: NodeJS.ProcessEnv
): Promise<{ wins: number; losses: number; label: string }> {
  return new Promise((resolve, reject) => {
    const child = fork(workerPath, [], { env });
    let settled = false;
    child.on("message", (msg) => {
      settled = true;
      resolve(msg as { wins: number; losses: number; label: string });
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (!settled) reject(new Error(`worker exited ${code} without message`));
    });
  });
}

describe("P3 atomic consume + redrive properties (fast-check)", () => {
  beforeAll(() => {
    if (!existsSync(distIndex)) {
      throw new Error(
        `P3 multiprocess workers need built dist at ${distIndex}. Run: npm run build -w clawql-api`
      );
    }
  });

  afterEach(async () => {
    await cleanupEnv();
  });

  it("N concurrent tryConsumeApprovedMandate: exactly one win (SqliteMP / FileCAS)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 8, max: 40 }),
        fc.constantFrom("sqlite", "file"),
        async (n, store) => {
          const home = await mkdtemp(join(tmpdir(), "clawql-p3-consume-"));
          process.env.CLAWQL_HOME = home;
          process.env.CLAWQL_PENDING_STORE = store;
          process.env.CLAWQL_WORM_ENABLED = "1";
          process.env.CLAWQL_WORM_LOCAL = "memory";
          process.env.CLAWQL_WORM_REMOTE = "memory";
          process.env.CLAWQL_WORM_SESSION_ID = "p3-consume";
          process.env.CLAWQL_WORM_RECONCILE_MS = "0";
          resetPendingSqliteCacheForTests();
          await Effect.runPromise(resetProcessWormForTests());
          const trail = await Effect.runPromise(bootProcessWormFromEnvEffect());
          expect(trail).not.toBeNull();

          const parked = await parkApprove(home, "createItem", { name: "n" });
          const results = await Promise.all(
            Array.from({ length: n }, (_, i) =>
              tryConsumeApprovedMandate({
                executionId: parked.executionId,
                argsHash: parked.argsHash,
                home,
                consumedBy: `replica-${i}`,
              })
            )
          );
          const wins = results.filter((r) => r !== null);
          expect(wins).toHaveLength(1);
          expect(wins[0]!.status).toBe("outcome_unknown");
          expect((await loadPendingExecution(parked.executionId, home))?.status).toBe(
            "outcome_unknown"
          );
          const consumedEvents = (await Effect.runPromise(trail!.query({}))).filter(
            (e) =>
              e.type === "MANDATE_CONSUMED" &&
              (e.metadata as { executionId?: string } | undefined)?.executionId ===
                parked.executionId
          );
          expect(consumedEvents).toHaveLength(1);
        }
      ),
      { numRuns: 8, verbose: true }
    );
  }, 60_000);

  it("multiprocess SQLite SQL workers: exactly one win across processes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 10, max: 30 }),
        fc.integer({ min: 2, max: 3 }),
        async (attempts, processCount) => {
          const home = await mkdtemp(join(tmpdir(), "clawql-p3-mp-sql-"));
          process.env.CLAWQL_HOME = home;
          process.env.CLAWQL_PENDING_STORE = "sqlite";
          resetPendingSqliteCacheForTests();

          const parked = await parkApprove(home, "createItem", { name: "n" });
          resetPendingSqliteCacheForTests();
          const dbPath = pendingSqlitePath(home);

          const workers = await Promise.all(
            Array.from({ length: processCount }, (_, i) =>
              forkWorker(sqlWorkerPath, {
                ...process.env,
                CLAWQL_HOME: home,
                CLAWQL_PENDING_STORE: "sqlite",
                CONSUME_DB: dbPath,
                CONSUME_EID: parked.executionId,
                CONSUME_HASH: parked.argsHash,
                CONSUME_BY: `proc-${i}`,
                CONSUME_ATTEMPTS: String(attempts),
              })
            )
          );
          const totalWins = workers.reduce((s, w) => s + w.wins, 0);
          const totalAttempts = workers.reduce((s, w) => s + w.wins + w.losses, 0);
          expect(totalWins).toBe(1);
          expect(totalAttempts).toBe(attempts * processCount);
        }
      ),
      { numRuns: 5, verbose: true }
    );
  }, 90_000);

  it("NativeResume / CC1Settings: gate park then concurrent resume consumes once", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 8, max: 32 }),
        fc.constantFrom(
          {
            toolName: WRITE_TOOL,
            args: { set: { evidenceDetail: "full" } },
          },
          {
            toolName: DESTRUCTIVE_TOOL,
            args: { payload: "once" },
          }
        ),
        async (n, tool) => {
          const home = await mkdtemp(join(tmpdir(), "clawql-p3-native-"));
          process.env.CLAWQL_HOME = home;
          process.env.CLAWQL_PENDING_STORE = "sqlite";
          process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
          process.env.CLAWQL_WORM_ENABLED = "1";
          process.env.CLAWQL_WORM_LOCAL = "memory";
          process.env.CLAWQL_WORM_REMOTE = "memory";
          process.env.CLAWQL_WORM_SESSION_ID = "p3-native";
          process.env.CLAWQL_WORM_RECONCILE_MS = "0";
          resetPendingSqliteCacheForTests();
          await Effect.runPromise(resetProcessWormForTests());
          const trail = await Effect.runPromise(bootProcessWormFromEnvEffect());
          expect(trail).not.toBeNull();

          const { executionId, bindArgs } = await parkApproveViaGate(
            home,
            tool.toolName,
            tool.args
          );
          const args = { ...bindArgs, approvedExecutionId: executionId };
          const results = await Promise.all(
            Array.from({ length: n }, () =>
              gateNativeToolBeforeInvoke({
                toolName: tool.toolName,
                args,
                env: process.env,
              })
            )
          );
          const allows = results.filter((r) => !r.blocked);
          expect(allows).toHaveLength(1);
          if (!allows[0]!.blocked) {
            expect(allows[0]!.consumedExecutionId).toBe(executionId);
          }
          expect((await loadPendingExecution(executionId, home))?.status).toBe("outcome_unknown");
          const consumedEvents = (await Effect.runPromise(trail!.query({}))).filter(
            (e) =>
              e.type === "MANDATE_CONSUMED" &&
              (e.metadata as { executionId?: string } | undefined)?.executionId === executionId
          );
          expect(consumedEvents).toHaveLength(1);
        }
      ),
      { numRuns: 6, verbose: true }
    );
  }, 60_000);

  it("NativeResume MP: two OS processes + shared SQLite WORM → one MANDATE_CONSUMED", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 8, max: 20 }), async (attempts) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p3-native-mp-"));
        const wormPath = join(home, "worm", "shared-worm.sqlite");
        process.env.CLAWQL_HOME = home;
        process.env.CLAWQL_PENDING_STORE = "sqlite";
        process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
        process.env.CLAWQL_WORM_ENABLED = "1";
        process.env.CLAWQL_WORM_LOCAL = "sqlite";
        process.env.CLAWQL_WORM_SQLITE_PATH = wormPath;
        process.env.CLAWQL_WORM_REMOTE = "memory";
        process.env.CLAWQL_WORM_RECONCILE_MS = "0";
        resetPendingSqliteCacheForTests();
        await Effect.runPromise(resetProcessWormForTests());

        const bindArgs = { set: { evidenceDetail: "full" } };
        const { executionId } = await parkApproveViaGate(home, WRITE_TOOL, bindArgs);
        resetPendingSqliteCacheForTests();
        await Effect.runPromise(resetProcessWormForTests());

        const startAtMs = Date.now() + 250;
        const workers = await Promise.all(
          ["a", "b"].map((label) =>
            forkWorker(nativeWorkerPath, {
              ...process.env,
              CLAWQL_HOME: home,
              CLAWQL_PENDING_STORE: "sqlite",
              CLAWQL_OPERATION_RISK_ENFORCE: "1",
              CLAWQL_WORM_ENABLED: "1",
              CLAWQL_WORM_LOCAL: "sqlite",
              CLAWQL_WORM_SQLITE_PATH: wormPath,
              CLAWQL_WORM_REMOTE: "memory",
              CLAWQL_WORM_RECONCILE_MS: "0",
              NATIVE_TOOL: WRITE_TOOL,
              NATIVE_ARGS_JSON: JSON.stringify(bindArgs),
              CONSUME_EID: executionId,
              CONSUME_BY: `native-${label}`,
              CONSUME_ATTEMPTS: String(attempts),
              CONSUME_START_AT_MS: String(startAtMs),
            })
          )
        );
        expect(workers[0]!.wins + workers[1]!.wins).toBe(1);
        expect(workers[0]!.wins + workers[0]!.losses + workers[1]!.wins + workers[1]!.losses).toBe(
          attempts * 2
        );
        expect((await loadPendingExecution(executionId, home))?.status).toBe("outcome_unknown");

        await Effect.runPromise(resetProcessWormForTests());
        process.env.CLAWQL_WORM_ENABLED = "1";
        process.env.CLAWQL_WORM_LOCAL = "sqlite";
        process.env.CLAWQL_WORM_SQLITE_PATH = wormPath;
        process.env.CLAWQL_WORM_REMOTE = "memory";
        process.env.CLAWQL_WORM_RECONCILE_MS = "0";
        const trail = await Effect.runPromise(bootProcessWormFromEnvEffect());
        expect(trail).not.toBeNull();
        const consumedEvents = (await Effect.runPromise(trail!.query({}))).filter(
          (e) =>
            e.type === "MANDATE_CONSUMED" &&
            (e.metadata as { executionId?: string } | undefined)?.executionId === executionId
        );
        expect(consumedEvents).toHaveLength(1);
      }),
      { numRuns: 4, verbose: true }
    );
  }, 120_000);

  it("RedriveCAS: K concurrent retry_with_key → exactly one claim (sqlite / file)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 8, max: 32 }),
        fc.constantFrom("sqlite", "file"),
        async (k, store) => {
          const home = await mkdtemp(join(tmpdir(), "clawql-p3-redrive-"));
          process.env.CLAWQL_HOME = home;
          process.env.CLAWQL_PENDING_STORE = store;
          resetPendingSqliteCacheForTests();

          const parked = await parkApprove(
            home,
            "createItem",
            { name: "n" },
            {
              idempotencyCapable: true,
            }
          );
          const consumed = await tryConsumeApprovedMandate({
            executionId: parked.executionId,
            argsHash: parked.argsHash,
            home,
          });
          expect(consumed?.status).toBe("outcome_unknown");

          const results = await Promise.allSettled(
            Array.from({ length: k }, () =>
              resolvePendingOutcomeUnknown(parked.executionId, "retry_with_key", home)
            )
          );
          const wins = results.filter((r) => r.status === "fulfilled");
          const losses = results.filter((r) => r.status === "rejected");
          expect(wins).toHaveLength(1);
          expect(losses).toHaveLength(k - 1);
          for (const loss of losses) {
            expect((loss as PromiseRejectedResult).reason?.message ?? String(loss)).toMatch(
              /already claimed|not redriveable/i
            );
          }
          const after = await loadPendingExecution(parked.executionId, home);
          expect(after?.redriveClaimedAt).toBeTruthy();
          expect(after?.status).toBe("outcome_unknown");
        }
      ),
      { numRuns: 6, verbose: true }
    );
  }, 60_000);

  it("RedriveCAS: non-idempotencyCapable refuses; never second consume", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p3-redrive-incapable-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_PENDING_STORE = "sqlite";
    resetPendingSqliteCacheForTests();

    const parked = await parkApprove(
      home,
      "createItem",
      { name: "n" },
      {
        idempotencyCapable: false,
      }
    );
    const consumed = await tryConsumeApprovedMandate({
      executionId: parked.executionId,
      argsHash: parked.argsHash,
      home,
    });
    expect(consumed?.status).toBe("outcome_unknown");

    await expect(
      resolvePendingOutcomeUnknown(parked.executionId, "retry_with_key", home)
    ).rejects.toThrow(/not idempotency-capable/i);

    const second = await tryConsumeApprovedMandate({
      executionId: parked.executionId,
      argsHash: parked.argsHash,
      home,
    });
    expect(second).toBeNull();
    expect((await loadPendingExecution(parked.executionId, home))?.status).toBe("outcome_unknown");
  });

  it("RedriveCAS: after markPendingCompleted, redrive/resolve refuse and claims clear", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p3-redrive-done-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_PENDING_STORE = "sqlite";
    resetPendingSqliteCacheForTests();

    const parked = await parkApprove(
      home,
      "createItem",
      { name: "n" },
      {
        idempotencyCapable: true,
      }
    );
    await tryConsumeApprovedMandate({
      executionId: parked.executionId,
      argsHash: parked.argsHash,
      home,
    });
    const claimed = await resolvePendingOutcomeUnknown(parked.executionId, "retry_with_key", home);
    expect(claimed.redriveClaimedAt).toBeTruthy();

    const finalized = await markPendingCompleted(parked.executionId, { ok: true }, home);
    expect(finalized.status).toBe("completed");
    expect(finalized.redriveClaimedAt).toBeNull();
    expect(finalized.redriveClaimedBy).toBeNull();

    await expect(
      resolvePendingOutcomeUnknown(parked.executionId, "retry_with_key", home)
    ).rejects.toThrow(/not outcome_unknown/i);
    await expect(
      resolvePendingOutcomeUnknown(parked.executionId, "mark_applied", home)
    ).rejects.toThrow(/not outcome_unknown/i);

    const again = await tryConsumeApprovedMandate({
      executionId: parked.executionId,
      argsHash: parked.argsHash,
      home,
    });
    expect(again).toBeNull();
  });

  it("RedriveCAS MP: two OS processes → exactly one retry_with_key claim", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 8, max: 20 }), async (attempts) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p3-redrive-mp-"));
        process.env.CLAWQL_HOME = home;
        process.env.CLAWQL_PENDING_STORE = "sqlite";
        resetPendingSqliteCacheForTests();

        const parked = await parkApprove(
          home,
          "createItem",
          { name: "n" },
          {
            idempotencyCapable: true,
          }
        );
        await tryConsumeApprovedMandate({
          executionId: parked.executionId,
          argsHash: parked.argsHash,
          home,
        });
        resetPendingSqliteCacheForTests();

        const startAtMs = Date.now() + 250;
        const workers = await Promise.all(
          ["a", "b"].map((label) =>
            forkWorker(redriveWorkerPath, {
              ...process.env,
              CLAWQL_HOME: home,
              CLAWQL_PENDING_STORE: "sqlite",
              CONSUME_EID: parked.executionId,
              CONSUME_BY: `redrive-${label}`,
              CONSUME_ATTEMPTS: String(attempts),
              CONSUME_START_AT_MS: String(startAtMs),
            })
          )
        );
        expect(workers[0]!.wins + workers[1]!.wins).toBe(1);
        const after = await loadPendingExecution(parked.executionId, home);
        expect(after?.redriveClaimedAt).toBeTruthy();
        expect(after?.status).toBe("outcome_unknown");
      }),
      { numRuns: 4, verbose: true }
    );
  }, 90_000);

  it("guard: wrong args digest never consumes", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p3-guard-digest-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_PENDING_STORE = "sqlite";
    resetPendingSqliteCacheForTests();

    const parked = await parkApprove(home, "createItem", { name: "n" });
    const bad = await tryConsumeApprovedMandate({
      executionId: parked.executionId,
      argsHash: "sha256:deadbeef",
      home,
    });
    expect(bad).toBeNull();
    expect((await loadPendingExecution(parked.executionId, home))?.status).toBe("approved");
  });

  it("guard: expired mandate never consumes", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-p3-guard-expiry-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_PENDING_STORE = "sqlite";
    resetPendingSqliteCacheForTests();

    const parked = await parkApprove(home, "createItem", { name: "n" });
    const expired = await tryConsumeApprovedMandate({
      executionId: parked.executionId,
      argsHash: parked.argsHash,
      home,
      nowMs: Date.parse("2099-01-01T00:00:00.000Z"),
    });
    expect(expired).toBeNull();
    expect((await loadPendingExecution(parked.executionId, home))?.status).toBe("approved");
  });
});
