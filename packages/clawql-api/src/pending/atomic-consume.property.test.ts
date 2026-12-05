/**
 * P3 — Atomic consume, at most once (fast-check).
 *
 * Park+approve once, then race N consumers. Exactly one consume wins; status is
 * `outcome_unknown`; at most one `MANDATE_CONSUMED` when WORM is on.
 *
 * Paths covered:
 * - `tryConsumeApprovedMandate` (catalog resume / store CAS)
 * - Multiprocess SQLite SQL workers (`multiprocess-consume-worker.mjs`)
 * - Native resume: `gateNativeToolBeforeInvoke` → `tryConsumeApprovedMandate`
 *   including `clawql_settings_update` (CC1 / requireMandatePark)
 * - Multiprocess native gate (`multiprocess-native-resume-worker.mjs`)
 *
 * Named regression seeds: FileCAS / SqliteMP / NativeResume / CC1Settings.
 * Seed is logged by fast-check on failure; shrinking stays on (default).
 */
import { fork } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { bootProcessWormFromEnvEffect, resetProcessWormForTests } from "clawql-audit";
import { gateNativeToolBeforeInvoke } from "../governance/native-tool-gate.js";
import {
  decidePendingExecution,
  loadPendingExecution,
  parkMandateExecute,
  tryConsumeApprovedMandate,
} from "./pending-execution-service.js";
import { pendingSqlitePath, resetPendingSqliteCacheForTests } from "./pending-execution-store.js";

const sqlWorkerPath = fileURLToPath(new URL("./multiprocess-consume-worker.mjs", import.meta.url));
const nativeWorkerPath = fileURLToPath(
  new URL("./multiprocess-native-resume-worker.mjs", import.meta.url)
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
}

function riskFor(toolName: string, kindLabel: string) {
  return {
    level: (toolName === WRITE_TOOL ? "MEDIUM" : "HIGH") as "MEDIUM" | "HIGH",
    policy: "mandate" as const,
    source: "mcp-annotation" as const,
    reason: `native tool ${toolName} (${kindLabel})`,
  };
}

async function parkApprove(
  home: string,
  operationId: string,
  args: Record<string, unknown>,
  risk = {
    level: "MEDIUM" as const,
    policy: "mandate" as const,
    source: "spec-default" as const,
    reason: "HTTP POST",
  }
) {
  const parked = await parkMandateExecute({
    operationId,
    args,
    risk,
    home,
  });
  await decidePendingExecution(parked.executionId, "approve", {
    home,
    approvedBy: { kind: "operator", id: "test-operator" },
  });
  return parked;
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

describe("P3 atomic consume properties (fast-check)", () => {
  afterEach(async () => {
    await cleanupEnv();
  });

  it("N concurrent tryConsumeApprovedMandate: exactly one win (SqliteMP / FileCAS class)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 8, max: 40 }), async (n) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p3-consume-"));
        process.env.CLAWQL_HOME = home;
        process.env.CLAWQL_PENDING_STORE = "sqlite";
        process.env.CLAWQL_WORM_ENABLED = "1";
        process.env.CLAWQL_WORM_LOCAL = "memory";
        process.env.CLAWQL_WORM_REMOTE = "memory";
        process.env.CLAWQL_WORM_SESSION_ID = "p3-consume";
        process.env.CLAWQL_WORM_RECONCILE_MS = "0";
        resetPendingSqliteCacheForTests();
        // Process WORM boot is idempotent; reset per fc iteration or MANDATE_CONSUMED accumulates.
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
            (e.metadata as { executionId?: string } | undefined)?.executionId === parked.executionId
        );
        expect(consumedEvents).toHaveLength(1);
      }),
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

  it("NativeResume / CC1Settings: concurrent gateNativeToolBeforeInvoke consumes once", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 8, max: 32 }),
        fc.constantFrom(
          {
            toolName: WRITE_TOOL,
            args: { set: { evidenceDetail: "full" } },
            kindLabel: "write",
          },
          {
            toolName: DESTRUCTIVE_TOOL,
            args: { payload: "once" },
            kindLabel: "destructive",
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

          const parked = await parkApprove(
            home,
            `native.${tool.toolName}`,
            tool.args,
            riskFor(tool.toolName, tool.kindLabel)
          );
          const args = { ...tool.args, approvedExecutionId: parked.executionId };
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
            expect(allows[0]!.consumedExecutionId).toBe(parked.executionId);
          }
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
      { numRuns: 6, verbose: true }
    );
  }, 60_000);

  it("NativeResume MP: two OS processes through gateNativeToolBeforeInvoke", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 8, max: 20 }), async (attempts) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p3-native-mp-"));
        process.env.CLAWQL_HOME = home;
        process.env.CLAWQL_PENDING_STORE = "sqlite";
        process.env.CLAWQL_OPERATION_RISK_ENFORCE = "1";
        resetPendingSqliteCacheForTests();

        const bindArgs = { set: { evidenceDetail: "full" } };
        const parked = await parkApprove(
          home,
          `native.${WRITE_TOOL}`,
          bindArgs,
          riskFor(WRITE_TOOL, "write")
        );
        resetPendingSqliteCacheForTests();

        const startAtMs = Date.now() + 250;
        const workers = await Promise.all(
          ["a", "b"].map((label) =>
            forkWorker(nativeWorkerPath, {
              ...process.env,
              CLAWQL_HOME: home,
              CLAWQL_PENDING_STORE: "sqlite",
              CLAWQL_OPERATION_RISK_ENFORCE: "1",
              NATIVE_TOOL: WRITE_TOOL,
              NATIVE_ARGS_JSON: JSON.stringify(bindArgs),
              CONSUME_EID: parked.executionId,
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
        expect((await loadPendingExecution(parked.executionId, home))?.status).toBe(
          "outcome_unknown"
        );
      }),
      { numRuns: 4, verbose: true }
    );
  }, 90_000);

  it("guards: digest mismatch and expiry never consume", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (useExpiry) => {
        const home = await mkdtemp(join(tmpdir(), "clawql-p3-guard-"));
        process.env.CLAWQL_HOME = home;
        process.env.CLAWQL_PENDING_STORE = "sqlite";
        resetPendingSqliteCacheForTests();

        const parked = await parkApprove(home, "createItem", { name: "n" });
        if (useExpiry) {
          const expired = await tryConsumeApprovedMandate({
            executionId: parked.executionId,
            argsHash: parked.argsHash,
            home,
            nowMs: Date.parse("2099-01-01T00:00:00.000Z"),
          });
          expect(expired).toBeNull();
        } else {
          const bad = await tryConsumeApprovedMandate({
            executionId: parked.executionId,
            argsHash: "sha256:deadbeef",
            home,
          });
          expect(bad).toBeNull();
        }
        expect((await loadPendingExecution(parked.executionId, home))?.status).toBe("approved");
      }),
      { numRuns: 6, verbose: true }
    );
  });
});
