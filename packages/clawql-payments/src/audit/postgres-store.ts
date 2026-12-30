import type pg from "pg";
import {
  PAYMENT_AUDIT_GENESIS_HASH,
  sealPaymentWormRecord,
  toPaymentWormEntry,
  verifyPaymentAuditChain,
  type PaymentAuditVerifyResult,
  type PaymentWormRecord,
} from "./chain.js";
import type { PaymentWormEntry, PaymentWormPayload } from "./events.js";
import {
  lockPaymentsAuditTables,
  runPaymentsAuditPostgresMigrations,
} from "./postgres-migrations.js";
import { getPaymentsAuditPgPool, registerPaymentsAuditPoolShutdownHooks } from "./postgres-pool.js";
import type { PaymentAuditStore } from "./store.js";

type ChainHead = {
  seq: number;
  last_hash: string;
};

function hydrateRecord(raw: unknown): PaymentWormRecord {
  return raw as PaymentWormRecord;
}

/**
 * `jsonb` returns keys shortest first, then in byte order, whatever order they
 * were written in. The hash covers the payload in key order, so seal it in the
 * order it will be read back. Otherwise an untouched entry fails verification.
 */
function inJsonbKeyOrder(payload: PaymentWormPayload): PaymentWormPayload {
  const keys = Object.entries(payload).sort(
    ([a], [b]) =>
      Buffer.byteLength(a) - Buffer.byteLength(b) || Buffer.compare(Buffer.from(a), Buffer.from(b))
  );
  return Object.fromEntries(keys) as PaymentWormPayload;
}

async function readChainHead(client: pg.PoolClient): Promise<ChainHead> {
  const meta = await client.query<{ seq: string; last_hash: string }>(
    `SELECT seq, last_hash FROM clawql_payments_audit_meta WHERE id = 1`
  );
  if (meta.rows.length > 0) {
    return {
      seq: Number(meta.rows[0]!.seq),
      last_hash: meta.rows[0]!.last_hash,
    };
  }

  const last = await client.query<{ seq: string; record: unknown }>(
    `SELECT seq, record FROM clawql_payments_audit ORDER BY seq DESC LIMIT 1`
  );
  if (last.rows.length === 0) {
    return { seq: 0, last_hash: PAYMENT_AUDIT_GENESIS_HASH };
  }
  const record = hydrateRecord(last.rows[0]!.record);
  return { seq: Number(last.rows[0]!.seq), last_hash: record.hash };
}

async function writeChainHead(
  client: pg.PoolClient,
  head: ChainHead & { updated_at: string }
): Promise<void> {
  await client.query(
    `INSERT INTO clawql_payments_audit_meta (id, seq, last_hash, updated_at)
     VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET
       seq = EXCLUDED.seq,
       last_hash = EXCLUDED.last_hash,
       updated_at = EXCLUDED.updated_at`,
    [head.seq, head.last_hash, head.updated_at]
  );
}

/** With the table lock the second try succeeds. More are only needed for a user who may not take it. */
const MAX_APPEND_ATTEMPTS = 20;

/**
 * Waits for inserts that are not committed yet and holds back new ones, also from writers that
 * do not know the advisory lock. They hold no lock while they wait. This needs more than INSERT
 * on the table. A user who may only read and add entries goes on without it.
 */
async function holdBackOtherInserts(client: pg.PoolClient): Promise<boolean> {
  try {
    await client.query("LOCK TABLE clawql_payments_audit IN SHARE ROW EXCLUSIVE MODE");
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "42501") throw error;
    await client.query("ROLLBACK TO SAVEPOINT before_entry");
    return false;
  }
}

function isTakenSequence(error: unknown): boolean {
  const { code, table } = (error ?? {}) as { code?: unknown; table?: unknown };
  return code === "23505" && table === "clawql_payments_audit";
}

export class PostgresPaymentAuditStore implements PaymentAuditStore {
  private migrationsDone = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  private async ensureSchema(): Promise<void> {
    if (this.migrationsDone) return;
    const client = await this.pool.connect();
    try {
      await runPaymentsAuditPostgresMigrations(client);
      this.migrationsDone = true;
    } finally {
      client.release();
    }
  }

