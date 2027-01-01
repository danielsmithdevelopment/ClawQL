import type { PoolClient } from "pg";
import { Effect } from "effect";

/**
 * One lock for every writer of the payments audit tables, held until the
 * transaction ends. It is always taken before any table, so writers cannot
 * wait for each other in a circle.
 */
export async function lockPaymentsAuditTables(client: PoolClient): Promise<void> {
  // The server ends a transaction whose process stopped responding, so the others
  // can go on. A writer that still cannot get its turn fails instead of waiting forever.
  await client.query(
    `SELECT set_config('idle_in_transaction_session_timeout', '10s', true),
            set_config('lock_timeout', '20s', true)`
  );
  await client.query("SELECT pg_advisory_xact_lock(hashtext('clawql.payments_audit'))");
}

async function runPaymentsAuditPostgresMigrationsImpl(client: PoolClient): Promise<void> {
  // CREATE ... IF NOT EXISTS is not safe when two servers run it at the same moment.
  await client.query("BEGIN");
  try {
    await lockPaymentsAuditTables(client);
    await createTables(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function createTables(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS clawql_payments_audit (
      seq bigint PRIMARY KEY,
      record jsonb NOT NULL
    )
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS clawql_payments_audit_seq_idx
    ON clawql_payments_audit (seq DESC)
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS clawql_payments_audit_meta (
      id int PRIMARY KEY CHECK (id = 1),
      seq bigint NOT NULL DEFAULT 0,
      last_hash text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

export function runPaymentsAuditPostgresMigrationsEffect(
  client: PoolClient
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => runPaymentsAuditPostgresMigrationsImpl(client),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link runPaymentsAuditPostgresMigrationsEffect} for Effect callers. */
export async function runPaymentsAuditPostgresMigrations(client: PoolClient): Promise<void> {
  return Effect.runPromise(runPaymentsAuditPostgresMigrationsEffect(client));
}
