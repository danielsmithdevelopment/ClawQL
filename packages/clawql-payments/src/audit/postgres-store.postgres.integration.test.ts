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
import { sealPaymentWormRecord } from "./chain.js";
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
  /** A store whose user owns the tables but may only read and add entries. */
  const appendOnlyStore = async () => {
    const role = `${schema}_append_only`;
    await admin.query(`CREATE ROLE ${role}`);
    await admin.query(`GRANT USAGE, CREATE ON SCHEMA ${schema} TO ${role}`);
    const asRole = new URL(url);
    asRole.searchParams.set("options", `-c search_path=${schema} -c role=${role}`);
    const rolePool = new pg.Pool({ connectionString: asRole.href, max: 4 });
    cleanups.unshift(async () => {
      await rolePool.end();
      await admin.query(`DROP OWNED BY ${role}`);
      await admin.query(`DROP ROLE ${role}`);
    });
    const store = new PostgresPaymentAuditStore(rolePool);
    await store.append(paid("first"));
    await admin.query(
      `REVOKE UPDATE, DELETE, TRUNCATE ON ${schema}.clawql_payments_audit FROM ${role}`
    );
    await expect(rolePool.query("DELETE FROM clawql_payments_audit")).rejects.toThrow(
      /permission denied/
    );
    return store;
  };
  return {
    pool,
    appendOnlyStore,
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

  it.each([
    { user: "with all rights", appendOnly: false },
    { user: "that may only read and add entries", appendOnly: true },
  ])(
    "loses no entry of a user $user to a server on the earlier version",
    async ({ appendOnly }) => {
      const { store: ownerStore, pool, appendOnlyStore } = await newLog();
      const store = appendOnly ? await appendOnlyStore() : ownerStore;
      if (!appendOnly) await store.append(paid("first"));
      /** Reads the head and saves without the lock, as versions before this one do. */
      const appendWithoutLock = async (id: string) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const head = await client.query(
            "SELECT seq, last_hash FROM clawql_payments_audit_meta WHERE id = 1"
          );
          const record = sealPaymentWormRecord({
            entry: paid(id),
            seq: Number(head.rows[0].seq) + 1,
            prev_hash: head.rows[0].last_hash,
          });
          await client.query("INSERT INTO clawql_payments_audit (seq, record) VALUES ($1, $2)", [
            record.seq,
            JSON.stringify(record),
          ]);
          await client.query("UPDATE clawql_payments_audit_meta SET seq = $1, last_hash = $2", [
            record.seq,
            record.hash,
          ]);
          await client.query("COMMIT");
          return id;
        } catch {
          await client.query("ROLLBACK");
          return null;
        } finally {
          client.release();
        }
      };
      const working = { now: true };
      // Two writers without a pause always have the next number ready, so only the table lock
      // helps. Without it, a writer that pauses for a moment leaves room for a new try.
      const earlier = (appendOnly ? ["a"] : ["a", "b"]).map(async (server) => {
        const saved: string[] = [];
        for (let i = 0; working.now; i += 1) {
          const id = await appendWithoutLock(`earlier-${server}${i}`);
          if (id) saved.push(id);
          if (appendOnly) await new Promise((resolve) => setTimeout(resolve, 2));
        }
        return saved;
      });
      const ours = Array.from({ length: 300 }, (_, i) => `ours-${i}`);
      try {
        for (const id of ours) await store.append(paid(id));
      } finally {
        working.now = false;
        await Promise.all(earlier);
      }
      const theirs = (await Promise.all(earlier)).flat();
      expect(theirs.length).toBeGreaterThan(0);
      expect((await savedIds(store)).sort()).toEqual(["first", ...ours, ...theirs].sort());
      const check = await store.verify();
      expect(check.issues.filter((issue) => !issue.reason.startsWith("hash mismatch"))).toEqual([]);
    },
    60_000
  );

  it("says what is wrong when it cannot hold such a server back", async () => {
    const { pool, appendOnlyStore } = await newLog();
    const store = await appendOnlyStore();
    await pool.query(`
      CREATE FUNCTION always_taken() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE unique_violation USING TABLE = 'clawql_payments_audit'; END $$;
      CREATE TRIGGER always_taken BEFORE INSERT ON clawql_payments_audit
        FOR EACH ROW EXECUTE FUNCTION always_taken()`);
    await expect(store.append(paid("lost"))).rejects.toThrow(
      /earlier version.*Stop that server.*may not lock the table clawql_payments_audit/
    );
  });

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