  async append(entry: PaymentWormEntry): Promise<PaymentWormRecord> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    // Without a listener, a connection the server closes would end this process.
    const ignoreClosed = (): void => undefined;
    client.on("error", ignoreClosed);
    let failure: Error | undefined;
    try {
      return await this.appendInTransaction(client, entry);
    } catch (error) {
      await client.query("ROLLBACK").catch((cause: Error) => {
        failure = cause;
      });
      throw error;
    } finally {
      client.off("error", ignoreClosed);
      // A connection that could not roll back is broken: close it, do not reuse it.
      client.release(failure);
    }
  }

  private async appendInTransaction(
    client: pg.PoolClient,
    entry: PaymentWormEntry
  ): Promise<PaymentWormRecord> {
    // READ COMMITTED so the head is read after the lock is held, not before.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await lockPaymentsAuditTables(client);
    await client.query("SAVEPOINT before_entry");
    let othersHeldBack = false;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const record = await this.insertNext(client, entry);
        await client.query("COMMIT");
        return record;
      } catch (error) {
        // A server on an earlier version does not take the lock, so during an upgrade it can
        // save the same number first. Nothing of ours was saved then.
        if (!isTakenSequence(error) || othersHeldBack) throw error;
        if (attempt >= MAX_APPEND_ATTEMPTS) {
          throw new Error(
            "Payments audit entry not saved: another server took the next number first, " +
              `${attempt} times in a row. It probably runs an earlier version, which does not ` +
              "take the lock. Stop that server. It cannot be held back from here, because this " +
              "database user may not lock the table clawql_payments_audit.",
            { cause: error }
          );
        }
        await client.query("ROLLBACK TO SAVEPOINT before_entry");
        if (attempt === 1) othersHeldBack = await holdBackOtherInserts(client);
      }
    }
  }

  private async insertNext(
    client: pg.PoolClient,
    entry: PaymentWormEntry
  ): Promise<PaymentWormRecord> {
    const head = await readChainHead(client);
    const record = sealPaymentWormRecord({
      entry: { ...entry, payload: inJsonbKeyOrder(entry.payload) },
      seq: head.seq + 1,
      prev_hash: head.last_hash,
    });
    await client.query(`INSERT INTO clawql_payments_audit (seq, record) VALUES ($1, $2::jsonb)`, [
      record.seq,
      JSON.stringify(record),
    ]);
    await writeChainHead(client, {
      seq: record.seq,
      last_hash: record.hash,
      updated_at: new Date().toISOString(),
    });
    return record;
  }

  async list(limit = 100): Promise<PaymentWormEntry[]> {
    return (await this.listRecords(limit)).map(toPaymentWormEntry);
  }

  async listRecords(limit = 100): Promise<PaymentWormRecord[]> {
    await this.ensureSchema();
    if (limit <= 0) return [];
    const res = await this.pool.query<{ record: unknown }>(
      `SELECT record FROM clawql_payments_audit ORDER BY seq DESC LIMIT $1`,
      [limit]
    );
    return res.rows.map((row) => hydrateRecord(row.record)).reverse();
  }

  async verify(): Promise<PaymentAuditVerifyResult> {
    await this.ensureSchema();
    const res = await this.pool.query<{ record: unknown }>(
      `SELECT record FROM clawql_payments_audit ORDER BY seq ASC`
    );
    const records = res.rows.map((row) => hydrateRecord(row.record));
    return verifyPaymentAuditChain(records);
  }

  async reset(): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(`DELETE FROM clawql_payments_audit`);
    await this.pool.query(`DELETE FROM clawql_payments_audit_meta`);
  }
}

function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function createPostgresPaymentAuditStore(
  env: NodeJS.ProcessEnv = process.env
): PostgresPaymentAuditStore | null {
  if (envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT)) {
    throw new Error(
      "CLAWQL_PAYMENTS_AUDIT_STORE=postgres (clawql_payments_audit / clawql_payments_audit_meta) " +
        "is refused in hosted multi-tenant mode (CLAWQL_MANAGED_MULTI_TENANT=1): tables lack org_id isolation."
    );
  }
  const pool = getPaymentsAuditPgPool(env);
  if (!pool) return null;
  registerPaymentsAuditPoolShutdownHooks();
  return new PostgresPaymentAuditStore(pool, env);
}
