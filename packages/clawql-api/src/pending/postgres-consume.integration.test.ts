/**
 * Postgres shared-store consume + redrive — skips unless CLAWQL_PENDING_DATABASE_URL
 * is set (CI job provides it).
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  decidePendingExecution,
  loadPendingExecution,
  parkMandateExecute,
  resolvePendingOutcomeUnknown,
  tryConsumeApprovedMandate,
} from "./pending-execution-service.js";
import {
  pendingDatabaseUrl,
  resetPendingPostgresPoolForTests,
} from "./pending-execution-postgres.js";

const dbUrl = pendingDatabaseUrl();
const workerPath = fileURLToPath(new URL("./multiprocess-consume-worker-pg.mjs", import.meta.url));

describe.skipIf(!dbUrl)("postgres multi-process shared-store consume", () => {
  afterEach(async () => {
    await resetPendingPostgresPoolForTests();
    delete process.env.CLAWQL_PENDING_STORE;
  });

  it("exactly one win across two Node processes sharing Postgres", async () => {
    process.env.CLAWQL_PENDING_STORE = "postgres";
    process.env.CLAWQL_PENDING_DATABASE_URL = dbUrl!;
    await resetPendingPostgresPoolForTests();

    const parked = await parkMandateExecute({
      operationId: "createItem",
      args: { name: "pg-race" },
      risk: {
        level: "MEDIUM",
        policy: "mandate",
        source: "spec-default",
        reason: "HTTP POST",
      },
    });
    await decidePendingExecution(parked.executionId, "approve", {
      approvedBy: { kind: "operator", id: "test-operator" },
    });
    await resetPendingPostgresPoolForTests();

    const runWorker = (label: string) =>
      new Promise<{ wins: number; losses: number }>((resolve, reject) => {
        const child = fork(workerPath, [], {
          env: {
            ...process.env,
            CLAWQL_PENDING_DATABASE_URL: dbUrl!,
            CONSUME_EID: parked.executionId,
            CONSUME_HASH: parked.argsHash,
            CONSUME_BY: label,
            CONSUME_ATTEMPTS: "25",
          },
        });
        let settled = false;
        child.on("message", (msg) => {
          settled = true;
          resolve(msg as { wins: number; losses: number });
        });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (!settled) reject(new Error(`worker ${label} exited ${code}`));
        });
      });

    const [a, b] = await Promise.all([runWorker("pg-a"), runWorker("pg-b")]);
    expect(a.wins + b.wins).toBe(1);
    expect(a.losses + b.losses).toBe(49);
  }, 60_000);

  it("RedriveCAS: K concurrent retry_with_key → exactly one claim (FOR UPDATE)", async () => {
    process.env.CLAWQL_PENDING_STORE = "postgres";
    process.env.CLAWQL_PENDING_DATABASE_URL = dbUrl!;
    await resetPendingPostgresPoolForTests();

    const parked = await parkMandateExecute({
      operationId: "createItem",
      args: { name: "pg-redrive" },
      risk: {
        level: "MEDIUM",
        policy: "mandate",
        source: "spec-default",
        reason: "HTTP POST",
      },
      idempotencyCapable: true,
    });
    await decidePendingExecution(parked.executionId, "approve", {
      approvedBy: { kind: "operator", id: "test-operator" },
    });
    const consumed = await tryConsumeApprovedMandate({
      executionId: parked.executionId,
      argsHash: parked.argsHash,
    });
    expect(consumed?.status).toBe("outcome_unknown");

    const k = 24;
    const results = await Promise.allSettled(
      Array.from({ length: k }, () =>
        resolvePendingOutcomeUnknown(parked.executionId, "retry_with_key")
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
    const after = await loadPendingExecution(parked.executionId);
    expect(after?.redriveClaimedAt).toBeTruthy();
    expect(after?.status).toBe("outcome_unknown");
  }, 60_000);

  it("isolates Company A and Company B pending_executions rows strictly by org_id in live Postgres", async () => {
    process.env.CLAWQL_PENDING_STORE = "postgres";
    process.env.CLAWQL_PENDING_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    await resetPendingPostgresPoolForTests();

    try {
      const { listPendingExecutionIdsEffect } = await import("./pending-execution-store.js");
      const { Effect } = await import("effect");

      const parkedA = await parkMandateExecute({
        operationId: "deleteWidget",
        args: { id: "w-org-a" },
        orgId: "org-alpha",
        home: "/tmp/clawql/orgs/org-alpha",
        risk: {
          level: "HIGH",
          policy: "mandate",
          source: "spec-default",
          reason: "HTTP DELETE",
        },
      });
      await decidePendingExecution(parkedA.executionId, "approve", {
        home: "/tmp/clawql/orgs/org-alpha",
        approvedBy: { kind: "operator", id: "op-alpha" },
      });

      // Org Beta cannot list, read, or consume Org Alpha's execution
      const betaIds = await Effect.runPromise(
        listPendingExecutionIdsEffect("/tmp/clawql/orgs/org-beta")
      );
      expect(betaIds).not.toContain(parkedA.executionId);

      const betaRead = await loadPendingExecution(parkedA.executionId, "/tmp/clawql/orgs/org-beta");
      expect(betaRead).toBeNull();

      const betaConsume = await tryConsumeApprovedMandate({
        executionId: parkedA.executionId,
        argsHash: parkedA.argsHash,
        home: "/tmp/clawql/orgs/org-beta",
      });
      expect(betaConsume).toBeNull();

      // Org Alpha still sees and consumes its own execution
      const alphaConsume = await tryConsumeApprovedMandate({
        executionId: parkedA.executionId,
        argsHash: parkedA.argsHash,
        home: "/tmp/clawql/orgs/org-alpha",
      });
      expect(alphaConsume?.status).toBe("outcome_unknown");
    } finally {
      delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    }
  }, 60_000);
});
