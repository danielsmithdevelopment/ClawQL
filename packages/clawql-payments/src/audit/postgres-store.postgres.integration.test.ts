/**
 * The Postgres payments audit log with several real processes writing to it,
 * and with processes killed at random moments. Each test uses its own schema.
 */
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

import {
  appendFromManyProcesses,
  appendWithRandomKills,
} from "../../../../scripts/testing/audit-append/run.mjs";
import { buildStripeInvoicePaidEntry } from "./events.js";
import { lockPaymentsAuditTables } from "./postgres-migrations.js";
import { PostgresPaymentAuditStore } from "./postgres-store.js";

const databaseUrl =
  process.env.CLAWQL_PAYMENTS_DATABASE_URL?.trim() ||
  process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL?.trim();

const script = fileURLToPath(
  new URL("../../testdata/payments-audit-append-worker.ts", import.meta.url)
);

const cleanups: (() => Promise<void>)[] = [];

async function newLog() {
  const schema = `payments_audit_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new pg.Pool({ connectionString: url.href, max: 4 });
  cleanups.push(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return {
    pool,
    store: new PostgresPaymentAuditStore(pool),
    env: {
      CLAWQL_PAYMENTS_AUDIT_STORE: "postgres",
      CLAWQL_PAYMENTS_DATABASE_URL: url.href,
      CLAWQL_MANAGED_MULTI_TENANT: "",
    },
  };
}

const paid = (tenantId: string) => buildStripeInvoicePaidEntry({ tenantId, amountUsd: 1 });

const savedIds = async (store: PostgresPaymentAuditStore) =>
  (await store.list(1_000_000)).map((entry) => String(entry.payload.tenant_id));

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

describe.skipIf(!databaseUrl)("Postgres payments audit log with several processes", () => {
  it("saves every entry when processes start together on an empty database", async () => {
    const { store, env } = await newLog();
    const { saved, failed } = await appendFromManyProcesses({
      script,
      env,
      workers: 6,
      perWorker: 40,
    });
    expect(failed).toEqual([]);
    expect(saved).toHaveLength(240);
    expect((await savedIds(store)).sort()).toEqual([...saved].sort());
    expect(await store.verify()).toMatchObject({ ok: true, records: 240 });
  }, 120_000);

  it("keeps every reported entry, and keeps accepting new ones, when processes are killed", async () => {
    const { store, env } = await newLog();
    const { saved, failed } = await appendWithRandomKills({ script, env, workers: 4, kills: 25 });
    expect(failed).toEqual([]);
    const stored = await savedIds(store);
    expect(new Set(stored).size).toBe(stored.length);
    expect(saved.filter((id) => !stored.includes(id))).toEqual([]);

    await store.append(paid("after-kills"));
    const check = await store.verify();
    expect(check.issues).toEqual([]);
    expect(check.records).toBeGreaterThan(saved.length);
  }, 180_000);

  it("continues when another writer stops responding while it holds the lock", async () => {
    const { store, pool } = await newLog();
    await store.append(paid("before"));
    const stuck = await pool.connect();
    stuck.on("error", () => undefined);
    try {
      await stuck.query("BEGIN");
      await lockPaymentsAuditTables(stuck);
      await store.append(paid("after"));
      await expect(stuck.query("SELECT 1")).rejects.toThrow();
    } finally {
      stuck.release(true);
    }
    expect(await savedIds(store)).toEqual(["before", "after"]);
    expect(await store.verify()).toMatchObject({ ok: true, records: 2 });
  }, 40_000);

  it("reports a write that the database refuses, and saves the next one", async () => {
    const { store, pool } = await newLog();
    await store.append(paid("one"));
    await pool.query("ALTER TABLE clawql_payments_audit ADD CONSTRAINT refuse_all CHECK (seq < 2)");
    await expect(store.append(paid("refused"))).rejects.toThrow(/violates check constraint/);
    await pool.query("ALTER TABLE clawql_payments_audit DROP CONSTRAINT refuse_all");
    await store.append(paid("two"));
    expect(await savedIds(store)).toEqual(["one", "two"]);
    expect((await store.verify()).ok).toBe(true);
  });

  it("still fails the check after an entry was edited or the newest was removed", async () => {
    for (const damage of [
      `UPDATE clawql_payments_audit SET record = jsonb_set(record, '{payload,amount_usd}', '9') WHERE seq = 2`,
      `DELETE FROM clawql_payments_audit WHERE seq = 3`,
    ]) {
      const { store, pool } = await newLog();
      for (const id of ["one", "two", "three"]) await store.append(paid(id));
      await pool.query(damage);
      await store.append(paid("four"));
      expect((await store.verify()).ok).toBe(false);
    }
  });
});
