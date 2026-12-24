/**
 * Postgres backend for JSON object stores under `$CLAWQL_HOME`.
 *
 * Used only when `CLAWQL_STATE_DATABASE_URL` is set. File IO stays the default
 * so self-hosted installs keep today's on-disk stores.
 *
 * Row-level security: org rows are visible only after `clawql.org_id` is set
 * for the transaction. Rows with empty `org_id` are visible only to the
 * system role. A query made for an org never returns those rows.
 */

import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Context, Data, Effect, Layer } from "effect";
import pg from "pg";

const { Pool } = pg;

export const CLAWQL_STATE_TABLE = "clawql_state";
export const CLAWQL_STATE_TENANT_ROLE = "clawql_state_tenant";
export const CLAWQL_STATE_SYSTEM_ROLE = "clawql_state_system";
export const CLAWQL_STATE_ORG_SETTING = "clawql.org_id";

export class StateDatabaseError extends Data.TaggedError("StateDatabaseError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

export type JsonStateRow = {
  readonly path: string;
  readonly orgId: string | null;
  readonly version: bigint;
  readonly body: Record<string, unknown>;
};

type PgPool = pg.Pool;
type PgClient = pg.PoolClient;

let pool: PgPool | null = null;
let poolUrl: string | null = null;
let schemaReady = false;
let schemaApply: Promise<void> | null = null;

/** Session lock so two processes cannot run schema DDL at the same time. */
const SCHEMA_LOCK_KEY = 8729142901;

export function stateDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.CLAWQL_STATE_DATABASE_URL?.trim();
  return url || null;
}

export function resolveStateHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CLAWQL_HOME?.trim();
  if (raw) return resolve(raw);
  return resolve(homedir(), ".ClawQL");
}

export function isPathInsideHome(path: string, home: string): boolean {
  const absPath = resolve(path);
  const absHome = resolve(home);
  if (absPath === absHome) return true;
  const prefix = absHome.endsWith(sep) ? absHome : `${absHome}${sep}`;
  return absPath.startsWith(prefix);
}

/**
 * Vault JSON stays on disk. Connection secrets and provider keys must never
 * enter `clawql_state`, including helper reads and writes.
 */
export function isDiskOnlySecretStatePath(path: string, home: string): boolean {
  if (!isPathInsideHome(path, home)) return false;
  const rel = relative(resolve(home), resolve(path)).split(sep).join("/");
  if (!rel || rel.startsWith("..")) return false;
  const base = rel.split("/").pop() ?? "";
  if (!base.endsWith(".json")) return false;
  return rel === `vault/${base}` || rel.includes("/vault/");
}

/**
 * True when the URL is set, `path` sits inside `$CLAWQL_HOME`, and the path is
 * not a vault secret file.
 */
export function shouldUsePostgresJsonState(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!stateDatabaseUrl(env)) return false;
  const home = resolveStateHome(env);
  if (!isPathInsideHome(path, home)) return false;
  if (isDiskOnlySecretStatePath(path, home)) return false;
  return true;
}

function orgIdLooksValid(orgId: string): boolean {
  if (!orgId) return false;
  if (orgId === "." || orgId.startsWith(".")) return false;
  if (orgId.includes("..") || orgId.includes("/") || orgId.includes("\\") || orgId.includes("\0")) {
    return false;
  }
  return true;
}

/**
 * Take `org_id` from the first `orgs/<id>/` segment of a path under home.
 * Paths with no such segment (identities, payments, host Auth) have empty org.
 */
export function orgIdFromStatePath(path: string, home: string): string | null {
  const absPath = resolve(path);
  const absHome = resolve(home);
  const rel = relative(absHome, absPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep).filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === "orgs") {
      const id = parts[i + 1] ?? "";
      if (!orgIdLooksValid(id)) {
        throw new StateDatabaseError({
          reason: `invalid org id in state path: ${path}`,
        });
      }
      return id;
    }
  }
  return null;
}

export function canonicalStatePath(path: string): string {
  return resolve(path);
}

