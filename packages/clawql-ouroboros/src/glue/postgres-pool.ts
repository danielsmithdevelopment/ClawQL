/**
 * Dedicated Postgres pool for Ouroboros event store (CLAWQL_OUROBOROS_DATABASE_URL).
 * Separate from CLAWQL_VECTOR_DATABASE_URL so lineages can target a different DB when needed.
 */

import { surviveLostPgConnections } from "clawql-core";
import pg from "pg";
import { runOuroborosPostgresMigrations } from "./postgres-migrations.js";
import { Effect } from "effect";

let pool: pg.Pool | null = null;
let migrationsDone = false;
let shutdownHooksRegistered = false;

type OuroborosPgPoolConfig = string | pg.PoolConfig | null;

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

function resolveOuroborosPoolConfig(env: NodeJS.ProcessEnv = process.env): OuroborosPgPoolConfig {
  const url = env.CLAWQL_OUROBOROS_DATABASE_URL?.trim();
  if (url) return url;

  const host = env.CLAWQL_OUROBOROS_DB_HOST?.trim();
  const user = env.CLAWQL_OUROBOROS_DB_USER?.trim();
  const password = env.CLAWQL_OUROBOROS_DB_PASSWORD ?? "";
  const database = env.CLAWQL_OUROBOROS_DB_NAME?.trim();
  if (!host || !user || !database) return null;

  return {
    host,
    user,
    password,
    database,
    port: parsePort(env.CLAWQL_OUROBOROS_DB_PORT),
    max: 4,
  };
}

function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function assertOuroborosAllowedInHostedMode(env: NodeJS.ProcessEnv = process.env): void {
  if (!envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return;
  throw new Error(
    "Ouroboros / Postgres clawql_ouroboros_events is refused in hosted multi-tenant mode " +
      "(CLAWQL_MANAGED_MULTI_TENANT=1): clawql_ouroboros_events has no org_id isolation."
  );
}

export function getOuroborosPgPool(env: NodeJS.ProcessEnv = process.env): pg.Pool | null {
  const config = resolveOuroborosPoolConfig(env);
  if (!config) return null;
  assertOuroborosAllowedInHostedMode(env);
  if (!pool) {
    pool = surviveLostPgConnections(
      typeof config === "string"
        ? new pg.Pool({ connectionString: config, max: 4 })
        : new pg.Pool(config),
      "ouroboros"
    );
  }
  return pool;
}

async function ensureOuroborosSchemaImpl(): Promise<void> {
  const p = getOuroborosPgPool();
  if (!p || migrationsDone) return;
  assertOuroborosAllowedInHostedMode();
  const client = await p.connect();
  try {
    await runOuroborosPostgresMigrations(client);
    migrationsDone = true;
  } finally {
    client.release();
  }
}

export function ensureOuroborosSchemaEffect(): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => ensureOuroborosSchemaImpl(),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link ensureOuroborosSchemaEffect} for Effect callers. */
export async function ensureOuroborosSchema(): Promise<void> {
  return Effect.runPromise(ensureOuroborosSchemaEffect());
}

async function closeOuroborosPgPoolImpl(): Promise<void> {
  migrationsDone = false;
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export function closeOuroborosPgPoolEffect(): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => closeOuroborosPgPoolImpl(),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link closeOuroborosPgPoolEffect} for Effect callers. */
export async function closeOuroborosPgPool(): Promise<void> {
  return Effect.runPromise(closeOuroborosPgPoolEffect());
}

export function registerOuroborosPoolShutdownHooks(): void {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  const onSignal = (): void => {
    void closeOuroborosPgPool().catch(() => {});
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

export const __testUtils = {
  resolveOuroborosPoolConfig,
};
