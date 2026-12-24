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
 * True when the URL is set and `path` sits inside `$CLAWQL_HOME`
 * (or `~/.ClawQL` when the home env is unset).
 */
export function shouldUsePostgresJsonState(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!stateDatabaseUrl(env)) return false;
  return isPathInsideHome(path, resolveStateHome(env));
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
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${CLAWQL_STATE_TENANT_ROLE}') THEN
    CREATE ROLE ${CLAWQL_STATE_TENANT_ROLE} NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${CLAWQL_STATE_SYSTEM_ROLE}') THEN
    CREATE ROLE ${CLAWQL_STATE_SYSTEM_ROLE} NOLOGIN;
  END IF;
END
$$;

GRANT ${CLAWQL_STATE_TENANT_ROLE} TO CURRENT_USER;
GRANT ${CLAWQL_STATE_SYSTEM_ROLE} TO CURRENT_USER;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_STATE_TABLE} TO ${CLAWQL_STATE_TENANT_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_STATE_TABLE} TO ${CLAWQL_STATE_SYSTEM_ROLE};

ALTER TABLE ${CLAWQL_STATE_TABLE} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${CLAWQL_STATE_TABLE} FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS clawql_state_tenant_iso ON ${CLAWQL_STATE_TABLE};
CREATE POLICY clawql_state_tenant_iso ON ${CLAWQL_STATE_TABLE}
  FOR ALL
  TO ${CLAWQL_STATE_TENANT_ROLE}
  USING (
    org_id IS NOT NULL
    AND org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
  )
  WITH CHECK (
    org_id IS NOT NULL
    AND org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
  );

DROP POLICY IF EXISTS clawql_state_system_iso ON ${CLAWQL_STATE_TABLE};
CREATE POLICY clawql_state_system_iso ON ${CLAWQL_STATE_TABLE}
  FOR ALL
  TO ${CLAWQL_STATE_SYSTEM_ROLE}
  USING (org_id IS NULL)
  WITH CHECK (org_id IS NULL);
`;

async function ensureSchema(env: NodeJS.ProcessEnv): Promise<PgPool> {
  const p = getPool(env);
  if (!schemaReady) {
    try {
      await p.query(SCHEMA_SQL);
      schemaReady = true;
    } catch (cause) {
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
      await client.query(`SET LOCAL ROLE ${CLAWQL_STATE_TENANT_ROLE}`);
      await client.query(`SELECT set_config($1, $2, true)`, [CLAWQL_STATE_ORG_SETTING, orgId]);
    } else {
      await client.query(`SET LOCAL ROLE ${CLAWQL_STATE_SYSTEM_ROLE}`);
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
      await client.query(`SET LOCAL ROLE ${CLAWQL_STATE_TENANT_ROLE}`);
      await client.query(`SELECT set_config($1, $2, true)`, [
        CLAWQL_STATE_ORG_SETTING,
        input.orgId ?? "",
      ]);
    } else if (input.role === "system") {
      await client.query(`SET LOCAL ROLE ${CLAWQL_STATE_SYSTEM_ROLE}`);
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
  }
}

/** Superuser / table owner path for tests. Truncates every row. */
export async function truncateStateTableForTests(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const p = await ensureSchema(env);
  await p.query(`TRUNCATE ${CLAWQL_STATE_TABLE}`);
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