function wrapDbError(cause: unknown, action: string): StateDatabaseError {
  const fromError = cause instanceof Error ? cause.message.trim() : "";
  const fromCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : "";
  const detail = fromError || fromCode || String(cause);
  return new StateDatabaseError({
    reason: `state database unavailable (${action}): ${detail}`,
    cause,
  });
}

/** Promise helpers throw `Error` so callers see a non-empty message. */
export function throwStateDatabaseError(error: StateDatabaseError): never {
  throw new Error(error.reason, { cause: error.cause });
}

async function runStatePromise<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (cause) {
    if (cause instanceof StateDatabaseError) throwStateDatabaseError(cause);
    throw cause;
  }
}

function getPool(env: NodeJS.ProcessEnv = process.env): PgPool {
  const url = stateDatabaseUrl(env);
  if (!url) {
    throw new StateDatabaseError({
      reason: "CLAWQL_STATE_DATABASE_URL is required for the Postgres JSON state backend",
    });
  }
  if (!pool || poolUrl !== url) {
    pool = new Pool({ connectionString: url, max: 8 });
    poolUrl = url;
    schemaReady = false;
    pool.on("error", () => {
      /* idle client errors surface on the next query */
    });
  }
  return pool;
}

export const CLAWQL_STATE_ACCESS_SETTING = "clawql.state_access";

const STATE_ROW_POLICY = `
(
  (
    org_id IS NOT NULL
    AND org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
    AND COALESCE(NULLIF(current_setting('${CLAWQL_STATE_ACCESS_SETTING}', true), ''), 'org') = 'org'
  )
  OR (
    org_id IS NULL
    AND current_setting('${CLAWQL_STATE_ACCESS_SETTING}', true) = 'system'
  )
)
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${CLAWQL_STATE_TABLE} (
  path text PRIMARY KEY,
  org_id text,
  version bigint NOT NULL,
  body jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = '${CLAWQL_STATE_TABLE}'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ${CLAWQL_STATE_TABLE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CLAWQL_STATE_TABLE} FORCE ROW LEVEL SECURITY;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_STATE_TABLE}'
      AND policyname = 'clawql_state_iso'
  ) THEN
    CREATE POLICY clawql_state_iso ON ${CLAWQL_STATE_TABLE}
      FOR ALL
      TO PUBLIC
      USING ${STATE_ROW_POLICY}
      WITH CHECK ${STATE_ROW_POLICY};
  END IF;
END
$$;
`;

async function assertLoginCannotBypassRls(client: PgClient): Promise<void> {
  const result = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
  );
  const row = result.rows[0];
  if (!row || row.rolsuper || row.rolbypassrls) {
    throw new StateDatabaseError({
      reason: "CLAWQL_STATE_DATABASE_URL login role must not be a superuser or BYPASSRLS role",
    });
  }
}

async function schemaIsCurrent(client: PgClient): Promise<boolean> {
  const result = await client.query<{
    has_table: boolean;
    rls_forced: boolean;
    has_policy: boolean;
  }>(
    `SELECT
       to_regclass('public.${CLAWQL_STATE_TABLE}') IS NOT NULL AS has_table,
       EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_STATE_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AS rls_forced,
       EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_STATE_TABLE}'
           AND policyname = 'clawql_state_iso'
       ) AS has_policy`
  );
  const row = result.rows[0];
  return Boolean(row?.has_table && row.rls_forced && row.has_policy);
}

