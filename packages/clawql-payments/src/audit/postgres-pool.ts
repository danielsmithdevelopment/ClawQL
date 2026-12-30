/**
 * @module audit/postgres-pool
 * @internal
 *
 * Postgres pool/migration infrastructure backing the Postgres audit store. These are
 * internal façades consumed by {@link PaymentAuditService} via the store factory, not a
 * public Effect surface.
 */
import { surviveLostPgConnections } from "clawql-core";
import pg from "pg";
import { runPaymentsAuditPostgresMigrations } from "./postgres-migrations.js";
import { Effect } from "effect";

let pool: pg.Pool | null = null;
let poolKey: string | null = null;
let migrationsDone = false;
let shutdownHooksRegistered = false;

type PaymentsPgPoolConfig = string | pg.PoolConfig | null;

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

export function resolvePaymentsPoolConfig(
  env: NodeJS.ProcessEnv = process.env
): PaymentsPgPoolConfig {
  const url = env.CLAWQL_PAYMENTS_DATABASE_URL?.trim() || env.CLAWQL_INFERENCE_DATABASE_URL?.trim();
  if (url) return url;

  const host = env.CLAWQL_PAYMENTS_DB_HOST?.trim();
  const user = env.CLAWQL_PAYMENTS_DB_USER?.trim();
  const password = env.CLAWQL_PAYMENTS_DB_PASSWORD ?? "";
  const database = env.CLAWQL_PAYMENTS_DB_NAME?.trim();
  if (!host || !user || !database) return null;

  return {
    host,
    user,
    password,
    database,
    port: parsePort(env.CLAWQL_PAYMENTS_DB_PORT),
    max: 4,
  };
}

function poolConfigKey(config: PaymentsPgPoolConfig): string {
  if (!config) return "";
  return typeof config === "string" ? config : JSON.stringify(config);
}

export function getPaymentsAuditPgPool(env: NodeJS.ProcessEnv = process.env): pg.Pool | null {
  const config = resolvePaymentsPoolConfig(env);
  if (!config) return null;

  const key = poolConfigKey(config);
  if (!pool || poolKey !== key) {
    pool = surviveLostPgConnections(
      typeof config === "string"
        ? new pg.Pool({ connectionString: config, max: 4 })
        : new pg.Pool(config),
      "payments audit"
    );
    poolKey = key;
    migrationsDone = false;
  }
  return pool;
}

async function ensurePaymentsAuditSchemaImpl(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const p = getPaymentsAuditPgPool(env);
  if (!p || migrationsDone) return;
  const client = await p.connect();
  try {
    await runPaymentsAuditPostgresMigrations(client);
    migrationsDone = true;
  } finally {
    client.release();
  }
}

export function ensurePaymentsAuditSchemaEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => ensurePaymentsAuditSchemaImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link ensurePaymentsAuditSchemaEffect} for Effect callers. */
export async function ensurePaymentsAuditSchema(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return Effect.runPromise(ensurePaymentsAuditSchemaEffect(env));
}

async function closePaymentsAuditPgPoolImpl(): Promise<void> {
  migrationsDone = false;
  poolKey = null;
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export function closePaymentsAuditPgPoolEffect(): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => closePaymentsAuditPgPoolImpl(),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link closePaymentsAuditPgPoolEffect} for Effect callers. */
export async function closePaymentsAuditPgPool(): Promise<void> {
  return Effect.runPromise(closePaymentsAuditPgPoolEffect());
}

export function registerPaymentsAuditPoolShutdownHooks(): void {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  const onSignal = (): void => {
    void closePaymentsAuditPgPool().catch(() => {});
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

export const __testUtils = {
  resolvePaymentsPoolConfig,
};
