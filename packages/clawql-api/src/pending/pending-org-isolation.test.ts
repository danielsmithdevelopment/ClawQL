import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { runWithMcpRequestContext } from "clawql-core";
import {
  deletePendingPostgresEffect,
  listPendingPostgresIdsEffect,
  readPendingPostgresEffect,
  resetPendingPostgresPoolForTests,
  setPendingPostgresPoolForTests,
  tryClaimOutcomeUnknownRedrivePostgresEffect,
  tryConsumeApprovedPostgresEffect,
  updatePendingPostgresStatusEffect,
  writePendingPostgresEffect,
  type PendingPgPool,
} from "./pending-execution-postgres.js";
import {
  deletePendingSqliteEffect,
  listPendingSqliteIdsEffect,
  readPendingSqliteEffect,
  resetPendingSqliteCacheForTests,
  tryConsumeApprovedSqliteEffect,
  writePendingSqliteEffect,
} from "./pending-execution-sqlite.js";
import type { PendingExecutionRecord } from "./pending-execution-types.js";
import { resolvePendingOrgId } from "./pending-org.js";

type StoredRow = {
  execution_id: string;
  org_id: string;
  payload_json: PendingExecutionRecord;
  status: string;
  args_hash: string;
  expires_at: Date;
  consumed_at: Date | null;
  consumed_by: string | null;
  last_error: string | null;
};