async function withSchemaLock<T>(p: PgPool, fn: (client: PgClient) => Promise<T>): Promise<T> {
  const client = await p.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [SCHEMA_LOCK_KEY]);
    try {
      return await fn(client);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [SCHEMA_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

async function applySchema(p: PgPool): Promise<void> {
  const client = await p.connect();
  try {
    await assertLoginCannotBypassRls(client);
  } finally {
    client.release();
  }
  await withSchemaLock(p, async (locked) => {
    if (await schemaIsCurrent(locked)) return;
    await locked.query(SCHEMA_SQL);
  });
}

async function ensureSchema(env: NodeJS.ProcessEnv): Promise<PgPool> {
  const p = getPool(env);
  if (!schemaReady) {
    if (!schemaApply) {
      schemaApply = applySchema(p)
        .then(() => {
          schemaReady = true;
        })
        .finally(() => {
          schemaApply = null;
        });
    }
    try {
      await schemaApply;
    } catch (cause) {
      if (cause instanceof StateDatabaseError) throw cause;
      throw wrapDbError(cause, "schema");
    }
  }
  return p;
}

async function withRoleTransaction<T>(
  env: NodeJS.ProcessEnv,
  orgId: string | null,
  fn: (client: PgClient) => Promise<T>
): Promise<T> {
  let client: PgClient;
  try {
    const p = await ensureSchema(env);
    client = await p.connect();
  } catch (cause) {
    if (cause instanceof StateDatabaseError) throw cause;
    throw wrapDbError(cause, "connect");
  }
  try {
    await client.query("BEGIN");
    if (orgId) {
      await client.query(`SELECT set_config($1, $2, true)`, [CLAWQL_STATE_ACCESS_SETTING, "org"]);
      await client.query(`SELECT set_config($1, $2, true)`, [CLAWQL_STATE_ORG_SETTING, orgId]);
    } else {
      await client.query(`SELECT set_config($1, $2, true)`, [
        CLAWQL_STATE_ACCESS_SETTING,
        "system",
      ]);
      await client.query(`SELECT set_config($1, $2, true)`, [CLAWQL_STATE_ORG_SETTING, ""]);
    }
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* connection may already be dead */
    }
    if (cause instanceof StateDatabaseError) throw cause;
    if (cause instanceof Error && cause.message.startsWith("corrupt JSON")) throw cause;
    if (cause instanceof Error && cause.message.startsWith("updateJsonObject")) throw cause;
    throw wrapDbError(cause, "query");
  } finally {
    client.release();
  }
}

function parseBody(path: string, body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`corrupt JSON object file (expected object): ${path}`);
  }
  return body as Record<string, unknown>;
}

export async function readPostgresJsonObject(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Record<string, unknown> | null> {
  return runStatePromise(async () => {
    const home = resolveStateHome(env);
    const key = canonicalStatePath(path);
    const orgId = orgIdFromStatePath(key, home);
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE} WHERE path = $1`,
        [key]
      );
      if (result.rowCount === 0 || !result.rows[0]) return null;
      return parseBody(path, result.rows[0].body);
    });
  });
}

export async function writePostgresJsonObject(
  path: string,
  value: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await runStatePromise(async () => {
    const home = resolveStateHome(env);
    const key = canonicalStatePath(path);
    const orgId = orgIdFromStatePath(key, home);
    await withRoleTransaction(env, orgId, async (client) => {
      await client.query(
        `INSERT INTO ${CLAWQL_STATE_TABLE} (path, org_id, version, body, updated_at)
       VALUES ($1, $2, 1, $3::jsonb, now())
       ON CONFLICT (path) DO UPDATE SET
         org_id = EXCLUDED.org_id,
         version = ${CLAWQL_STATE_TABLE}.version + 1,
         body = EXCLUDED.body,
         updated_at = now()`,
        [key, orgId, JSON.stringify(value)]
      );
    });
  });
}

export async function updatePostgresJsonObject(
  path: string,
  change: (current: Record<string, unknown> | null) => Promise<Record<string, unknown>>,
  env: NodeJS.ProcessEnv = process.env
): Promise<Record<string, unknown>> {
  return runStatePromise(async () => {
    const home = resolveStateHome(env);
    const key = canonicalStatePath(path);
    const orgId = orgIdFromStatePath(key, home);
    return withRoleTransaction(env, orgId, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
      const existing = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE} WHERE path = $1 FOR UPDATE`,
        [key]
      );
      const current =
        existing.rowCount === 0 || !existing.rows[0]
          ? null
          : parseBody(path, existing.rows[0].body);
      const next = await change(current);
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        throw new Error(`updateJsonObject change must return an object: ${path}`);
      }
      await client.query(
        `INSERT INTO ${CLAWQL_STATE_TABLE} (path, org_id, version, body, updated_at)
         VALUES ($1, $2, 1, $3::jsonb, now())
         ON CONFLICT (path) DO UPDATE SET
           org_id = EXCLUDED.org_id,
           version = ${CLAWQL_STATE_TABLE}.version + 1,
           body = EXCLUDED.body,
           updated_at = now()`,
        [key, orgId, JSON.stringify(next)]
      );
      return next;
    });
  });
}

