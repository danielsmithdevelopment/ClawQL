import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  listPendingSqliteIdsEffect,
  readPendingSqliteEffect,
  resetPendingSqliteCacheForTests,
  tryConsumeApprovedSqliteEffect,
  writePendingSqliteEffect,
} from "./pending-execution-sqlite.js";
import type { PendingExecutionRecord } from "./pending-execution-types.js";

const ID = "pex_0123456789abcdef";
let root: string;

beforeEach(async () => {
  resetPendingSqliteCacheForTests();
  root = await mkdtemp(join(tmpdir(), "clawql-pending-handles-"));
});

afterEach(async () => {
  resetPendingSqliteCacheForTests();
  await rm(root, { recursive: true, force: true });
});

const homeOf = (org: string): string => join(root, "orgs", org);

function approved(org: string): PendingExecutionRecord {
  return {
    version: 1,
    executionId: ID,
    orgId: org,
    operationId: "createItem",
    args: { name: org },
    fields: null,
    where: null,
    argsHash: "hash",
    risk: { level: "HIGH", policy: "mandate", source: "spec-default", reason: "test" },
    status: "approved",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    approvedAt: new Date().toISOString(),
    completedAt: null,
    lastError: null,
    consumedAt: null,
    consumedBy: null,
    idempotencyCapable: false,
    redriveClaimedAt: null,
    redriveClaimedBy: null,
  };
}

/** SQLite keeps `-wal` and `-shm` beside a database for as long as a handle is open. */
async function homesWithOpenHandle(orgs: readonly string[]): Promise<string[]> {
  const open: string[] = [];
  for (const org of orgs) {
    if ((await readdir(homeOf(org))).some((name) => /-(wal|shm)$/.test(name))) open.push(org);
  }
  return open;
}

it("closes the last home's database as soon as another home is opened", async () => {
  const orgs = ["alpha", "beta", "gamma"];
  for (const [i, org] of orgs.entries()) {
    await Effect.runPromise(writePendingSqliteEffect(approved(org), homeOf(org), org));
    expect(await homesWithOpenHandle(orgs.slice(0, i + 1))).toEqual([org]);
  }
  await Effect.runPromise(listPendingSqliteIdsEffect(homeOf("alpha"), "alpha"));
  expect(await homesWithOpenHandle(orgs)).toEqual(["alpha"]);

  for (const org of orgs) {
    expect(await Effect.runPromise(readPendingSqliteEffect(ID, homeOf(org), org))).toMatchObject({
      args: { name: org },
      status: "approved",
    });
  }
});

it("consumes each approval once while two homes take turns", async () => {
  const orgs = ["alpha", "beta"];
  for (const org of orgs) {
    await Effect.runPromise(writePendingSqliteEffect(approved(org), homeOf(org), org));
  }
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) => {
      const org = orgs[i % 2]!;
      return Effect.runPromise(
        tryConsumeApprovedSqliteEffect(ID, { argsHash: "hash" }, homeOf(org), org)
      );
    })
  );
  expect(results.flatMap((row) => (row ? [row.orgId] : [])).sort()).toEqual(orgs);
});