function createFakePendingPool(opts: { preMigrated?: boolean } = {}) {
  const rows = new Map<string, StoredRow>();
  const statements: string[] = [];
  let hasTable = opts.preMigrated === true;
  let hasOrgId = opts.preMigrated === true;

  const execute = async (
    text: string,
    params: unknown[] = []
  ): Promise<{ rows: unknown[]; rowCount: number | null }> => {
    const sql = text.replace(/\s+/g, " ").trim();
    statements.push(sql);

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("to_regclass")) {
      return { rows: [{ exists: hasTable }], rowCount: 1 };
    }
    if (sql.includes("information_schema.columns")) {
      return { rows: hasOrgId ? [{ ok: 1 }] : [], rowCount: hasOrgId ? 1 : 0 };
    }
    if (sql.includes("CREATE TABLE IF NOT EXISTS pending_executions")) {
      hasTable = true;
      hasOrgId = true;
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("ALTER TABLE pending_executions ADD COLUMN")) {
      hasOrgId = true;
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("INSERT INTO pending_executions")) {
      const [
        id,
        orgId,
        payloadStr,
        status,
        argsHash,
        expiresAt,
        consumedAt,
        consumedBy,
        lastError,
      ] = params as [
        string,
        string,
        string,
        string,
        string,
        string,
        string | null,
        string | null,
        string | null,
      ];
      const existing = rows.get(id);
      if (existing && existing.org_id !== orgId) {
        // Simulates ON CONFLICT ... WHERE pending_executions.org_id = EXCLUDED.org_id -> 0 rows
        return { rows: [], rowCount: 0 };
      }
      rows.set(id, {
        execution_id: id,
        org_id: orgId,
        payload_json: JSON.parse(payloadStr) as PendingExecutionRecord,
        status,
        args_hash: argsHash,
        expires_at: new Date(expiresAt),
        consumed_at: consumedAt ? new Date(consumedAt) : null,
        consumed_by: consumedBy,
        last_error: lastError,
      });
      return { rows: [], rowCount: 1 };
    }
    if (
      sql.startsWith(
        "SELECT payload_json FROM pending_executions WHERE execution_id = $1 AND org_id = $2"
      )
    ) {
      const [id, orgId] = params as [string, string];
      const row = rows.get(id);
      if (!row || row.org_id !== orgId) return { rows: [], rowCount: 0 };
      return { rows: [{ payload_json: row.payload_json }], rowCount: 1 };
    }
    if (sql.startsWith("SELECT execution_id FROM pending_executions WHERE org_id = $1")) {
      const [orgId] = params as [string];
      const matching = [...rows.values()]
        .filter((r) => r.org_id === orgId)
        .sort((a, b) => a.execution_id.localeCompare(b.execution_id))
        .map((r) => ({ execution_id: r.execution_id }));
      return { rows: matching, rowCount: matching.length };
    }
    if (sql.startsWith("UPDATE pending_executions SET status = 'outcome_unknown'")) {
      const [consumedBy, id, argsHash, nowParam, orgId] = params as [
        string,
        string,
        string,
        string | null,
        string,
      ];
      const row = rows.get(id);
      const now = nowParam ? new Date(nowParam) : new Date();
      if (
        !row ||
        row.org_id !== orgId ||
        row.status !== "approved" ||
        row.args_hash !== argsHash ||
        row.expires_at.getTime() <= now.getTime()
      ) {
        return { rows: [], rowCount: 0 };
      }
      row.status = "outcome_unknown";
      row.consumed_at = now;
      row.consumed_by = consumedBy;
      row.last_error = null;
      return {
        rows: [
          {
            execution_id: row.execution_id,
            payload_json: row.payload_json,
            consumed_at: row.consumed_at,
            consumed_by: row.consumed_by,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.startsWith("UPDATE pending_executions SET payload_json = $1::jsonb")) {
      const [payloadStr, id, orgId] = params as [string, string, string];
      const row = rows.get(id);
      if (!row || row.org_id !== orgId) return { rows: [], rowCount: 0 };
      row.payload_json = JSON.parse(payloadStr) as PendingExecutionRecord;
      row.status = row.payload_json.status;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("DELETE FROM pending_executions WHERE execution_id = $1 AND org_id = $2")) {
      const [id, orgId] = params as [string, string];
      const row = rows.get(id);
      if (!row || row.org_id !== orgId) return { rows: [], rowCount: 0 };
      rows.delete(id);
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in test fake: ${sql}`);
  };

  const pool: PendingPgPool = {
    query: execute,
    connect: async () => ({
      query: execute,
      release: () => undefined,
    }),
    end: async () => undefined,
  };

  return { pool, rows, statements };
}

function makeRecord(overrides: Partial<PendingExecutionRecord> = {}): PendingExecutionRecord {
  return {
    version: 1,
    executionId: "pex_0000000000000001",
    orgId: "org-a",
    operationId: "deleteWidget",
    args: { id: "w-1" },
    fields: null,
    where: null,
    argsHash: "hash-abc",
    risk: { level: "HIGH", policy: "mandate", source: "spec-default", reason: "DELETE" },
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    approvedAt: null,
    completedAt: null,
    lastError: null,
    consumedAt: null,
    consumedBy: null,
    idempotencyCapable: true,
    redriveClaimedAt: null,
    redriveClaimedBy: null,
    ...overrides,
  };
}

describe("pending_executions org_id tenant isolation", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await resetPendingPostgresPoolForTests();
    resetPendingSqliteCacheForTests();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it("isolates Postgres reads, writes, lists, consumes, redrives, and deletes strictly by org_id", async () => {
    const fake = createFakePendingPool();
    setPendingPostgresPoolForTests(fake.pool);
    const hostedEnv: NodeJS.ProcessEnv = { CLAWQL_MANAGED_MULTI_TENANT: "1" };

    const recA = makeRecord({ executionId: "pex_aaaaaaaaaaaaaaaa", orgId: "org-a" });
    const recB = makeRecord({ executionId: "pex_bbbbbbbbbbbbbbbb", orgId: "org-b" });

    await Effect.runPromise(writePendingPostgresEffect(recA, hostedEnv, { orgId: "org-a" }));
    await Effect.runPromise(writePendingPostgresEffect(recB, hostedEnv, { orgId: "org-b" }));

    // List only sees own org
    expect(
      await Effect.runPromise(listPendingPostgresIdsEffect(hostedEnv, { orgId: "org-a" }))
    ).toEqual(["pex_aaaaaaaaaaaaaaaa"]);
    expect(
      await Effect.runPromise(listPendingPostgresIdsEffect(hostedEnv, { orgId: "org-b" }))
    ).toEqual(["pex_bbbbbbbbbbbbbbbb"]);

    // Org B cannot read Org A's execution
    expect(
      await Effect.runPromise(
        readPendingPostgresEffect("pex_aaaaaaaaaaaaaaaa", hostedEnv, { orgId: "org-b" })
      )
    ).toBeNull();

    // Org B cannot overwrite Org A's execution
    await expect(
      Effect.runPromise(
        writePendingPostgresEffect({ ...recA, orgId: "org-b", status: "approved" }, hostedEnv, {
          orgId: "org-b",
        })
      )
    ).rejects.toThrow(/Cross-tenant write refused/);

    // Org A approves its own execution; Org B still cannot consume it even with exact executionId + argsHash
    await Effect.runPromise(
      updatePendingPostgresStatusEffect(
        "pex_aaaaaaaaaaaaaaaa",
        { status: "approved", approvedAt: new Date().toISOString() },
        hostedEnv,
        { orgId: "org-a" }
      )
    );
    expect(
      await Effect.runPromise(
        tryConsumeApprovedPostgresEffect(
          "pex_aaaaaaaaaaaaaaaa",
          { argsHash: "hash-abc" },
          hostedEnv,
          { orgId: "org-b" }
        )
      )
    ).toBeNull();

    // Org A consumes its own execution
    const consumed = await Effect.runPromise(
      tryConsumeApprovedPostgresEffect(
        "pex_aaaaaaaaaaaaaaaa",
        { argsHash: "hash-abc" },
        hostedEnv,
        { orgId: "org-a" }
      )
    );
    expect(consumed?.status).toBe("outcome_unknown");

    // Org B cannot claim redrive on Org A's outcome_unknown execution
    expect(
      await Effect.runPromise(
        tryClaimOutcomeUnknownRedrivePostgresEffect("pex_aaaaaaaaaaaaaaaa", "attacker", hostedEnv, {
          orgId: "org-b",
        })
      )
    ).toBeNull();

    // Org B cannot delete Org A's execution
    await Effect.runPromise(
      deletePendingPostgresEffect("pex_aaaaaaaaaaaaaaaa", hostedEnv, { orgId: "org-b" })
    );
    expect(
      await Effect.runPromise(
        readPendingPostgresEffect("pex_aaaaaaaaaaaaaaaa", hostedEnv, { orgId: "org-a" })
      )
    ).not.toBeNull();
  });

  it("fails closed in hosted mode when org_id is missing or home/context disagree", async () => {
    const hostedEnv: NodeJS.ProcessEnv = { CLAWQL_MANAGED_MULTI_TENANT: "1" };

    expect(() => resolvePendingOrgId({ env: hostedEnv })).toThrow(/org_id is required/);

    expect(() =>
      runWithMcpRequestContext({ orgId: "org-a" }, () =>
        resolvePendingOrgId({ home: "/tmp/clawql/orgs/org-b", env: hostedEnv })
      )
    ).toThrow(/Cross-tenant org_id mismatch/);

    const fake = createFakePendingPool();
    setPendingPostgresPoolForTests(fake.pool);
    await expect(Effect.runPromise(listPendingPostgresIdsEffect(hostedEnv))).rejects.toThrow(
      /org_id is required/
    );
  });

  it("skips DDL on least-privilege app roles when pending_executions already has org_id", async () => {
    const fake = createFakePendingPool({ preMigrated: true });
    setPendingPostgresPoolForTests(fake.pool);
    const hostedEnv: NodeJS.ProcessEnv = { CLAWQL_MANAGED_MULTI_TENANT: "1" };

    const ids = await Effect.runPromise(
      listPendingPostgresIdsEffect(hostedEnv, { orgId: "org-a" })
    );
    expect(ids).toEqual([]);
    expect(fake.statements.some((s) => s.includes("CREATE TABLE"))).toBe(false);
    expect(fake.statements.some((s) => s.includes("ALTER TABLE"))).toBe(false);
  });

  it("isolates SQLite pending_executions by org_id when sharing a db path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-pending-sqlite-iso-"));
    dirs.push(dir);

    const recA = makeRecord({
      executionId: "pex_sqlite_aaaaaaa1",
      orgId: "org-a",
      status: "approved",
    });
    await Effect.runPromise(writePendingSqliteEffect(recA, dir, "org-a"));

    expect(await Effect.runPromise(listPendingSqliteIdsEffect(dir, "org-a"))).toEqual([
      "pex_sqlite_aaaaaaa1",
    ]);
    expect(await Effect.runPromise(listPendingSqliteIdsEffect(dir, "org-b"))).toEqual([]);
    expect(
      await Effect.runPromise(readPendingSqliteEffect("pex_sqlite_aaaaaaa1", dir, "org-b"))
    ).toBeNull();
    expect(
      await Effect.runPromise(
        tryConsumeApprovedSqliteEffect(
          "pex_sqlite_aaaaaaa1",
          { argsHash: "hash-abc" },
          dir,
          "org-b"
        )
      )
    ).toBeNull();

    await Effect.runPromise(deletePendingSqliteEffect("pex_sqlite_aaaaaaa1", dir, "org-b"));
    expect(
      await Effect.runPromise(readPendingSqliteEffect("pex_sqlite_aaaaaaa1", dir, "org-a"))
    ).not.toBeNull();
  });

  it("loads parked execution by explicit orgId outside ALS after parking under tenantId context", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-pending-als-org-"));
    dirs.push(dir);
    const { loadPendingExecution, parkMandateExecute } =
      await import("./pending-execution-service.js");

    const parked = await runWithMcpRequestContext(
      { sessionId: "grpc:sub-1", tenantId: "tenant-g4", sub: "sub-1" },
      () =>
        parkMandateExecute({
          operationId: "patchItem",
          args: { id: "g4-item" },
          risk: { level: "HIGH", policy: "mandate", source: "spec-default", reason: "PATCH" },
          home: dir,
        })
    );

    // Out-of-ALS caller passing the tenant orgId sees the parked record.
    const found = await loadPendingExecution(parked.executionId, dir, "tenant-g4");
    expect(found?.status).toBe("pending");
    expect(found?.orgId).toBe("tenant-g4");

    // Different tenant cannot read it.
    expect(await loadPendingExecution(parked.executionId, dir, "tenant-other")).toBeNull();
  });
});