export async function readPostgresJsonStateRow(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<JsonStateRow | null> {
  return runStatePromise(async () => {
    const home = resolveStateHome(env);
    const key = canonicalStatePath(path);
    const orgId = orgIdFromStatePath(key, home);
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{
        path: string;
        org_id: string | null;
        version: string;
        body: unknown;
      }>(`SELECT path, org_id, version, body FROM ${CLAWQL_STATE_TABLE} WHERE path = $1`, [key]);
      const row = result.rows[0];
      if (!row) return null;
      return {
        path: row.path,
        orgId: row.org_id,
        version: BigInt(row.version),
        body: parseBody(path, row.body),
      };
    });
  });
}

/**
 * Direct query used by tests to prove RLS. Sets the named role and org, then
 * runs `sql`. Never used by product helpers.
 */
export async function queryStateAsRoleForTests(input: {
  readonly role: "tenant" | "system" | "login";
  readonly orgId?: string | null;
  readonly sql: string;
  readonly params?: unknown[];
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ rows: unknown[]; rowCount: number | null }> {
  const env = input.env ?? process.env;
  const p = await ensureSchema(env);
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    if (input.role === "tenant") {
      await client.query(`SELECT set_config($1, $2, true)`, [CLAWQL_STATE_ACCESS_SETTING, "org"]);
      await client.query(`SELECT set_config($1, $2, true)`, [
        CLAWQL_STATE_ORG_SETTING,
        input.orgId ?? "",
      ]);
    } else if (input.role === "system") {
      await client.query(`SELECT set_config($1, $2, true)`, [
        CLAWQL_STATE_ACCESS_SETTING,
        "system",
      ]);
      await client.query(`SELECT set_config($1, $2, true)`, [CLAWQL_STATE_ORG_SETTING, ""]);
    }
    const result = await client.query(input.sql, input.params);
    await client.query("COMMIT");
    return { rows: result.rows, rowCount: result.rowCount };
  } catch (cause) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw wrapDbError(cause, "rls-test");
  } finally {
    client.release();
  }
}

export async function resetStatePostgresPoolForTests(): Promise<void> {
  if (pool) {
    await pool.end().catch(() => undefined);
    pool = null;
    poolUrl = null;
    schemaReady = false;
    schemaApply = null;
  }
}

/** Table owner path for tests. Truncates every row. */
export async function truncateStateTableForTests(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const p = await ensureSchema(env);
  await withSchemaLock(p, async (client) => {
    await client.query(`TRUNCATE ${CLAWQL_STATE_TABLE}`);
  });
}

/** Drop the state table so the next helper call must create schema again. */
export async function dropStateTableForTests(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const p = getPool(env);
  await withSchemaLock(p, async (client) => {
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_STATE_TABLE}`);
  });
  schemaReady = false;
}

export class JsonStateStoreService extends Context.Service<
  JsonStateStoreService,
  {
    readonly read: (
      path: string
    ) => Effect.Effect<Record<string, unknown> | null, StateDatabaseError>;
    readonly write: (
      path: string,
      value: Record<string, unknown>
    ) => Effect.Effect<void, StateDatabaseError>;
  }
>()("clawql/JsonStateStoreService") {}

export const JsonStateStoreLive = Layer.succeed(JsonStateStoreService, {
  read: (path) =>
    Effect.tryPromise({
      try: () => readPostgresJsonObject(path),
      catch: (cause) => (cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "read")),
    }),
  write: (path, value) =>
    Effect.tryPromise({
      try: () => writePostgresJsonObject(path, value),
      catch: (cause) => (cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "write")),
    }),
});
