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

import { surviveLostPgConnection, surviveLostPgConnections } from "./pg-pool-errors.js";
import { createHmac, randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Context, Data, Effect, Layer } from "effect";
import pg from "pg";

import { HASH_CHAIN_GENESIS } from "../hash-chain/index.js";
import { onProcessStop } from "./process-stop.js";

const { Pool } = pg;

export const CLAWQL_STATE_TABLE = "clawql_state";
export const CLAWQL_AUDIT_CHAIN_TABLE = "clawql_audit_chain";
export const CLAWQL_RATE_LIMITS_TABLE = "clawql_rate_limits";
export const CLAWQL_ERASURE_TOMBSTONES_TABLE = "clawql_erasure_tombstones";
export const CLAWQL_DOCUMENT_JOBS_TABLE = "clawql_document_jobs";
export const CLAWQL_DOCUMENT_STAGING_TABLE = "clawql_document_staging";
export const CLAWQL_PREVIEW_FRAMES_TABLE = "clawql_preview_frames";
export const CLAWQL_STATE_TENANT_ROLE = "clawql_state_tenant";
export const CLAWQL_STATE_SYSTEM_ROLE = "clawql_state_system";
/** NOLOGIN owner of the path-list function. FORCE RLS still applies to this role. */
export const CLAWQL_STATE_PATH_READER_ROLE = "clawql_state_path_reader";
/** NOLOGIN owner of the control-result expiry sweep function. FORCE RLS restricts it to control-result rows only. */
export const CLAWQL_STATE_CONTROL_SWEEPER_ROLE = "clawql_state_control_sweeper";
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
let systemPool: PgPool | null = null;
let systemPoolUrl: string | null = null;
let schemaReady = false;
let schemaApply: Promise<void> | null = null;
let removeStopTask: (() => void) | undefined;

/** Session lock so two processes cannot run schema DDL at the same time. */
const SCHEMA_LOCK_KEY = 8729142901;
/** Held for a whole Postgres helper test file so TRUNCATE/DROP cannot race another file. */
const TEST_SUITE_LOCK_KEY = 8729142902;

let testSuiteLockClient: pg.Client | null = null;

export function stateDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.CLAWQL_STATE_DATABASE_URL?.trim();
  return url || null;
}

export function stateSystemDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.CLAWQL_STATE_SYSTEM_DATABASE_URL?.trim();
  return url || null;
}

export function stateAdminDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim();
  return url || null;
}

export function resolveStateHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CLAWQL_HOME?.trim();
  if (raw) return resolve(raw);
  return resolve(homedir(), ".ClawQL");
}

/**
 * Logical namespace stored in `clawql_state.home`.
 * Defaults to `resolveStateHome(env)` so separate local homes stay isolated.
 * Set `CLAWQL_STATE_HOME` when multiple replicas have distinct local
 * `CLAWQL_HOME` directories on separate disks and must share one state partition.
 */
export function resolveStateNamespace(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CLAWQL_STATE_HOME?.trim();
  if (raw) return raw;
  return resolveStateHome(env);
}

export function isPathInsideHome(path: string, home: string): boolean {
  const absPath = resolve(path);
  const absHome = resolve(home);
  if (absPath === absHome) return true;
  const prefix = absHome.endsWith(sep) ? absHome : `${absHome}${sep}`;
  return absPath.startsWith(prefix);
}

/**
 * Vault JSON stays on disk. Connection secrets, provider keys, TOTP step-up
 * secrets, Stripe webhook secrets, push device tokens, Agent Chat webhook
 * tokens, MCP event webhook secrets, source env maps, pending-action
 * confirmation codes, parked execute args, WebAuthn challenges, checkpoint
 * workspace text, density-bag tool arguments, money-request invite tokens,
 * repository commands, ACP launch arguments, and path-map HMAC keys must
 * never enter `clawql_state`, including helper reads and writes.
 * Org-credits purchase tokens, Agent Chat session secret fields, Agent Chat
 * runner control results, and Agent Chat terminal state are encrypted before
 * they are stored as rows.
 */
export function isDiskOnlySecretStatePath(path: string, home: string): boolean {
  if (!isPathInsideHome(path, home)) return false;
  const rel = relative(resolve(home), resolve(path)).split(sep).join("/");
  if (!rel || rel.startsWith("..")) return false;
  const base = rel.split("/").pop() ?? "";
  if (!base.endsWith(".json")) return false;
  if (
    base === "oauth-pending.json" ||
    base === "step-up-totp.json" ||
    base === "payments.json" ||
    base === "push-devices.json" ||
    base === "agent-chat-automations.json" ||
    base === "sources.json" ||
    base === "subscriptions.json" ||
    base === "money-requests.json" ||
    base === "repositories.json" ||
    base === "acp-agents.json" ||
    base === "path-map.json"
  ) {
    return true;
  }
  if (rel.startsWith("pending-sources/") || rel.includes("/pending-sources/")) {
    return true;
  }
  if (rel.startsWith("pending-executions/") || rel.includes("/pending-executions/")) {
    return true;
  }
  if (
    rel.startsWith("pending-actions/") ||
    rel.includes("/pending-actions/") ||
    rel.startsWith("Payments/pending-actions/")
  ) {
    return true;
  }
  if (rel.startsWith("Dashboard/approve-challenges/") || rel.includes("/approve-challenges/")) {
    return true;
  }
  if (rel.startsWith("Dashboard/agent-checkpoints/") || rel.includes("/agent-checkpoints/")) {
    return true;
  }
  if (rel.startsWith("density-bags/") || rel.includes("/density-bags/")) {
    return true;
  }
  return rel === `vault/${base}` || rel.includes("/vault/");
}

const POSTGRES_STATE_FILES = new Set([
  "Auth/identities.json",
  "Auth/api-keys.json",
  "Auth/issued-api-key-orgs.json",
  "Auth/account-deletion-jobs.json",
  "Auth/memory-uploads.json",
  "Auth/memory-erasure.json",
  "Auth/review-evidence.json",
  "Payments/x402-gates.json",
  "Payments/usage.json",
  "Payments/payout-preferences.json",
  "Payments/credits-ledger.json",
  "Payments/agent-accounts.json",
  "Payments/org-team-invites.json",
  "Payments/contacts.json",
  "Payments/directory.json",
  "Payments/tax-profiles.json",
  "Payments/acp-checkout-sessions.json",
  "Payments/stripe-webhook-events.json",
  "Payments/org-credits.json",
  "Payments/cancelled-org-reminder-claims.json",
  "Payments/mpp-stripe-intents.json",
  "Payments/ach-topup-intents.json",
  "Payments/outbound-operator-approvals.json",
  "Payments/outbound-pending-quotes.json",
  "Payments/cloudflare-virtual-wallets.json",
  "Payments/p4-fake-stripe-creates.json",
  "Payments/used-forms.json",
  "Inference/pipeline.json",
  "Inference/fallback-chains.json",
  "Inference/tier-map.json",
  "Inference/tier-map.adapters.json",
  "Inference/virtual-keys.json",
  ".clawql/erasure-deny.json",
  ".clawql/erasure-tombstones.json",
  "Memory/.clawql/erasure-deny.json",
  "Memory/.clawql/erasure-tombstones.json",
  "Dashboard/settings.json",
  "Dashboard/data-policy.json",
  "Dashboard/agent-chat-private-threads.json",
  "Dashboard/usage-limits.json",
  "Dashboard/agent-chat-usage.json",
  "Dashboard/agent-sessions.json",
  "Dashboard/agent-chat-automation-index.json",
  "Dashboard/agent-models.json",
  "Dashboard/agent-chat-guest-links.json",
  "Dashboard/agent-chat-browser-local-handoffs.json",
  "Dashboard/agent-chat-runners.json",
  "Dashboard/runners.json",
  "Dashboard/mcp-sessions.json",
  "Dashboard/support-impersonation.json",
  "Dashboard/managed-audit-runtime.json",
  "Dashboard/local-inference.json",
  "Dashboard/onboarding-dismissed.json",
  "Dashboard/chatgpt-settings.json",
  "Dashboard/passkey-recovery.json",
  "Dashboard/webauthn-credentials.json",
  "Connections/accounts.json",
  "Connections/registry.json",
  "Connections/secrets-generation.json",
]);

function relativeStatePathOrNull(path: string, home: string): string | null {
  if (!isPathInsideHome(path, home)) return null;
  const rel = relative(resolve(home), resolve(path)).split(sep).join("/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

function stripOrgHomePrefix(rel: string): string {
  const parts = rel.split("/");
  if (parts[0] === "orgs" && parts.length > 2 && orgIdLooksValid(parts[1] ?? "")) {
    return parts.slice(2).join("/");
  }
  return rel;
}

function matchesAllowlistedPattern(rel: string): boolean {
  if (POSTGRES_STATE_FILES.has(rel)) return true;
  if (/^Payments\/tax-evidence\/[^/]+\/evidence\.json$/.test(rel)) return true;
  if (/^idp-archive\/[^/]+\/objects\/[^/]+\/meta\.json$/.test(rel)) return true;
  if (/^idp-archive\/[^/]+\/idempotency\/[^/]+\.json$/.test(rel)) return true;
  if (/^agents\/registry\/orgs\/[^/]+\/instances\.json$/.test(rel)) return true;
  if (/^network\/registry\/orgs\/[^/]+\/gateways\.json$/.test(rel)) return true;
  if (/^Dashboard\/runner-channel\/[^/]+\/(commands|events-cursor)\.json$/.test(rel)) return true;
  if (/^Dashboard\/runner-channel-watch\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/runner-pending-org-wipe\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-partials\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-cloud-turn\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-control-results\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-terminals\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-terminal-chunks\/[^/]+\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-terminal-cleanup\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-terminal-cleanup-index\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-chat-previews\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/agent-sessions\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/console-sessions\/[^/]+\.json$/.test(rel)) return true;
  if (/^Dashboard\/org-exports\/[^/]+\.json$/.test(rel)) return true;
  if (/^Payments\/org-credits\.json$/.test(rel)) return true;
  if (/^Payments\/credits-balances\/[^/]+\.json$/.test(rel)) return true;
  if (/^Payments\/credits-history\/[^/]+\/[^/]+\.json$/.test(rel)) return true;
  if (/^Payments\/credits-transfers\/[^/]+\.json$/.test(rel)) return true;
  return false;
}

/**
 * Files that belong to one machine or to its operator, or that sit beside data
 * that is itself on disk. An earlier `state migrate` copied them to Postgres and
 * left them read-only although their code only uses the file. The reasons are in
 * `docs/ops/state-stores-still-on-disk.md`.
 */
const FORMERLY_MIGRATED_FILES: readonly RegExp[] = [
  /^(ManagedGateway\/gateway|network\/network|operation-risk|stripe-prices\.clock|sync)\.json$/,
  /^sandbox\/(config|verify-last)\.json$/,
  /^\.clawql\/sync-local-hash-cache\.v1\.json$/,
  /^(Payments|Web)\/audit\.meta\.json$/,
  /^Payments\/accounting-map\.json$/,
  /^sources\/[^/]+\/(spec|introspection|openapi)\.json$/,
  /^Dashboard\/chats\/(index|threads\/[^/]+\/meta)\.json$/,
];

/** True when an earlier migration may have left this file read-only by mistake. */
export function wasWronglyMigratedToPostgres(path: string, home: string): boolean {
  const rel = relativeStatePathOrNull(path, home);
  if (!rel) return false;
  const inOrg = stripOrgHomePrefix(rel);
  return FORMERLY_MIGRATED_FILES.some((pattern) => pattern.test(rel) || pattern.test(inOrg));
}

/** Stores that may be copied into `clawql_state`. Everything else stays on disk. */
export function isPostgresAllowlistedStatePath(path: string, home: string): boolean {
  const rel = relativeStatePathOrNull(path, home);
  if (!rel) return false;
  if (matchesAllowlistedPattern(rel)) return true;
  const stripped = stripOrgHomePrefix(rel);
  return stripped !== rel && matchesAllowlistedPattern(stripped);
}

/** Relative path stored in `clawql_state.path`. */
export function relativeStatePath(path: string, home: string): string {
  const rel = relativeStatePathOrNull(path, home);
  if (!rel) {
    throw new StateDatabaseError({
      reason: `state path is outside CLAWQL_HOME: ${path}`,
    });
  }
  return rel;
}

/**
 * True when the URL is set, `path` sits inside `$CLAWQL_HOME`, and the path is
 * on the Postgres allowlist.
 */
export function shouldUsePostgresJsonState(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!stateDatabaseUrl(env)) return false;
  const home = resolveStateHome(env);
  if (isDiskOnlySecretStatePath(path, home)) return false;
  return isPostgresAllowlistedStatePath(path, home);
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

export function canonicalStatePath(path: string, home = resolveStateHome()): string {
  return relativeStatePath(path, home);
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

const DEFAULT_STATE_POOL_MAX = 16;
const STATE_CONNECTION_TIMEOUT_MS = 5_000;

function resolveStatePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env.CLAWQL_STATE_PG_POOL_MAX?.trim() ?? "", 10);
  if (Number.isFinite(raw) && raw >= 4) {
    return Math.min(100, raw);
  }
  return DEFAULT_STATE_POOL_MAX;
}

function makePool(url: string, env: NodeJS.ProcessEnv = process.env): PgPool {
  const next = surviveLostPgConnections(
    new Pool({
      connectionString: url,
      max: resolveStatePoolMax(env),
      connectionTimeoutMillis: STATE_CONNECTION_TIMEOUT_MS,
    }),
    "state"
  );
  removeStopTask ??= onProcessStop("close", "state database", closeStatePostgresPools);
  return next;
}

function getPool(env: NodeJS.ProcessEnv = process.env): PgPool {
  const url = stateDatabaseUrl(env);
  if (!url) {
    throw new StateDatabaseError({
      reason: "CLAWQL_STATE_DATABASE_URL is required for the Postgres JSON state backend",
    });
  }
  if (!pool || poolUrl !== url) {
    pool = makePool(url, env);
    poolUrl = url;
    schemaReady = false;
  }
  return pool;
}

function getSystemPool(env: NodeJS.ProcessEnv = process.env): PgPool {
  const url = stateSystemDatabaseUrl(env);
  if (!url) {
    throw new StateDatabaseError({
      reason:
        "CLAWQL_STATE_SYSTEM_DATABASE_URL is required to read or write rows with empty org_id",
    });
  }
  if (!systemPool || systemPoolUrl !== url) {
    systemPool = makePool(url, env);
    systemPoolUrl = url;
  }
  return systemPool;
}

const ADMIN_SCHEMA_SQL = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${CLAWQL_STATE_TENANT_ROLE}') THEN
    CREATE ROLE ${CLAWQL_STATE_TENANT_ROLE} NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${CLAWQL_STATE_SYSTEM_ROLE}') THEN
    CREATE ROLE ${CLAWQL_STATE_SYSTEM_ROLE} NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${CLAWQL_STATE_PATH_READER_ROLE}') THEN
    CREATE ROLE ${CLAWQL_STATE_PATH_READER_ROLE} NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${CLAWQL_STATE_CONTROL_SWEEPER_ROLE}') THEN
    CREATE ROLE ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE} NOLOGIN;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS ${CLAWQL_STATE_TABLE} (
  home text NOT NULL,
  path text NOT NULL,
  org_id text,
  version bigint NOT NULL,
  body jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (home, path)
);

CREATE INDEX IF NOT EXISTS idx_clawql_state_home_path_prefix
  ON ${CLAWQL_STATE_TABLE} (home, path text_pattern_ops);

CREATE INDEX IF NOT EXISTS idx_clawql_state_control_results_expires
  ON ${CLAWQL_STATE_TABLE} (home, ((body->>'expiresAt')))
  WHERE path ~ '^(?:orgs/[^/]+/)?Dashboard/agent-chat-control-results/[^/]+\\.json$'
    AND (body ? 'expiresAt');

GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_STATE_TABLE} TO ${CLAWQL_STATE_TENANT_ROLE};
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_STATE_TABLE} TO ${CLAWQL_STATE_SYSTEM_ROLE};
GRANT SELECT ON ${CLAWQL_STATE_TABLE} TO ${CLAWQL_STATE_PATH_READER_ROLE};
GRANT USAGE, CREATE ON SCHEMA public TO ${CLAWQL_STATE_PATH_READER_ROLE};
GRANT SELECT, DELETE ON ${CLAWQL_STATE_TABLE} TO ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE};
GRANT USAGE, CREATE ON SCHEMA public TO ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE};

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
      AND policyname = 'clawql_state_tenant_iso'
  ) THEN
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
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_STATE_TABLE}'
      AND policyname = 'clawql_state_system_iso'
  ) THEN
    CREATE POLICY clawql_state_system_iso ON ${CLAWQL_STATE_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_SYSTEM_ROLE}
      USING (org_id IS NULL)
      WITH CHECK (org_id IS NULL);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_STATE_TABLE}'
      AND policyname = 'clawql_state_path_reader_iso'
  ) THEN
    CREATE POLICY clawql_state_path_reader_iso ON ${CLAWQL_STATE_TABLE}
      FOR SELECT
      TO ${CLAWQL_STATE_PATH_READER_ROLE}
      USING (true);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_STATE_TABLE}'
      AND policyname = 'clawql_state_control_sweeper_iso'
  ) THEN
    CREATE POLICY clawql_state_control_sweeper_iso ON ${CLAWQL_STATE_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE}
      USING (
        path ~ '^(?:orgs/[^/]+/)?Dashboard/agent-chat-control-results/[^/]+\\.json$'
      );
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION clawql_list_state_paths(p_home text)
RETURNS TABLE(path text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT s.path FROM ${CLAWQL_STATE_TABLE} s WHERE s.home = p_home ORDER BY s.path;
$$;

REVOKE ALL ON FUNCTION clawql_list_state_paths(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clawql_list_state_paths(text) TO ${CLAWQL_STATE_SYSTEM_ROLE};
GRANT ${CLAWQL_STATE_PATH_READER_ROLE} TO CURRENT_USER;
ALTER FUNCTION clawql_list_state_paths(text) OWNER TO ${CLAWQL_STATE_PATH_READER_ROLE};

CREATE OR REPLACE FUNCTION clawql_delete_expired_control_results(p_home text, p_now_iso text)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH deleted AS (
    DELETE FROM ${CLAWQL_STATE_TABLE}
    WHERE home = p_home
      AND path ~ '^(?:orgs/[^/]+/)?Dashboard/agent-chat-control-results/[^/]+\\.json$'
      AND (body ? 'expiresAt')
      AND (body->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
      AND (body->>'expiresAt') <= p_now_iso
    RETURNING 1
  )
  SELECT count(*)::integer FROM deleted;
$$;

REVOKE ALL ON FUNCTION clawql_delete_expired_control_results(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clawql_delete_expired_control_results(text, text) TO ${CLAWQL_STATE_SYSTEM_ROLE};
GRANT ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE} TO CURRENT_USER;
ALTER FUNCTION clawql_delete_expired_control_results(text, text) OWNER TO ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE};

CREATE TABLE IF NOT EXISTS ${CLAWQL_AUDIT_CHAIN_TABLE} (
  home text NOT NULL,
  org_id text NOT NULL,
  seq bigint NOT NULL,
  record_id text NOT NULL,
  prev_hash text NOT NULL,
  hash text NOT NULL,
  record jsonb NOT NULL,
  written_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (home, org_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_clawql_audit_chain_record_id
  ON ${CLAWQL_AUDIT_CHAIN_TABLE} (home, org_id, record_id);

REVOKE ALL ON ${CLAWQL_AUDIT_CHAIN_TABLE} FROM PUBLIC;
GRANT SELECT, INSERT ON ${CLAWQL_AUDIT_CHAIN_TABLE} TO ${CLAWQL_STATE_TENANT_ROLE};

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ${CLAWQL_AUDIT_CHAIN_TABLE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CLAWQL_AUDIT_CHAIN_TABLE} FORCE ROW LEVEL SECURITY;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_AUDIT_CHAIN_TABLE}'
      AND policyname = 'clawql_audit_chain_tenant_iso'
  ) THEN
    CREATE POLICY clawql_audit_chain_tenant_iso ON ${CLAWQL_AUDIT_CHAIN_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_TENANT_ROLE}
      USING (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      )
      WITH CHECK (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      );
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION clawql_audit_chain_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'clawql_audit_chain is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER clawql_audit_chain_abort_update
  BEFORE UPDATE ON ${CLAWQL_AUDIT_CHAIN_TABLE}
  FOR EACH STATEMENT
  EXECUTE FUNCTION clawql_audit_chain_append_only();

CREATE OR REPLACE TRIGGER clawql_audit_chain_abort_delete
  BEFORE DELETE ON ${CLAWQL_AUDIT_CHAIN_TABLE}
  FOR EACH STATEMENT
  EXECUTE FUNCTION clawql_audit_chain_append_only();

CREATE TABLE IF NOT EXISTS ${CLAWQL_RATE_LIMITS_TABLE} (
  home text NOT NULL,
  scope text NOT NULL,
  bucket_key text NOT NULL,
  window_start_ms bigint NOT NULL,
  count integer NOT NULL,
  expires_at_ms bigint NOT NULL,
  PRIMARY KEY (home, scope, bucket_key)
);

CREATE INDEX IF NOT EXISTS idx_clawql_rate_limits_expires
  ON ${CLAWQL_RATE_LIMITS_TABLE} (home, expires_at_ms);

REVOKE ALL ON ${CLAWQL_RATE_LIMITS_TABLE} FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_RATE_LIMITS_TABLE} TO ${CLAWQL_STATE_SYSTEM_ROLE};

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = '${CLAWQL_RATE_LIMITS_TABLE}'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ${CLAWQL_RATE_LIMITS_TABLE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CLAWQL_RATE_LIMITS_TABLE} FORCE ROW LEVEL SECURITY;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_RATE_LIMITS_TABLE}'
      AND policyname = 'clawql_rate_limits_system_iso'
  ) THEN
    CREATE POLICY clawql_rate_limits_system_iso ON ${CLAWQL_RATE_LIMITS_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_SYSTEM_ROLE}
      USING (true)
      WITH CHECK (true);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS ${CLAWQL_ERASURE_TOMBSTONES_TABLE} (
  home text NOT NULL,
  tombstone_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('org', 'note')),
  org_id text,
  note_path text,
  original_rel_path text,
  path_id text,
  content_hash text,
  deletion_ref text,
  reason text,
  erased_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (home, tombstone_key)
);

CREATE INDEX IF NOT EXISTS idx_clawql_erasure_tombstones_erased_at
  ON ${CLAWQL_ERASURE_TOMBSTONES_TABLE} (home, erased_at);

REVOKE ALL ON ${CLAWQL_ERASURE_TOMBSTONES_TABLE} FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_ERASURE_TOMBSTONES_TABLE} TO ${CLAWQL_STATE_SYSTEM_ROLE};

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = '${CLAWQL_ERASURE_TOMBSTONES_TABLE}'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ${CLAWQL_ERASURE_TOMBSTONES_TABLE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CLAWQL_ERASURE_TOMBSTONES_TABLE} FORCE ROW LEVEL SECURITY;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_ERASURE_TOMBSTONES_TABLE}'
      AND policyname = 'clawql_erasure_tombstones_system_iso'
  ) THEN
    CREATE POLICY clawql_erasure_tombstones_system_iso ON ${CLAWQL_ERASURE_TOMBSTONES_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_SYSTEM_ROLE}
      USING (true)
      WITH CHECK (true);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS ${CLAWQL_DOCUMENT_JOBS_TABLE} (
  home text NOT NULL,
  org_id text NOT NULL,
  job_id text NOT NULL,
  uploader_user_id text NOT NULL,
  status text NOT NULL,
  lease_owner text,
  lease_expires_at timestamptz,
  started_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (home, org_id, job_id)
);

CREATE INDEX IF NOT EXISTS idx_clawql_document_jobs_queue
  ON ${CLAWQL_DOCUMENT_JOBS_TABLE} (home, org_id, status, lease_expires_at, created_at);

REVOKE ALL ON ${CLAWQL_DOCUMENT_JOBS_TABLE} FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_DOCUMENT_JOBS_TABLE} TO ${CLAWQL_STATE_TENANT_ROLE};
GRANT SELECT ON ${CLAWQL_DOCUMENT_JOBS_TABLE} TO ${CLAWQL_STATE_PATH_READER_ROLE};

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = '${CLAWQL_DOCUMENT_JOBS_TABLE}'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ${CLAWQL_DOCUMENT_JOBS_TABLE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CLAWQL_DOCUMENT_JOBS_TABLE} FORCE ROW LEVEL SECURITY;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_DOCUMENT_JOBS_TABLE}'
      AND policyname = 'clawql_document_jobs_tenant_iso'
  ) THEN
    CREATE POLICY clawql_document_jobs_tenant_iso ON ${CLAWQL_DOCUMENT_JOBS_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_TENANT_ROLE}
      USING (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      )
      WITH CHECK (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_DOCUMENT_JOBS_TABLE}'
      AND policyname = 'clawql_document_jobs_path_reader_iso'
  ) THEN
    CREATE POLICY clawql_document_jobs_path_reader_iso ON ${CLAWQL_DOCUMENT_JOBS_TABLE}
      FOR SELECT
      TO ${CLAWQL_STATE_PATH_READER_ROLE}
      USING (true);
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION clawql_list_pending_doc_job_orgs(p_home text)
RETURNS TABLE(org_id text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT j.org_id
  FROM ${CLAWQL_DOCUMENT_JOBS_TABLE} j
  WHERE j.home = p_home
    AND (
      j.status = 'waiting'
      OR (j.status = 'reading' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at < now())
    )
  ORDER BY j.org_id;
$$;

REVOKE ALL ON FUNCTION clawql_list_pending_doc_job_orgs(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clawql_list_pending_doc_job_orgs(text) TO ${CLAWQL_STATE_SYSTEM_ROLE};
ALTER FUNCTION clawql_list_pending_doc_job_orgs(text) OWNER TO ${CLAWQL_STATE_PATH_READER_ROLE};

CREATE OR REPLACE FUNCTION clawql_list_expired_failed_staging_orgs(p_home text, p_cutoff timestamptz)
RETURNS TABLE(org_id text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT j.org_id
  FROM ${CLAWQL_DOCUMENT_JOBS_TABLE} j
  WHERE j.home = p_home
    AND j.status = 'failed'
    AND (
      ((j.payload->>'stagingRelPath') IS NOT NULL AND (j.payload->>'stagingRelPath') <> '')
      OR (j.payload ? 'batchProgress')
    )
    AND j.updated_at < p_cutoff
  ORDER BY j.org_id;
$$;

REVOKE ALL ON FUNCTION clawql_list_expired_failed_staging_orgs(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clawql_list_expired_failed_staging_orgs(text, timestamptz) TO ${CLAWQL_STATE_SYSTEM_ROLE};
ALTER FUNCTION clawql_list_expired_failed_staging_orgs(text, timestamptz) OWNER TO ${CLAWQL_STATE_PATH_READER_ROLE};

CREATE TABLE IF NOT EXISTS ${CLAWQL_DOCUMENT_STAGING_TABLE} (
  home text NOT NULL,
  org_id text NOT NULL,
  job_id text NOT NULL,
  bytes bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (home, org_id, job_id)
);

REVOKE ALL ON ${CLAWQL_DOCUMENT_STAGING_TABLE} FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLAWQL_DOCUMENT_STAGING_TABLE} TO ${CLAWQL_STATE_TENANT_ROLE};

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = '${CLAWQL_DOCUMENT_STAGING_TABLE}'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ${CLAWQL_DOCUMENT_STAGING_TABLE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CLAWQL_DOCUMENT_STAGING_TABLE} FORCE ROW LEVEL SECURITY;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_DOCUMENT_STAGING_TABLE}'
      AND policyname = 'clawql_document_staging_tenant_iso'
  ) THEN
    CREATE POLICY clawql_document_staging_tenant_iso ON ${CLAWQL_DOCUMENT_STAGING_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_TENANT_ROLE}
      USING (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      )
      WITH CHECK (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      );
  END IF;
END
$$;

CREATE UNLOGGED TABLE IF NOT EXISTS ${CLAWQL_PREVIEW_FRAMES_TABLE} (
  home text NOT NULL,
  org_id text NOT NULL,
  session_id text NOT NULL,
  runner_id text NOT NULL,
  owner_user_id text NOT NULL,
  preview_id text NOT NULL,
  frame_seq integer NOT NULL,
  sha256 text NOT NULL,
  width integer NOT NULL,
  height integer NOT NULL,
  encrypted_payload text NOT NULL,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (home, org_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_clawql_preview_frames_expires
  ON public.${CLAWQL_PREVIEW_FRAMES_TABLE} (expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.${CLAWQL_PREVIEW_FRAMES_TABLE} TO ${CLAWQL_STATE_TENANT_ROLE};
GRANT SELECT, DELETE ON public.${CLAWQL_PREVIEW_FRAMES_TABLE} TO ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE};

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = '${CLAWQL_PREVIEW_FRAMES_TABLE}'
      AND c.relrowsecurity
      AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE public.${CLAWQL_PREVIEW_FRAMES_TABLE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.${CLAWQL_PREVIEW_FRAMES_TABLE} FORCE ROW LEVEL SECURITY;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_PREVIEW_FRAMES_TABLE}'
      AND policyname = 'clawql_preview_frames_tenant_iso'
  ) THEN
    CREATE POLICY clawql_preview_frames_tenant_iso ON public.${CLAWQL_PREVIEW_FRAMES_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_TENANT_ROLE}
      USING (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      )
      WITH CHECK (
        org_id = NULLIF(current_setting('${CLAWQL_STATE_ORG_SETTING}', true), '')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = '${CLAWQL_PREVIEW_FRAMES_TABLE}'
      AND policyname = 'clawql_preview_frames_sweeper_iso'
  ) THEN
    CREATE POLICY clawql_preview_frames_sweeper_iso ON public.${CLAWQL_PREVIEW_FRAMES_TABLE}
      FOR ALL
      TO ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE}
      USING (true);
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION clawql_delete_expired_preview_frames(p_home text, p_now_iso text)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH deleted AS (
    DELETE FROM public.${CLAWQL_PREVIEW_FRAMES_TABLE}
    WHERE home = p_home
      AND expires_at <= p_now_iso::timestamptz
    RETURNING 1
  )
  SELECT count(*)::integer FROM deleted;
$$;

REVOKE ALL ON FUNCTION clawql_delete_expired_preview_frames(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clawql_delete_expired_preview_frames(text, text) TO ${CLAWQL_STATE_SYSTEM_ROLE};
GRANT ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE} TO CURRENT_USER;
ALTER FUNCTION clawql_delete_expired_preview_frames(text, text) OWNER TO ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE};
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

const LOGIN_ROLE_VERIFY_TTL_MS = 30_000;
const verifiedLoginRoles = new Map<string, number>();

async function assertLoginCannotOwnOrAssumeSystemCached(
  client: PgClient,
  kind: "app" | "system",
  url: string
): Promise<void> {
  const key = `${kind}:${url}`;
  const verifiedAt = verifiedLoginRoles.get(key);
  if (verifiedAt !== undefined && Date.now() - verifiedAt < LOGIN_ROLE_VERIFY_TTL_MS) {
    return;
  }
  await assertLoginCannotOwnOrAssumeSystem(client, kind);
  verifiedLoginRoles.set(key, Date.now());
}

async function assertLoginCannotOwnOrAssumeSystem(
  client: PgClient,
  kind: "app" | "system"
): Promise<void> {
  await assertLoginCannotBypassRls(client);
  const owner = await client.query<{ name: string; owner: string | null; login: string }>(
    `SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner, current_user AS login
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname IN ('${CLAWQL_STATE_TABLE}', '${CLAWQL_AUDIT_CHAIN_TABLE}', '${CLAWQL_RATE_LIMITS_TABLE}', '${CLAWQL_ERASURE_TOMBSTONES_TABLE}', '${CLAWQL_DOCUMENT_JOBS_TABLE}', '${CLAWQL_DOCUMENT_STAGING_TABLE}', '${CLAWQL_PREVIEW_FRAMES_TABLE}')
     ORDER BY CASE
       WHEN c.relname = '${CLAWQL_STATE_TABLE}' THEN 0
       WHEN c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}' THEN 1
       WHEN c.relname = '${CLAWQL_RATE_LIMITS_TABLE}' THEN 2
       WHEN c.relname = '${CLAWQL_ERASURE_TOMBSTONES_TABLE}' THEN 3
       WHEN c.relname = '${CLAWQL_DOCUMENT_JOBS_TABLE}' THEN 4
       WHEN c.relname = '${CLAWQL_DOCUMENT_STAGING_TABLE}' THEN 5
       ELSE 6
     END`
  );
  for (const row of owner.rows) {
    if (row.owner === row.login) {
      throw new StateDatabaseError({
        reason: `state database login role must not own ${row.name}`,
      });
    }
  }
  if (kind === "app") {
    const member = await client.query<{ ok: boolean }>(
      `SELECT pg_has_role(current_user, '${CLAWQL_STATE_SYSTEM_ROLE}', 'MEMBER') AS ok`
    );
    if (member.rows[0]?.ok) {
      throw new StateDatabaseError({
        reason: "org state login must not be a member of clawql_state_system",
      });
    }
  }
  const pathReader = await client.query<{ ok: boolean }>(
    `SELECT pg_has_role(current_user, '${CLAWQL_STATE_PATH_READER_ROLE}', 'MEMBER') AS ok`
  );
  if (pathReader.rows[0]?.ok) {
    throw new StateDatabaseError({
      reason: "state database login role must not be a member of clawql_state_path_reader",
    });
  }
  const controlSweeper = await client.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_roles WHERE rolname = '${CLAWQL_STATE_CONTROL_SWEEPER_ROLE}'
     ) AND pg_has_role(current_user, '${CLAWQL_STATE_CONTROL_SWEEPER_ROLE}', 'MEMBER') AS ok`
  );
  if (controlSweeper.rows[0]?.ok) {
    throw new StateDatabaseError({
      reason: "state database login role must not be a member of clawql_state_control_sweeper",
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
       to_regclass('public.${CLAWQL_STATE_TABLE}') IS NOT NULL
         AND to_regclass('public.${CLAWQL_AUDIT_CHAIN_TABLE}') IS NOT NULL
         AND to_regclass('public.${CLAWQL_RATE_LIMITS_TABLE}') IS NOT NULL
         AND to_regclass('public.${CLAWQL_ERASURE_TOMBSTONES_TABLE}') IS NOT NULL
         AND to_regclass('public.${CLAWQL_DOCUMENT_JOBS_TABLE}') IS NOT NULL
         AND to_regclass('public.${CLAWQL_DOCUMENT_STAGING_TABLE}') IS NOT NULL
         AND to_regclass('public.${CLAWQL_PREVIEW_FRAMES_TABLE}') IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = '${CLAWQL_STATE_TABLE}'
             AND column_name = 'home'
         ) AS has_table,
       EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_STATE_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AND EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AND EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_RATE_LIMITS_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AND EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_ERASURE_TOMBSTONES_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AND EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_DOCUMENT_JOBS_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AND EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_DOCUMENT_STAGING_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AND EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_PREVIEW_FRAMES_TABLE}'
           AND c.relrowsecurity
           AND c.relforcerowsecurity
       ) AS rls_forced,
       EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_STATE_TABLE}'
           AND policyname = 'clawql_state_tenant_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_STATE_TABLE}'
           AND policyname = 'clawql_state_system_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_STATE_TABLE}'
           AND policyname = 'clawql_state_path_reader_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_STATE_TABLE}'
           AND policyname = 'clawql_state_control_sweeper_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_AUDIT_CHAIN_TABLE}'
           AND policyname = 'clawql_audit_chain_tenant_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_RATE_LIMITS_TABLE}'
           AND policyname = 'clawql_rate_limits_system_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_ERASURE_TOMBSTONES_TABLE}'
           AND policyname = 'clawql_erasure_tombstones_system_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_DOCUMENT_JOBS_TABLE}'
           AND policyname = 'clawql_document_jobs_tenant_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_DOCUMENT_STAGING_TABLE}'
           AND policyname = 'clawql_document_staging_tenant_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_PREVIEW_FRAMES_TABLE}'
           AND policyname = 'clawql_preview_frames_tenant_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = '${CLAWQL_PREVIEW_FRAMES_TABLE}'
           AND policyname = 'clawql_preview_frames_sweeper_iso'
       ) AND EXISTS (
         SELECT 1 FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = 'clawql_delete_expired_preview_frames'
       ) AND EXISTS (
         SELECT 1 FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
           AND NOT t.tgisinternal
           AND t.tgname = 'clawql_audit_chain_abort_update'
       ) AND EXISTS (
         SELECT 1 FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
           AND NOT t.tgisinternal
           AND t.tgname = 'clawql_audit_chain_abort_delete'
       ) AND EXISTS (
         SELECT 1 FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_roles r ON r.oid = p.proowner
         WHERE n.nspname = 'public'
           AND p.proname = 'clawql_list_state_paths'
           AND r.rolname = '${CLAWQL_STATE_PATH_READER_ROLE}'
       ) AND EXISTS (
         SELECT 1 FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_roles r ON r.oid = p.proowner
         WHERE n.nspname = 'public'
           AND p.proname = 'clawql_delete_expired_control_results'
           AND r.rolname = '${CLAWQL_STATE_CONTROL_SWEEPER_ROLE}'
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
    await assertLoginCannotOwnOrAssumeSystem(client, "app");
    if (!(await schemaIsCurrent(client))) {
      throw new StateDatabaseError({
        reason:
          "clawql_state schema is missing; create it with the admin database role before starting the app",
      });
    }
  } finally {
    client.release();
  }
}

/** Admin-only schema bootstrap. The app login never creates or alters the table. */
export async function bootstrapStateSchemaAsAdmin(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const url = stateAdminDatabaseUrl(env);
  if (!url) {
    throw new StateDatabaseError({
      reason: "CLAWQL_STATE_DATABASE_ADMIN_URL is required to create clawql_state",
    });
  }
  const admin = makePool(url);
  try {
    await withSchemaLock(admin, async (client) => {
      await client.query(`
        DO $$
        BEGIN
          IF to_regclass('public.${CLAWQL_STATE_TABLE}') IS NOT NULL
             AND (
               NOT EXISTS (
                 SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public'
                   AND table_name = '${CLAWQL_STATE_TABLE}'
                   AND column_name = 'home'
               )
               OR NOT EXISTS (
                 SELECT 1
                 FROM pg_constraint c
                 JOIN pg_class t ON t.oid = c.conrelid
                 JOIN pg_namespace n ON n.oid = t.relnamespace
                 WHERE n.nspname = 'public'
                   AND t.relname = '${CLAWQL_STATE_TABLE}'
                   AND c.contype = 'p'
                   AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (home, path)'
               )
             ) THEN
            IF EXISTS (SELECT 1 FROM ${CLAWQL_STATE_TABLE} LIMIT 1) THEN
              RAISE EXCEPTION 'refusing to drop clawql_state because it still has rows';
            END IF;
            DROP TABLE ${CLAWQL_STATE_TABLE};
          END IF;
        END
        $$;
      `);
      await client.query(ADMIN_SCHEMA_SQL);
      await client.query(`GRANT ${CLAWQL_STATE_TENANT_ROLE} TO clawql_state_app`);
      await client.query(`GRANT ${CLAWQL_STATE_SYSTEM_ROLE} TO clawql_state_system_login`);
      await client.query(
        `REVOKE ${CLAWQL_STATE_PATH_READER_ROLE} FROM clawql_state_app, clawql_state_system_login`
      );
      await client.query(
        `REVOKE ${CLAWQL_STATE_CONTROL_SWEEPER_ROLE} FROM clawql_state_app, clawql_state_system_login`
      );
    });
  } finally {
    await admin.end().catch(() => undefined);
  }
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
  let client: PgClient | undefined;
  try {
    await ensureSchema(env);
    const kind = orgId ? "app" : "system";
    const p = orgId ? getPool(env) : getSystemPool(env);
    const activeUrl = orgId ? (poolUrl ?? "") : (systemPoolUrl ?? "");
    client = await p.connect();
    await assertLoginCannotOwnOrAssumeSystemCached(client, kind, activeUrl);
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
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* connection may already be dead */
      }
    }
    if (cause instanceof StateDatabaseError) throw cause;
    if (cause instanceof Error && cause.message.startsWith("corrupt JSON")) throw cause;
    if (cause instanceof Error && cause.message.startsWith("updateJsonObject")) throw cause;
    throw wrapDbError(cause, client ? "query" : "connect");
  } finally {
    client?.release();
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
    const homeKey = resolveStateNamespace(env);
    const key = canonicalStatePath(path, home);
    const orgId = orgIdFromStatePath(path, home);
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE} WHERE home = $1 AND path = $2`,
        [homeKey, key]
      );
      if (result.rowCount === 0 || !result.rows[0]) return null;
      return parseBody(path, result.rows[0].body);
    });
  });
}

export type PostgresJsonSnapshot = {
  /** Changes with every write of the row. */
  readonly stamp: string;
  readonly body: Record<string, unknown>;
};

/** Read one row. When it is still the `known` one, Postgres does not send the body again. */
export async function readPostgresJsonObjectIfChanged(
  path: string,
  known: PostgresJsonSnapshot | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<PostgresJsonSnapshot | null> {
  return runStatePromise(async () => {
    const home = resolveStateHome(env);
    const homeKey = resolveStateNamespace(env);
    const key = canonicalStatePath(path, home);
    return withRoleTransaction(env, orgIdFromStatePath(path, home), async (client) => {
      const result = await client.query<{ stamp: string; body: unknown }>(
        `SELECT stamp, CASE WHEN stamp = $3 THEN NULL ELSE body END AS body
         FROM (
           SELECT version || '/' || extract(epoch FROM updated_at) AS stamp, body
           FROM ${CLAWQL_STATE_TABLE} WHERE home = $1 AND path = $2
         ) AS row`,
        [homeKey, key, known?.stamp ?? ""]
      );
      const row = result.rows[0];
      if (!row) return null;
      if (known && row.stamp === known.stamp) return known;
      return { stamp: row.stamp, body: parseBody(path, row.body) };
    });
  });
}

export async function deletePostgresJsonObject(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  return runStatePromise(async () => {
    const home = resolveStateHome(env);
    const homeKey = resolveStateNamespace(env);
    const key = canonicalStatePath(path, home);
    const orgId = orgIdFromStatePath(path, home);
    return withRoleTransaction(env, orgId, async (client) => {
      const deleted = await client.query(
        `DELETE FROM ${CLAWQL_STATE_TABLE} WHERE home = $1 AND path = $2`,
        [homeKey, key]
      );
      return (deleted.rowCount ?? 0) > 0;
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
    const homeKey = resolveStateNamespace(env);
    const key = canonicalStatePath(path, home);
    const orgId = orgIdFromStatePath(path, home);
    await withRoleTransaction(env, orgId, async (client) => {
      await client.query(
        `INSERT INTO ${CLAWQL_STATE_TABLE} (home, path, org_id, version, body, updated_at)
       VALUES ($1, $2, $3, 1, $4::jsonb, now())
       ON CONFLICT (home, path) DO UPDATE SET
         org_id = EXCLUDED.org_id,
         version = ${CLAWQL_STATE_TABLE}.version + 1,
         body = EXCLUDED.body,
         updated_at = now()`,
        [homeKey, key, orgId, JSON.stringify(value)]
      );
    });
  });
}

/**
 * Atomically read and remove one JSON object row. Returns `null` when missing.
 */
export async function takePostgresJsonObject(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Record<string, unknown> | null> {
  return runStatePromise(async () => {
    const home = resolveStateHome(env);
    const homeKey = resolveStateNamespace(env);
    const key = canonicalStatePath(path, home);
    const orgId = orgIdFromStatePath(path, home);
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{ body: unknown }>(
        `DELETE FROM ${CLAWQL_STATE_TABLE} WHERE home = $1 AND path = $2 RETURNING body`,
        [homeKey, key]
      );
      if (result.rowCount === 0 || !result.rows[0]) return null;
      return parseBody(path, result.rows[0].body);
    });
  });
}

export type PostgresJsonPrefixRow = {
  readonly path: string;
  readonly body: Record<string, unknown>;
};

/**
 * Read ONLY the exact JSON object rows listed in `paths` for `(home, orgId)`
 * in a single Postgres primary-key query (`path = ANY($2::text[])`).
 * Runs under tenant/system RLS.
 */
export async function listPostgresJsonObjectsByPaths(input: {
  readonly orgId: string | null;
  readonly paths: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PostgresJsonPrefixRow[]> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    const uniquePaths = [...new Set(input.paths.map((p) => p.trim()).filter(Boolean))];
    if (uniquePaths.length === 0) return [];
    const orgId = input.orgId?.trim() || null;
    listPostgresJsonObjectsByPathsCalls += 1;
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{ path: string; body: unknown }>(
        `SELECT path, body
         FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1
           AND path = ANY($2::text[])
         ORDER BY path`,
        [homeKey, uniquePaths]
      );
      listPostgresJsonObjectsByPathsRows += result.rows.length;
      return result.rows.map((row) => ({
        path: row.path,
        body: parseBody(row.path, row.body),
      }));
    });
  });
}

/**
 * Read all JSON object rows under `pathPrefix` for `(home, orgId)` in a single
 * Postgres query leveraging `idx_clawql_state_home_path_prefix`. Runs under
 * tenant/system RLS.
 */
export async function listPostgresJsonObjectsByPrefix(input: {
  readonly orgId: string | null;
  readonly pathPrefix: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PostgresJsonPrefixRow[]> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    const prefix = input.pathPrefix.trim();
    if (!prefix) return [];
    const orgId = input.orgId?.trim() || null;
    listPostgresJsonObjectsByPrefixCalls += 1;
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{ path: string; body: unknown }>(
        `SELECT path, body
         FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1
           AND starts_with(path, $2)
         ORDER BY path`,
        [homeKey, prefix]
      );
      return result.rows.map((row) => ({
        path: row.path,
        body: parseBody(row.path, row.body),
      }));
    });
  });
}

/**
 * Delete all JSON object rows under `pathPrefix` for `(home, orgId)` in a
 * single Postgres query leveraging `idx_clawql_state_home_path_prefix`. Runs
 * under tenant/system RLS.
 */
export async function deletePostgresJsonObjectsByPrefix(input: {
  readonly orgId: string | null;
  readonly pathPrefix: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    const prefix = input.pathPrefix.trim();
    if (!prefix) return 0;
    const orgId = input.orgId?.trim() || null;
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query(
        `DELETE FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1
           AND starts_with(path, $2)`,
        [homeKey, prefix]
      );
      return result.rowCount ?? 0;
    });
  });
}

/**
 * Delete JSON object rows under `pathPrefix` whose top-level ISO-8601
 * `body->>'expiresAt'` timestamp is at or before `nowIso`.
 * Runs under the same tenant/system RLS transaction as other state helpers.
 */
export async function deleteExpiredPostgresJsonObjectsByPrefix(input: {
  readonly orgId: string | null;
  readonly pathPrefix: string;
  readonly nowIso: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    const prefix = input.pathPrefix.trim();
    if (!prefix) return 0;
    const orgId = input.orgId?.trim() || null;
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query(
        `DELETE FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1
           AND starts_with(path, $2)
           AND (body ? 'expiresAt')
           AND (body->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
           AND (body->>'expiresAt')::timestamptz <= $3::timestamptz`,
        [homeKey, prefix, input.nowIso]
      );
      return result.rowCount ?? 0;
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
    const homeKey = resolveStateNamespace(env);
    const key = canonicalStatePath(path, home);
    const orgId = orgIdFromStatePath(path, home);
    for (let attempt = 0; attempt < 10_000; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(attempt, 20)));
      }
      const snapshot = await withRoleTransaction(env, orgId, async (client) => {
        const existing = await client.query<{ body: unknown; version: string }>(
          `SELECT body, version FROM ${CLAWQL_STATE_TABLE} WHERE home = $1 AND path = $2`,
          [homeKey, key]
        );
        if (existing.rowCount === 0 || !existing.rows[0]) {
          return { current: null as Record<string, unknown> | null, version: 0n };
        }
        return {
          current: parseBody(path, existing.rows[0].body),
          version: BigInt(existing.rows[0].version),
        };
      });
      const next = await change(snapshot.current);
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        throw new Error(`updateJsonObject change must return an object: ${path}`);
      }
      const wrote = await withRoleTransaction(env, orgId, async (client) => {
        if (snapshot.version === 0n) {
          const inserted = await client.query(
            `INSERT INTO ${CLAWQL_STATE_TABLE} (home, path, org_id, version, body, updated_at)
             VALUES ($1, $2, $3, 1, $4::jsonb, now())
             ON CONFLICT (home, path) DO NOTHING`,
            [homeKey, key, orgId, JSON.stringify(next)]
          );
          return (inserted.rowCount ?? 0) > 0;
        }
        const updated = await client.query(
          `UPDATE ${CLAWQL_STATE_TABLE}
           SET body = $4::jsonb, version = version + 1, updated_at = now(), org_id = $3
           WHERE home = $1 AND path = $2 AND version = $5`,
          [homeKey, key, orgId, JSON.stringify(next), snapshot.version.toString()]
        );
        return (updated.rowCount ?? 0) > 0;
      });
      if (wrote) return next;
    }
    throw new StateDatabaseError({
      reason: `state update conflicted too many times: ${path}`,
    });
  });
}

/**
 * Relative `clawql_state.path` values for `home`. Returns names only, never
 * bodies. Callable only through the system role so a tenant query cannot
 * enumerate other orgs.
 */
/**
 * Relative paths visible to one org. Uses the tenant role so the query
 * cannot see another org's rows.
 */
export async function listPostgresJsonStatePathsForOrg(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string[]> {
  return runStatePromise(async () => {
    const homeKey = resolveStateNamespace(env);
    const id = orgId.trim();
    if (!id) {
      throw new StateDatabaseError({
        reason: "org id is required to list org state paths",
      });
    }
    return withRoleTransaction(env, id, async (client) => {
      const result = await client.query<{ path: string }>(
        `SELECT path FROM ${CLAWQL_STATE_TABLE} WHERE home = $1 ORDER BY path`,
        [homeKey]
      );
      return result.rows.map((row) => row.path);
    });
  });
}

let listPostgresJsonStatePathsCalls = 0;

/** Test-only: count of `listPostgresJsonStatePaths` calls since last reset. */
export function listPostgresJsonStatePathsCallCountForTests(): number {
  return listPostgresJsonStatePathsCalls;
}

let listPostgresJsonObjectsByPrefixCalls = 0;
let listPostgresJsonObjectsByPathsCalls = 0;
let listPostgresJsonObjectsByPathsRows = 0;

/** Test-only: reset the `listPostgresJsonStatePaths` counter. */
export function resetListPostgresJsonStatePathsCallCountForTests(): void {
  listPostgresJsonStatePathsCalls = 0;
}

/** Test-only: number of `listPostgresJsonObjectsByPrefix` calls since last reset. */
export function listPostgresJsonObjectsByPrefixCallCountForTests(): number {
  return listPostgresJsonObjectsByPrefixCalls;
}

/** Test-only: reset the `listPostgresJsonObjectsByPrefix` counter. */
export function resetListPostgresJsonObjectsByPrefixCallCountForTests(): void {
  listPostgresJsonObjectsByPrefixCalls = 0;
}

/** Test-only: number of `listPostgresJsonObjectsByPaths` calls since last reset. */
export function listPostgresJsonObjectsByPathsCallCountForTests(): number {
  return listPostgresJsonObjectsByPathsCalls;
}

/** Test-only: total rows returned by `listPostgresJsonObjectsByPaths` since last reset. */
export function listPostgresJsonObjectsByPathsRowCountForTests(): number {
  return listPostgresJsonObjectsByPathsRows;
}

/** Test-only: reset `listPostgresJsonObjectsByPaths` call and row counters. */
export function resetListPostgresJsonObjectsByPathsStatsForTests(): void {
  listPostgresJsonObjectsByPathsCalls = 0;
  listPostgresJsonObjectsByPathsRows = 0;
}

/**
 * Delete expired `Dashboard/agent-chat-control-results/<id>.json` rows across all
 * orgs in `home` using the partial expiry index, without listing all state paths.
 * Callable only via the system role; RLS restricts the sweeper role exclusively
 * to control-result rows.
 */
export async function deleteExpiredControlResultRows(input: {
  readonly nowIso: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const parsedNow = Date.parse(input.nowIso);
    if (!Number.isFinite(parsedNow)) {
      throw new StateDatabaseError({
        reason: `invalid ISO timestamp for control result sweep: ${input.nowIso}`,
      });
    }
    const normalizedNowIso = new Date(parsedNow).toISOString();
    await ensureSchema(env);
    const homeKey = resolveStateNamespace(env);
    const p = getSystemPool(env);
    const client = await p.connect();
    try {
      await assertLoginCannotOwnOrAssumeSystem(client, "system");
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${CLAWQL_STATE_SYSTEM_ROLE}`);
      const result = await client.query<{ deleted: number }>(
        `SELECT clawql_delete_expired_control_results($1, $2) AS deleted`,
        [homeKey, normalizedNowIso]
      );
      await client.query("COMMIT");
      return Number(result.rows[0]?.deleted ?? 0);
    } catch (cause) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* connection may already be dead */
      }
      if (cause instanceof StateDatabaseError) throw cause;
      throw wrapDbError(cause, "sweep-control-results");
    } finally {
      client.release();
    }
  });
}

export async function listPostgresJsonStatePaths(
  env: NodeJS.ProcessEnv = process.env
): Promise<string[]> {
  listPostgresJsonStatePathsCalls += 1;
  return runStatePromise(async () => {
    await ensureSchema(env);
    const homeKey = resolveStateNamespace(env);
    const p = getSystemPool(env);
    const client = await p.connect();
    try {
      await assertLoginCannotOwnOrAssumeSystem(client, "system");
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${CLAWQL_STATE_SYSTEM_ROLE}`);
      const result = await client.query<{ path: string }>(
        `SELECT path FROM clawql_list_state_paths($1)`,
        [homeKey]
      );
      await client.query("COMMIT");
      return result.rows.map((row) => row.path);
    } catch (cause) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* connection may already be dead */
      }
      if (cause instanceof StateDatabaseError) throw cause;
      throw wrapDbError(cause, "list");
    } finally {
      client.release();
    }
  });
}

export async function readPostgresJsonStateRow(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<JsonStateRow | null> {
  return runStatePromise(async () => {
    const home = resolveStateHome(env);
    const homeKey = resolveStateNamespace(env);
    const key = canonicalStatePath(path, home);
    const orgId = orgIdFromStatePath(path, home);
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{
        path: string;
        org_id: string | null;
        version: string;
        body: unknown;
      }>(
        `SELECT path, org_id, version, body FROM ${CLAWQL_STATE_TABLE} WHERE home = $1 AND path = $2`,
        [homeKey, key]
      );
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
  await ensureSchema(env);
  const p = input.role === "system" ? getSystemPool(env) : getPool(env);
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

export async function closeStatePostgresPools(): Promise<void> {
  removeStopTask?.();
  removeStopTask = undefined;
  verifiedLoginRoles.clear();
  if (pool) {
    await pool.end().catch(() => undefined);
    pool = null;
    poolUrl = null;
    schemaReady = false;
    schemaApply = null;
  }
  if (systemPool) {
    await systemPool.end().catch(() => undefined);
    systemPool = null;
    systemPoolUrl = null;
  }
}

export const resetStatePostgresPoolForTests = closeStatePostgresPools;

async function withAdminLock<T>(
  env: NodeJS.ProcessEnv,
  fn: (client: PgClient) => Promise<T>
): Promise<T> {
  const url = stateAdminDatabaseUrl(env);
  if (!url) {
    throw new StateDatabaseError({
      reason: "CLAWQL_STATE_DATABASE_ADMIN_URL is required for schema admin",
    });
  }
  const admin = makePool(url);
  try {
    return await withSchemaLock(admin, fn);
  } finally {
    await admin.end().catch(() => undefined);
  }
}

/**
 * Hold a database lock for the rest of this test file.
 * Vitest runs files in parallel; truncate and drop must not overlap another file.
 */
export async function acquireStatePostgresTestLock(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (testSuiteLockClient) return;
  const url = stateAdminDatabaseUrl(env);
  if (!url) {
    throw new StateDatabaseError({
      reason: "CLAWQL_STATE_DATABASE_ADMIN_URL is required for schema admin",
    });
  }
  const client = surviveLostPgConnection(new pg.Client({ connectionString: url }), "state");
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [TEST_SUITE_LOCK_KEY]);
    testSuiteLockClient = client;
  } catch (cause) {
    await client.end().catch(() => undefined);
    throw cause;
  }
}

export async function releaseStatePostgresTestLock(): Promise<void> {
  const client = testSuiteLockClient;
  testSuiteLockClient = null;
  if (!client) return;
  try {
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [TEST_SUITE_LOCK_KEY]);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Admin path for tests. Truncates every row. */
export async function truncateStateTableForTests(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await bootstrapStateSchemaAsAdmin(env);
  await withAdminLock(env, async (client) => {
    await client.query(
      `TRUNCATE ${CLAWQL_STATE_TABLE}, ${CLAWQL_AUDIT_CHAIN_TABLE}, ${CLAWQL_RATE_LIMITS_TABLE}, ${CLAWQL_ERASURE_TOMBSTONES_TABLE}, ${CLAWQL_DOCUMENT_JOBS_TABLE}, ${CLAWQL_DOCUMENT_STAGING_TABLE}, ${CLAWQL_PREVIEW_FRAMES_TABLE}`
    );
  });
}

/** Drop the state tables so the next helper call must see admin bootstrap again. */
export async function dropStateTableForTests(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await withAdminLock(env, async (client) => {
    for (const table of [
      CLAWQL_STATE_TABLE,
      CLAWQL_AUDIT_CHAIN_TABLE,
      CLAWQL_RATE_LIMITS_TABLE,
      CLAWQL_ERASURE_TOMBSTONES_TABLE,
      CLAWQL_DOCUMENT_JOBS_TABLE,
      CLAWQL_DOCUMENT_STAGING_TABLE,
      CLAWQL_PREVIEW_FRAMES_TABLE,
    ]) {
      const present = await client.query<{ present: boolean }>(
        `SELECT to_regclass('public.${table}') IS NOT NULL AS present`
      );
      if (present.rows[0]?.present) {
        const rows = await client.query(`SELECT 1 FROM ${table} LIMIT 1`);
        if ((rows.rowCount ?? 0) > 0) {
          throw new StateDatabaseError({
            reason: `refusing to drop ${table} because it still has rows`,
          });
        }
      }
    }
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_PREVIEW_FRAMES_TABLE}`);
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_DOCUMENT_STAGING_TABLE}`);
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_DOCUMENT_JOBS_TABLE}`);
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_ERASURE_TOMBSTONES_TABLE}`);
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_RATE_LIMITS_TABLE}`);
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_AUDIT_CHAIN_TABLE}`);
    await client.query(`DROP TABLE IF EXISTS ${CLAWQL_STATE_TABLE}`);
  });
  schemaReady = false;
}

export type PostgresAuditChainTip = {
  readonly seq: number;
  readonly hash: string;
};

export type PostgresAuditChainSealedRecord = Record<string, unknown> & {
  readonly id: string;
  readonly orgId: string;
  readonly writtenAt: string;
  readonly seq: number;
  readonly prev_hash: string;
  readonly hash: string;
};

function requireValidAuditOrgId(rawOrgId: string): string {
  const id = rawOrgId.trim();
  if (!orgIdLooksValid(id)) {
    throw new StateDatabaseError({
      reason: `invalid org id for audit chain: ${rawOrgId}`,
    });
  }
  return id;
}

function parseAuditChainRecord(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`corrupt audit-chain record (expected object): ${context}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Append one sealed record to `clawql_audit_chain` under a per-`(home, org_id)`
 * transaction advisory lock so concurrent appends across replicas produce one
 * strictly linear hash chain.
 */
export async function appendPostgresAuditChainRecord<
  T extends PostgresAuditChainSealedRecord,
>(input: {
  readonly orgId: string;
  readonly recordId: string;
  readonly retry?: boolean;
  readonly seal: (prev: PostgresAuditChainTip) => T;
  readonly env?: NodeJS.ProcessEnv;
  /** Once aborted, nothing is saved, so a caller that gave up gets no late record. */
  readonly signal?: AbortSignal;
}): Promise<T> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const orgId = requireValidAuditOrgId(input.orgId);
    const homeKey = resolveStateNamespace(env);
    return withRoleTransaction(env, orgId, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `clawql_audit_chain:${JSON.stringify([homeKey, orgId])}`,
      ]);
      input.signal?.throwIfAborted();
      if (input.retry) {
        const existing = await client.query<{ record: unknown }>(
          `SELECT record FROM ${CLAWQL_AUDIT_CHAIN_TABLE}
           WHERE home = $1 AND org_id = $2 AND record_id = $3
           ORDER BY seq ASC LIMIT 1`,
          [homeKey, orgId, input.recordId]
        );
        if (existing.rowCount && existing.rows[0]) {
          return parseAuditChainRecord(existing.rows[0].record, `${orgId}:${input.recordId}`) as T;
        }
      }
      const tipResult = await client.query<{ seq: string; hash: string }>(
        `SELECT seq, hash FROM ${CLAWQL_AUDIT_CHAIN_TABLE}
         WHERE home = $1 AND org_id = $2
         ORDER BY seq DESC LIMIT 1`,
        [homeKey, orgId]
      );
      const tipRow = tipResult.rows[0];
      const prev: PostgresAuditChainTip = tipRow
        ? { seq: Number(tipRow.seq), hash: tipRow.hash }
        : { seq: 0, hash: HASH_CHAIN_GENESIS };
      const sealed = input.seal(prev);
      await client.query(
        `INSERT INTO ${CLAWQL_AUDIT_CHAIN_TABLE}
           (home, org_id, seq, record_id, prev_hash, hash, record, written_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz)`,
        [
          homeKey,
          orgId,
          sealed.seq,
          sealed.id,
          sealed.prev_hash,
          sealed.hash,
          JSON.stringify(sealed),
          sealed.writtenAt,
        ]
      );
      input.signal?.throwIfAborted();
      return sealed;
    });
  });
}

/**
 * Append several records for one company in one transaction, in the given order. A record
 * whose id is already saved is left as it is, so the same batch can be sent again.
 */
export async function appendPostgresAuditChainRecords(input: {
  readonly orgId: string;
  readonly records: readonly {
    readonly recordId: string;
    readonly seal: (prev: PostgresAuditChainTip) => PostgresAuditChainSealedRecord;
  }[];
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  if (input.records.length === 0) return;
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const orgId = requireValidAuditOrgId(input.orgId);
    const homeKey = resolveStateNamespace(env);
    return withRoleTransaction(env, orgId, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `clawql_audit_chain:${JSON.stringify([homeKey, orgId])}`,
      ]);
      const saved = await client.query<{ record_id: string }>(
        `SELECT record_id FROM ${CLAWQL_AUDIT_CHAIN_TABLE}
         WHERE home = $1 AND org_id = $2 AND record_id = ANY($3::text[])`,
        [homeKey, orgId, input.records.map((r) => r.recordId)]
      );
      const known = new Set(saved.rows.map((row) => row.record_id));
      const tipResult = await client.query<{ seq: string; hash: string }>(
        `SELECT seq, hash FROM ${CLAWQL_AUDIT_CHAIN_TABLE}
         WHERE home = $1 AND org_id = $2
         ORDER BY seq DESC LIMIT 1`,
        [homeKey, orgId]
      );
      const tipRow = tipResult.rows[0];
      let tip: PostgresAuditChainTip = tipRow
        ? { seq: Number(tipRow.seq), hash: tipRow.hash }
        : { seq: 0, hash: HASH_CHAIN_GENESIS };
      const sealed: PostgresAuditChainSealedRecord[] = [];
      for (const { recordId, seal } of input.records) {
        if (known.has(recordId)) continue;
        const next = seal(tip);
        sealed.push(next);
        tip = { seq: next.seq, hash: next.hash };
      }
      if (sealed.length === 0) return;
      await client.query(
        `INSERT INTO ${CLAWQL_AUDIT_CHAIN_TABLE}
           (home, org_id, seq, record_id, prev_hash, hash, record, written_at)
         SELECT $1, $2, r.seq, r.record_id, r.prev_hash, r.hash, r.record::jsonb, r.written_at
         FROM unnest($3::bigint[], $4::text[], $5::text[], $6::text[], $7::text[], $8::timestamptz[])
           AS r(seq, record_id, prev_hash, hash, record, written_at)
         ORDER BY r.seq`,
        [
          homeKey,
          orgId,
          sealed.map((r) => r.seq),
          sealed.map((r) => r.id),
          sealed.map((r) => r.prev_hash),
          sealed.map((r) => r.hash),
          sealed.map((r) => JSON.stringify(r)),
          sealed.map((r) => r.writtenAt),
        ]
      );
    });
  });
}

export async function loadPostgresAuditChainRecords(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Only entries after this one. */
  readonly afterSeq?: number;
  readonly limit?: number;
}): Promise<Record<string, unknown>[]> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const orgId = requireValidAuditOrgId(input.orgId);
    const homeKey = resolveStateNamespace(env);
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{ record: unknown }>(
        `SELECT record FROM ${CLAWQL_AUDIT_CHAIN_TABLE}
         WHERE home = $1 AND org_id = $2 AND seq > $3
         ORDER BY seq ASC LIMIT $4`,
        [homeKey, orgId, input.afterSeq ?? 0, input.limit ?? null]
      );
      return result.rows.map((row, idx) =>
        parseAuditChainRecord(row.record, `${orgId}#${idx + 1}`)
      );
    });
  });
}

export async function readPostgresAuditChainTip(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PostgresAuditChainTip> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const orgId = requireValidAuditOrgId(input.orgId);
    const homeKey = resolveStateNamespace(env);
    return withRoleTransaction(env, orgId, async (client) => {
      const result = await client.query<{ seq: string; hash: string }>(
        `SELECT seq, hash FROM ${CLAWQL_AUDIT_CHAIN_TABLE}
         WHERE home = $1 AND org_id = $2
         ORDER BY seq DESC LIMIT 1`,
        [homeKey, orgId]
      );
      const row = result.rows[0];
      if (!row) return { seq: 0, hash: HASH_CHAIN_GENESIS };
      return { seq: Number(row.seq), hash: row.hash };
    });
  });
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export type PostgresSystemOrgScrubResult = {
  readonly rowsDeleted: number;
  readonly rowsScrubbed: number;
};

function stripScheduledComputerLabelsInPlace(rawList: unknown): {
  readonly list: unknown;
  readonly changed: boolean;
} {
  if (!Array.isArray(rawList)) return { list: rawList, changed: false };
  let changed = false;
  const next = rawList.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    if (!("label" in entry)) return entry;
    changed = true;
    const { label: _dropLabel, ...rest } = entry as Record<string, unknown>;
    return rest;
  });
  return { list: next, changed };
}

function scrubCompletedDeletionJobRecord(
  rawJob: unknown,
  orgId: string,
  idLower: string
): { readonly job: unknown; readonly changed: boolean } {
  if (!rawJob || typeof rawJob !== "object" || Array.isArray(rawJob)) {
    return { job: rawJob, changed: false };
  }
  const job = rawJob as Record<string, unknown>;
  if (job.status !== "completed") return { job: rawJob, changed: false };

  const orgIds = Array.isArray(job.orgIds)
    ? job.orgIds.filter((v): v is string => typeof v === "string")
    : [];
  const matchesTargetOrg = orgIds.some((o) => o === orgId || o.trim().toLowerCase() === idLower);

  // Strip computer labels from ALL already-saved completed jobs (legacy cleanup),
  // and strip Stripe/Supabase/email PII for the target erased org.
  let changed = false;
  const nextJob: Record<string, unknown> = { ...job };

  if (job.steps && typeof job.steps === "object" && !Array.isArray(job.steps)) {
    const steps = { ...(job.steps as Record<string, unknown>) };
    const runners = steps.runners;
    if (runners && typeof runners === "object" && !Array.isArray(runners)) {
      const runnersRec = runners as Record<string, unknown>;
      const stripped = stripScheduledComputerLabelsInPlace(runnersRec.scheduledComputers);
      if (stripped.changed) {
        steps.runners = { ...runnersRec, scheduledComputers: stripped.list };
        nextJob.steps = steps;
        changed = true;
      }
    }
  }
  if ("scheduledComputers" in job) {
    const strippedTop = stripScheduledComputerLabelsInPlace(job.scheduledComputers);
    if (strippedTop.changed) {
      nextJob.scheduledComputers = strippedTop.list;
      changed = true;
    }
  }

  if (matchesTargetOrg) {
    const hasStripe = Array.isArray(job.stripeCustomerIds) && job.stripeCustomerIds.length > 0;
    const hasSub = Array.isArray(job.supabaseSubjects) && job.supabaseSubjects.length > 0;
    const hasEmail = "email" in job || "emails" in job || "userEmail" in job;
    if (hasStripe || hasSub || hasEmail) {
      delete nextJob.email;
      delete nextJob.emails;
      delete nextJob.userEmail;
      nextJob.stripeCustomerIds = [];
      nextJob.supabaseSubjects = [];
      changed = true;
    }
  }

  return { job: changed ? nextJob : rawJob, changed };
}

/**
 * Remove org-specific system rows and scrub references to an erased org from
 * shared system JSON stores (`Payments/org-credits.json`, `Auth/identities.json`,
 * `Auth/issued-api-key-orgs.json`, `Dashboard/agent-chat-automation-index.json`,
 * `Payments/org-team-invites.json`, `Payments/usage.json`,
 * `Payments/cancelled-org-reminder-claims.json`, `Auth/account-deletion-jobs.json`,
 * and legacy `label` fields on `Dashboard/runner-pending-org-wipe/*`) using
 * `clawql_state_system`. Never touches `clawql_audit_chain`.
 */
export async function scrubPostgresSystemStateForErasedOrg(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<PostgresSystemOrgScrubResult> {
  return runStatePromise(async () => {
    const id = orgId.trim();
    if (!orgIdLooksValid(id)) {
      throw new StateDatabaseError({
        reason: `invalid org id for system state scrub: ${orgId}`,
      });
    }
    const idLower = id.toLowerCase();
    const homeKey = resolveStateNamespace(env);
    const exactPaths = Array.from(
      new Set([
        `Payments/credits-balances/${id}.json`,
        `Payments/credits-balances/${idLower}.json`,
        `Payments/credits-transfers/${id}.json`,
        `Payments/credits-transfers/${idLower}.json`,
      ])
    );
    const prefixes = Array.from(
      new Set([
        `Payments/credits-history/${escapeLikePattern(id)}/%`,
        `Payments/credits-history/${escapeLikePattern(idLower)}/%`,
        `agents/registry/orgs/${escapeLikePattern(id)}/%`,
        `agents/registry/orgs/${escapeLikePattern(idLower)}/%`,
        `network/registry/orgs/${escapeLikePattern(id)}/%`,
        `network/registry/orgs/${escapeLikePattern(idLower)}/%`,
        `idp-archive/${escapeLikePattern(id)}/%`,
        `idp-archive/${escapeLikePattern(idLower)}/%`,
      ])
    );

    return withRoleTransaction(env, null, async (client) => {
      const deletedExact = await client.query(
        `DELETE FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = ANY($2::text[])`,
        [homeKey, exactPaths]
      );
      let rowsDeleted = deletedExact.rowCount ?? 0;

      for (const pattern of prefixes) {
        const deletedPrefix = await client.query(
          `DELETE FROM ${CLAWQL_STATE_TABLE}
           WHERE home = $1 AND org_id IS NULL AND path LIKE $2 ESCAPE '\\'`,
          [homeKey, pattern]
        );
        rowsDeleted += deletedPrefix.rowCount ?? 0;
      }

      // System-level terminal cleanup index markers (`org_id IS NULL`) carrying `body->>'orgId'`.
      const deletedTerminalCleanupIndex = await client.query(
        `DELETE FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1
           AND org_id IS NULL
           AND path LIKE 'Dashboard/agent-chat-terminal-cleanup-index/%'
           AND lower(COALESCE(body->>'orgId', '')) = $2`,
        [homeKey, idLower]
      );
      rowsDeleted += deletedTerminalCleanupIndex.rowCount ?? 0;

      // System-level runner command expiry watch rows (`org_id IS NULL`) carrying `body->>'orgId'`.
      const deletedRunnerChannelWatch = await client.query(
        `DELETE FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1
           AND org_id IS NULL
           AND path LIKE 'Dashboard/runner-channel-watch/%'
           AND lower(COALESCE(body->>'orgId', '')) = $2`,
        [homeKey, idLower]
      );
      rowsDeleted += deletedRunnerChannelWatch.rowCount ?? 0;

      let rowsScrubbed = 0;

      // 1. Payments/org-credits.json
      const orgCreditsRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Payments/org-credits.json'`,
        [homeKey]
      );
      if (orgCreditsRes.rows[0]) {
        const body = parseBody("Payments/org-credits.json", orgCreditsRes.rows[0].body);
        const orgs = body.orgs;
        if (orgs && typeof orgs === "object" && !Array.isArray(orgs)) {
          const map = { ...(orgs as Record<string, unknown>) };
          let changed = false;
          for (const key of Object.keys(map)) {
            if (key === id || key.toLowerCase() === idLower) {
              delete map[key];
              changed = true;
            }
          }
          if (changed) {
            const nextBody = { ...body, orgs: map };
            await client.query(
              `UPDATE ${CLAWQL_STATE_TABLE}
               SET body = $2::jsonb, version = version + 1, updated_at = now()
               WHERE home = $1 AND org_id IS NULL AND path = 'Payments/org-credits.json'`,
              [homeKey, JSON.stringify(nextBody)]
            );
            rowsScrubbed += 1;
          }
        }
      }

      // 2. Auth/identities.json
      const identitiesRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Auth/identities.json'`,
        [homeKey]
      );
      if (identitiesRes.rows[0]) {
        const body = parseBody("Auth/identities.json", identitiesRes.rows[0].body);
        if (Array.isArray(body.users)) {
          let changed = false;
          const now = new Date().toISOString();
          const nextUsers = body.users.map((entry) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
            const rec = entry as Record<string, unknown>;
            if (!Array.isArray(rec.orgIds)) return entry;
            const filtered = rec.orgIds.filter(
              (item) =>
                typeof item !== "string" || (item !== id && item.trim().toLowerCase() !== idLower)
            );
            if (filtered.length !== rec.orgIds.length) {
              changed = true;
              return { ...rec, orgIds: filtered, updatedAt: now };
            }
            return entry;
          });
          if (changed) {
            const nextBody = { ...body, users: nextUsers };
            await client.query(
              `UPDATE ${CLAWQL_STATE_TABLE}
               SET body = $2::jsonb, version = version + 1, updated_at = now()
               WHERE home = $1 AND org_id IS NULL AND path = 'Auth/identities.json'`,
              [homeKey, JSON.stringify(nextBody)]
            );
            rowsScrubbed += 1;
          }
        }
      }

      // 3. Auth/issued-api-key-orgs.json
      const apiKeyIdxRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Auth/issued-api-key-orgs.json'`,
        [homeKey]
      );
      if (apiKeyIdxRes.rows[0]) {
        const body = parseBody("Auth/issued-api-key-orgs.json", apiKeyIdxRes.rows[0].body);
        const keys = body.keys;
        if (keys && typeof keys === "object" && !Array.isArray(keys)) {
          const nextKeys: Record<string, unknown> = {};
          let changed = false;
          const orgPathPrefix = `orgs/${id}/`;
          const orgPathPrefixLower = `orgs/${idLower}/`;
          for (const [keyId, val] of Object.entries(keys as Record<string, unknown>)) {
            const rec =
              val && typeof val === "object" && !Array.isArray(val)
                ? (val as { orgId?: unknown; path?: unknown })
                : null;
            const recOrg = typeof rec?.orgId === "string" ? rec.orgId.trim() : "";
            const recPath = typeof rec?.path === "string" ? rec.path.trim() : "";
            const matches =
              recOrg === id ||
              recOrg.toLowerCase() === idLower ||
              recPath.startsWith(orgPathPrefix) ||
              recPath.toLowerCase().startsWith(orgPathPrefixLower);
            if (matches) {
              changed = true;
            } else {
              nextKeys[keyId] = val;
            }
          }
          if (changed) {
            const nextBody = { ...body, keys: nextKeys };
            await client.query(
              `UPDATE ${CLAWQL_STATE_TABLE}
               SET body = $2::jsonb, version = version + 1, updated_at = now()
               WHERE home = $1 AND org_id IS NULL AND path = 'Auth/issued-api-key-orgs.json'`,
              [homeKey, JSON.stringify(nextBody)]
            );
            rowsScrubbed += 1;
          }
        }
      }

      // 4. Dashboard/agent-chat-automation-index.json
      const automationIdxRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Dashboard/agent-chat-automation-index.json'`,
        [homeKey]
      );
      if (automationIdxRes.rows[0]) {
        const body = parseBody(
          "Dashboard/agent-chat-automation-index.json",
          automationIdxRes.rows[0].body
        );
        if (Array.isArray(body.entries)) {
          const nextEntries = body.entries.filter((entry) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
            const recOrg =
              typeof (entry as { orgId?: unknown }).orgId === "string"
                ? (entry as { orgId: string }).orgId.trim().toLowerCase()
                : "";
            return recOrg !== idLower;
          });
          if (nextEntries.length !== body.entries.length) {
            const nextBody = { ...body, entries: nextEntries };
            await client.query(
              `UPDATE ${CLAWQL_STATE_TABLE}
               SET body = $2::jsonb, version = version + 1, updated_at = now()
               WHERE home = $1 AND org_id IS NULL AND path = 'Dashboard/agent-chat-automation-index.json'`,
              [homeKey, JSON.stringify(nextBody)]
            );
            rowsScrubbed += 1;
          }
        }
      }

      // 5. Payments/org-team-invites.json (remove pending/historical invitee emails for erased org)
      const invitesRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Payments/org-team-invites.json'`,
        [homeKey]
      );
      if (invitesRes.rows[0]) {
        const body = parseBody("Payments/org-team-invites.json", invitesRes.rows[0].body);
        const invites = body.invites;
        if (invites && typeof invites === "object" && !Array.isArray(invites)) {
          const nextInvites: Record<string, unknown> = {};
          let changed = false;
          for (const [inviteKey, val] of Object.entries(invites as Record<string, unknown>)) {
            const recOrg =
              val &&
              typeof val === "object" &&
              !Array.isArray(val) &&
              typeof (val as { orgId?: unknown }).orgId === "string"
                ? (val as { orgId: string }).orgId.trim().toLowerCase()
                : "";
            if (recOrg === idLower) {
              changed = true;
            } else {
              nextInvites[inviteKey] = val;
            }
          }
          if (changed) {
            const nextBody = { ...body, invites: nextInvites };
            await client.query(
              `UPDATE ${CLAWQL_STATE_TABLE}
               SET body = $2::jsonb, version = version + 1, updated_at = now()
               WHERE home = $1 AND org_id IS NULL AND path = 'Payments/org-team-invites.json'`,
              [homeKey, JSON.stringify(nextBody)]
            );
            rowsScrubbed += 1;
          }
        }
      }

      // 6. Payments/usage.json (remove erased org's usage records & memoryStoredMb entry)
      const usageRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Payments/usage.json'`,
        [homeKey]
      );
      if (usageRes.rows[0]) {
        const body = parseBody("Payments/usage.json", usageRes.rows[0].body);
        let changed = false;
        const nextBody: Record<string, unknown> = { ...body };
        if (Array.isArray(body.records)) {
          const nextRecords = body.records.filter((rec) => {
            if (!rec || typeof rec !== "object" || Array.isArray(rec)) return true;
            const tenant =
              typeof (rec as { tenantId?: unknown }).tenantId === "string"
                ? (rec as { tenantId: string }).tenantId.trim().toLowerCase()
                : "";
            return tenant !== idLower;
          });
          if (nextRecords.length !== body.records.length) {
            nextBody.records = nextRecords;
            changed = true;
          }
        }
        if (
          body.memoryStoredMb &&
          typeof body.memoryStoredMb === "object" &&
          !Array.isArray(body.memoryStoredMb)
        ) {
          const nextMem: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(body.memoryStoredMb as Record<string, unknown>)) {
            if (k === id || k.trim().toLowerCase() === idLower) {
              changed = true;
            } else {
              nextMem[k] = v;
            }
          }
          if (changed) {
            nextBody.memoryStoredMb = nextMem;
          }
        }
        if (changed) {
          await client.query(
            `UPDATE ${CLAWQL_STATE_TABLE}
             SET body = $2::jsonb, version = version + 1, updated_at = now()
             WHERE home = $1 AND org_id IS NULL AND path = 'Payments/usage.json'`,
            [homeKey, JSON.stringify(nextBody)]
          );
          rowsScrubbed += 1;
        }
      }

      // 7. Payments/cancelled-org-reminder-claims.json
      const reminderClaimsRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Payments/cancelled-org-reminder-claims.json'`,
        [homeKey]
      );
      if (reminderClaimsRes.rows[0]) {
        const body = parseBody(
          "Payments/cancelled-org-reminder-claims.json",
          reminderClaimsRes.rows[0].body
        );
        const claims = body.claims;
        if (claims && typeof claims === "object" && !Array.isArray(claims)) {
          const nextClaims: Record<string, unknown> = {};
          let changed = false;
          const keyPrefix = `${idLower}:`;
          for (const [k, v] of Object.entries(claims as Record<string, unknown>)) {
            if (k.trim().toLowerCase().startsWith(keyPrefix)) {
              changed = true;
            } else {
              nextClaims[k] = v;
            }
          }
          if (changed) {
            const nextBody = { ...body, claims: nextClaims };
            await client.query(
              `UPDATE ${CLAWQL_STATE_TABLE}
               SET body = $2::jsonb, version = version + 1, updated_at = now()
               WHERE home = $1 AND org_id IS NULL AND path = 'Payments/cancelled-org-reminder-claims.json'`,
              [homeKey, JSON.stringify(nextBody)]
            );
            rowsScrubbed += 1;
          }
        }
      }

      // 8. Auth/account-deletion-jobs.json — scrub PII and computer labels on completed jobs
      const deletionJobsRes = await client.query<{ body: unknown }>(
        `SELECT body FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id IS NULL AND path = 'Auth/account-deletion-jobs.json'`,
        [homeKey]
      );
      if (deletionJobsRes.rows[0]) {
        const body = parseBody("Auth/account-deletion-jobs.json", deletionJobsRes.rows[0].body);
        if (Array.isArray(body.jobs)) {
          let changed = false;
          const nextJobs = body.jobs.map((rawJob) => {
            const scrubbed = scrubCompletedDeletionJobRecord(rawJob, id, idLower);
            if (scrubbed.changed) changed = true;
            return scrubbed.job;
          });
          if (changed) {
            const nextBody = { ...body, jobs: nextJobs };
            await client.query(
              `UPDATE ${CLAWQL_STATE_TABLE}
               SET body = $2::jsonb, version = version + 1, updated_at = now()
               WHERE home = $1 AND org_id IS NULL AND path = 'Auth/account-deletion-jobs.json'`,
              [homeKey, JSON.stringify(nextBody)]
            );
            rowsScrubbed += 1;
          }
        }
      }

      // 9. Dashboard/runner-pending-org-wipe/* — strip any legacy `label` from already-saved records
      const scrubbedPendingWipes = await client.query(
        `UPDATE ${CLAWQL_STATE_TABLE}
         SET body = body - 'label', version = version + 1, updated_at = now()
         WHERE home = $1
           AND org_id IS NULL
           AND path LIKE 'Dashboard/runner-pending-org-wipe/%'
           AND (body ? 'label')`,
        [homeKey]
      );
      rowsScrubbed += scrubbedPendingWipes.rowCount ?? 0;

      return { rowsDeleted, rowsScrubbed };
    });
  });
}

export type PostgresAuditChainInvariantStatus = {
  readonly ok: boolean;
  readonly hasTable: boolean;
  readonly rlsForced: boolean;
  readonly hasTenantPolicy: boolean;
  readonly hasAbortUpdateTrigger: boolean;
  readonly hasAbortDeleteTrigger: boolean;
};

/**
 * Inspect Postgres catalog metadata to confirm `clawql_audit_chain` retains
 * forced RLS, tenant isolation policy, and both append-only abort triggers.
 */
export async function verifyPostgresAuditChainAppendOnlyInvariants(
  env: NodeJS.ProcessEnv = process.env
): Promise<PostgresAuditChainInvariantStatus> {
  return runStatePromise(async () => {
    const p = getPool(env);
    const client = await p.connect();
    try {
      const result = await client.query<{
        has_table: boolean;
        rls_forced: boolean;
        has_tenant_policy: boolean;
        has_abort_update: boolean;
        has_abort_delete: boolean;
      }>(
        `SELECT
           to_regclass('public.${CLAWQL_AUDIT_CHAIN_TABLE}') IS NOT NULL AS has_table,
           EXISTS (
             SELECT 1
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
               AND c.relrowsecurity
               AND c.relforcerowsecurity
           ) AS rls_forced,
           EXISTS (
             SELECT 1 FROM pg_policies
             WHERE schemaname = 'public'
               AND tablename = '${CLAWQL_AUDIT_CHAIN_TABLE}'
               AND policyname = 'clawql_audit_chain_tenant_iso'
           ) AS has_tenant_policy,
           EXISTS (
             SELECT 1 FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
               AND NOT t.tgisinternal
               AND t.tgname = 'clawql_audit_chain_abort_update'
           ) AS has_abort_update,
           EXISTS (
             SELECT 1 FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
               AND NOT t.tgisinternal
               AND t.tgname = 'clawql_audit_chain_abort_delete'
           ) AS has_abort_delete`
      );
      const row = result.rows[0];
      const hasTable = Boolean(row?.has_table);
      const rlsForced = Boolean(row?.rls_forced);
      const hasTenantPolicy = Boolean(row?.has_tenant_policy);
      const hasAbortUpdateTrigger = Boolean(row?.has_abort_update);
      const hasAbortDeleteTrigger = Boolean(row?.has_abort_delete);
      return {
        ok:
          hasTable &&
          rlsForced &&
          hasTenantPolicy &&
          hasAbortUpdateTrigger &&
          hasAbortDeleteTrigger,
        hasTable,
        rlsForced,
        hasTenantPolicy,
        hasAbortUpdateTrigger,
        hasAbortDeleteTrigger,
      };
    } catch (cause) {
      if (cause instanceof StateDatabaseError) throw cause;
      throw wrapDbError(cause, "audit-chain-invariants");
    } finally {
      client.release();
    }
  });
}

export function scrubPostgresSystemStateForErasedOrgEffect(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<PostgresSystemOrgScrubResult, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => scrubPostgresSystemStateForErasedOrg(orgId, env),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "system-state-scrub"),
  });
}

export function verifyPostgresAuditChainAppendOnlyInvariantsEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<PostgresAuditChainInvariantStatus, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => verifyPostgresAuditChainAppendOnlyInvariants(env),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "audit-chain-invariants"),
  });
}

export function appendPostgresAuditChainRecordEffect<
  T extends PostgresAuditChainSealedRecord,
>(input: {
  readonly orgId: string;
  readonly recordId: string;
  readonly retry?: boolean;
  readonly seal: (prev: PostgresAuditChainTip) => T;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<T, StateDatabaseError> {
  return Effect.tryPromise({
    try: (signal) => appendPostgresAuditChainRecord({ ...input, signal }),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "audit-chain-append"),
  });
}

export function loadPostgresAuditChainRecordsEffect(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly afterSeq?: number;
  readonly limit?: number;
}): Effect.Effect<readonly Record<string, unknown>[], StateDatabaseError> {
  return Effect.tryPromise({
    try: () => loadPostgresAuditChainRecords(input),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "audit-chain-load"),
  });
}

export function readPostgresAuditChainTipEffect(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<PostgresAuditChainTip, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => readPostgresAuditChainTip(input),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "audit-chain-tip"),
  });
}

export type PostgresRateLimitConsumeInput = {
  readonly scope: string;
  readonly bucketKey: string;
  readonly windowMs: number;
  readonly limit: number;
  /** How much to add to the bucket. Default 1. */
  readonly amount?: number;
  readonly nowMs?: number;
  readonly pruneExpired?: boolean;
  readonly env?: NodeJS.ProcessEnv;
};

export type PostgresRateLimitConsumeResult = {
  readonly allowed: boolean;
  readonly count: number;
  readonly windowStartMs: number;
  readonly expiresAtMs: number;
  readonly retryAfterSec: number;
};

let rateLimitConsumeCount = 0;
const RATE_LIMIT_OPPORTUNISTIC_PRUNE_EVERY = 64;
const DEV_FALLBACK_RATE_LIMIT_HMAC_SECRET = "clawql-dev-rate-limit-hmac-fallback-v1";
const MIN_RATE_LIMIT_HMAC_SECRET_LENGTH = 32;
const PLACEHOLDER_HMAC_SECRET_RE =
  /^(?:changeme|change-me|placeholder|replace-me|replace_me|your-secret|example-secret|todo|fixme)(?:[-_:\s].*)?$/i;

function isRateLimitEnvTruthy(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isHostedRateLimitEnv(env: NodeJS.ProcessEnv): boolean {
  if (isRateLimitEnvTruthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return true;
  const isProd = (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  if (!isProd) return false;
  return (
    isRateLimitEnvTruthy(env.CLAWQL_MANAGED_HOSTING) ||
    isRateLimitEnvTruthy(env.CLAWQL_HOSTED_MODE) ||
    Boolean(stateDatabaseUrl(env) && stateSystemDatabaseUrl(env))
  );
}

/**
 * Resolve the dedicated server HMAC secret (`CLAWQL_RATE_LIMIT_HMAC_SECRET`) used
 * to hash rate-limit bucket keys (emails, IPs, user ids, runner tokens, and pairs)
 * before storage in `clawql_rate_limits`.
 *
 * In hosted mode (`CLAWQL_MANAGED_MULTI_TENANT=1` or hosted production), ONLY
 * `CLAWQL_RATE_LIMIT_HMAC_SECRET` is accepted (minimum 32 chars, non-placeholder) —
 * connection secrets, session secrets, and Supabase JWT secrets are NEVER reused.
 */
export function resolveRateLimitHmacSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.CLAWQL_RATE_LIMIT_HMAC_SECRET?.trim() ?? "";
  if (isHostedRateLimitEnv(env)) {
    if (!secret) {
      throw new Error(
        "CLAWQL_RATE_LIMIT_HMAC_SECRET is required in hosted mode for keyed HMAC rate-limit bucket keys (never reuse CLAWQL_CONNECTION_SECRETS_KEY, CLAWQL_SESSION_SECRET, or CLAWQL_SUPABASE_JWT_SECRET)"
      );
    }
    if (secret.length < MIN_RATE_LIMIT_HMAC_SECRET_LENGTH) {
      throw new Error(
        `CLAWQL_RATE_LIMIT_HMAC_SECRET must be at least ${MIN_RATE_LIMIT_HMAC_SECRET_LENGTH} characters in hosted mode`
      );
    }
    if (PLACEHOLDER_HMAC_SECRET_RE.test(secret)) {
      throw new Error(
        "CLAWQL_RATE_LIMIT_HMAC_SECRET must not be a placeholder value in hosted mode"
      );
    }
    return secret;
  }
  return secret || DEV_FALLBACK_RATE_LIMIT_HMAC_SECRET;
}

/**
 * Compute a keyed HMAC-SHA256 digest (`hmac_v1:<64-hex>`) for sensitive rate-limit
 * bucket keys so plaintext emails and IP addresses are never written to `clawql_rate_limits`.
 */
export function hashRateLimitBucketKey(
  rawKey: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const normalized = rawKey.trim();
  if (!normalized) {
    throw new Error("rate limit bucketKey is required for HMAC hashing");
  }
  const secret = resolveRateLimitHmacSecret(env);
  const digest = createHmac("sha256", secret).update(normalized, "utf8").digest("hex");
  return `hmac_v1:${digest}`;
}

let inProcessRateLimitKeySecret: Buffer | undefined;

/**
 * Hash a limiter key that only ever lives in this process's memory. The key is
 * random per process, so the digest cannot be recomputed anywhere else. Use
 * {@link hashRateLimitBucketKey} for anything shared between replicas or stored.
 */
export function hashInProcessRateLimitKey(rawKey: string): string {
  inProcessRateLimitKeySecret ??= randomBytes(32);
  return createHmac("sha256", inProcessRateLimitKeySecret).update(rawKey, "utf8").digest("hex");
}

/**
 * Atomically increment one per-key fixed-window bucket in `clawql_rate_limits`
 * via a single `INSERT ... ON CONFLICT DO UPDATE` statement (no read-compare-retry).
 */
export async function consumePostgresRateLimit(
  input: PostgresRateLimitConsumeInput
): Promise<PostgresRateLimitConsumeResult> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    const scope = input.scope.trim();
    const bucketKey = input.bucketKey.trim();
    if (!scope || !bucketKey) {
      throw new StateDatabaseError({ reason: "rate limit scope and bucketKey are required" });
    }
    const windowMs = Math.max(1, Math.floor(input.windowMs));
    const limit = Math.max(1, Math.floor(input.limit));
    const amount = Math.max(1, Math.floor(input.amount ?? 1));
    const nowMs = Math.floor(input.nowMs ?? Date.now());
    const nextExpiresAtMs = nowMs + windowMs;
    rateLimitConsumeCount += 1;
    const shouldPrune =
      input.pruneExpired === true ||
      rateLimitConsumeCount % RATE_LIMIT_OPPORTUNISTIC_PRUNE_EVERY === 0;

    return withRoleTransaction(env, null, async (client) => {
      const result = await client.query<{
        count: number;
        window_start_ms: string;
        expires_at_ms: string;
      }>(
        `INSERT INTO ${CLAWQL_RATE_LIMITS_TABLE}
           (home, scope, bucket_key, window_start_ms, count, expires_at_ms)
         VALUES ($1, $2, $3, $4::bigint, $6::integer, $5::bigint)
         ON CONFLICT (home, scope, bucket_key) DO UPDATE SET
           window_start_ms = CASE
             WHEN ${CLAWQL_RATE_LIMITS_TABLE}.expires_at_ms <= $4::bigint THEN $4::bigint
             ELSE ${CLAWQL_RATE_LIMITS_TABLE}.window_start_ms
           END,
           count = CASE
             WHEN ${CLAWQL_RATE_LIMITS_TABLE}.expires_at_ms <= $4::bigint THEN $6::integer
             ELSE ${CLAWQL_RATE_LIMITS_TABLE}.count + $6::integer
           END,
           expires_at_ms = CASE
             WHEN ${CLAWQL_RATE_LIMITS_TABLE}.expires_at_ms <= $4::bigint THEN $5::bigint
             ELSE ${CLAWQL_RATE_LIMITS_TABLE}.expires_at_ms
           END
         RETURNING count, window_start_ms, expires_at_ms`,
        [homeKey, scope, bucketKey, String(nowMs), String(nextExpiresAtMs), amount]
      );
      if (shouldPrune) {
        await client.query(
          `DELETE FROM ${CLAWQL_RATE_LIMITS_TABLE} WHERE home = $1 AND expires_at_ms <= $2::bigint`,
          [homeKey, String(nowMs)]
        );
      }
      const row = result.rows[0]!;
      const count = Number(row.count);
      const windowStartMs = Number(row.window_start_ms);
      const expiresAtMs = Number(row.expires_at_ms);
      const allowed = count <= limit;
      const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));
      return { allowed, count, windowStartMs, expiresAtMs, retryAfterSec };
    });
  });
}

export async function decrementPostgresRateLimit(input: {
  readonly scope: string;
  readonly bucketKey: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  await runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    await withRoleTransaction(env, null, async (client) => {
      await client.query(
        `UPDATE ${CLAWQL_RATE_LIMITS_TABLE}
         SET count = GREATEST(0, count - 1)
         WHERE home = $1 AND scope = $2 AND bucket_key = $3`,
        [homeKey, input.scope.trim(), input.bucketKey.trim()]
      );
    });
  });
}

export async function resetPostgresRateLimitKey(input: {
  readonly scope: string;
  readonly bucketKey: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  await runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    await withRoleTransaction(env, null, async (client) => {
      await client.query(
        `DELETE FROM ${CLAWQL_RATE_LIMITS_TABLE}
         WHERE home = $1 AND scope = $2 AND bucket_key = $3`,
        [homeKey, input.scope.trim(), input.bucketKey.trim()]
      );
    });
  });
}

export async function pruneExpiredPostgresRateLimits(input?: {
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  return runStatePromise(async () => {
    const env = input?.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    const nowMs = Math.floor(input?.nowMs ?? Date.now());
    return withRoleTransaction(env, null, async (client) => {
      const deleted = await client.query(
        `DELETE FROM ${CLAWQL_RATE_LIMITS_TABLE}
         WHERE home = $1 AND expires_at_ms <= $2::bigint`,
        [homeKey, String(nowMs)]
      );
      return deleted.rowCount ?? 0;
    });
  });
}

export type PostgresRateLimitReadResult = {
  readonly count: number;
  readonly windowStartMs: number;
  readonly expiresAtMs: number;
};

/**
 * Read a single per-key bucket in `clawql_rate_limits` without incrementing it.
 * Returns `null` when absent or already expired at `nowMs`.
 */
export async function readPostgresRateLimit(input: {
  readonly scope: string;
  readonly bucketKey: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PostgresRateLimitReadResult | null> {
  return runStatePromise(async () => {
    const env = input.env ?? process.env;
    const homeKey = resolveStateNamespace(env);
    const scope = input.scope.trim();
    const bucketKey = input.bucketKey.trim();
    if (!scope || !bucketKey) {
      throw new StateDatabaseError({ reason: "rate limit scope and bucketKey are required" });
    }
    const nowMs = Math.floor(input.nowMs ?? Date.now());
    return withRoleTransaction(env, null, async (client) => {
      const result = await client.query<{
        count: number;
        window_start_ms: string;
        expires_at_ms: string;
      }>(
        `SELECT count, window_start_ms, expires_at_ms
         FROM ${CLAWQL_RATE_LIMITS_TABLE}
         WHERE home = $1 AND scope = $2 AND bucket_key = $3 AND expires_at_ms > $4::bigint`,
        [homeKey, scope, bucketKey, String(nowMs)]
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        count: Number(row.count),
        windowStartMs: Number(row.window_start_ms),
        expiresAtMs: Number(row.expires_at_ms),
      };
    });
  });
}

export function readPostgresRateLimitEffect(input: {
  readonly scope: string;
  readonly bucketKey: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<PostgresRateLimitReadResult | null, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => readPostgresRateLimit(input),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "rate-limit-read"),
  });
}

export function consumePostgresRateLimitEffect(
  input: PostgresRateLimitConsumeInput
): Effect.Effect<PostgresRateLimitConsumeResult, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => consumePostgresRateLimit(input),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "rate-limit-consume"),
  });
}

export class RateLimitStoreService extends Context.Service<
  RateLimitStoreService,
  {
    readonly read: (input: {
      readonly scope: string;
      readonly bucketKey: string;
      readonly nowMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<PostgresRateLimitReadResult | null, StateDatabaseError>;
    readonly consume: (
      input: PostgresRateLimitConsumeInput
    ) => Effect.Effect<PostgresRateLimitConsumeResult, StateDatabaseError>;
    readonly reset: (input: {
      readonly scope: string;
      readonly bucketKey: string;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<void, StateDatabaseError>;
    readonly pruneExpired: (input?: {
      readonly nowMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<number, StateDatabaseError>;
  }
>()("clawql/RateLimitStoreService") {}

export const RateLimitStoreLive = Layer.succeed(RateLimitStoreService, {
  read: readPostgresRateLimitEffect,
  consume: consumePostgresRateLimitEffect,
  reset: (input) =>
    Effect.tryPromise({
      try: () => resetPostgresRateLimitKey(input),
      catch: (cause) =>
        cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "rate-limit-reset"),
    }),
  pruneExpired: (input) =>
    Effect.tryPromise({
      try: () => pruneExpiredPostgresRateLimits(input),
      catch: (cause) =>
        cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "rate-limit-prune"),
    }),
});

export class AuditChainStoreService extends Context.Service<
  AuditChainStoreService,
  {
    readonly append: <T extends PostgresAuditChainSealedRecord>(input: {
      readonly orgId: string;
      readonly recordId: string;
      readonly retry?: boolean;
      readonly seal: (prev: PostgresAuditChainTip) => T;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<T, StateDatabaseError>;
    readonly load: (input: {
      readonly orgId: string;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<readonly Record<string, unknown>[], StateDatabaseError>;
    readonly readTip: (input: {
      readonly orgId: string;
      readonly env?: NodeJS.ProcessEnv;
    }) => Effect.Effect<PostgresAuditChainTip, StateDatabaseError>;
  }
>()("clawql/AuditChainStoreService") {}

export const AuditChainStoreLive = Layer.succeed(AuditChainStoreService, {
  append: appendPostgresAuditChainRecordEffect,
  load: loadPostgresAuditChainRecordsEffect,
  readTip: readPostgresAuditChainTipEffect,
});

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

export type PostgresErasureTombstoneRow = {
  readonly tombstoneKey: string;
  readonly kind: "org" | "note";
  readonly orgId: string | null;
  readonly notePath: string | null;
  readonly originalRelPath: string | null;
  readonly pathId: string | null;
  readonly contentHash: string | null;
  readonly deletionRef: string | null;
  readonly reason: string | null;
  readonly erasedAt: string;
};

/**
 * Atomically upsert an erasure tombstone in `clawql_erasure_tombstones` via the
 * shared `clawql_state_system` role so multiple console/gateway replicas with
 * separate disks share one consistent tombstone log.
 */
export async function upsertPostgresErasureTombstone(
  row: PostgresErasureTombstoneRow,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  await runStatePromise(async () => {
    const homeKey = resolveStateNamespace(env);
    await withRoleTransaction(env, null, async (client) => {
      await client.query(
        `INSERT INTO ${CLAWQL_ERASURE_TOMBSTONES_TABLE}
           (home, tombstone_key, kind, org_id, note_path, original_rel_path, path_id, content_hash, deletion_ref, reason, erased_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, now())
         ON CONFLICT (home, tombstone_key) DO UPDATE SET
           kind = EXCLUDED.kind,
           org_id = EXCLUDED.org_id,
           note_path = EXCLUDED.note_path,
           original_rel_path = COALESCE(EXCLUDED.original_rel_path, ${CLAWQL_ERASURE_TOMBSTONES_TABLE}.original_rel_path),
           path_id = COALESCE(EXCLUDED.path_id, ${CLAWQL_ERASURE_TOMBSTONES_TABLE}.path_id),
           content_hash = COALESCE(EXCLUDED.content_hash, ${CLAWQL_ERASURE_TOMBSTONES_TABLE}.content_hash),
           deletion_ref = COALESCE(EXCLUDED.deletion_ref, ${CLAWQL_ERASURE_TOMBSTONES_TABLE}.deletion_ref),
           reason = COALESCE(EXCLUDED.reason, ${CLAWQL_ERASURE_TOMBSTONES_TABLE}.reason),
           erased_at = GREATEST(${CLAWQL_ERASURE_TOMBSTONES_TABLE}.erased_at, EXCLUDED.erased_at),
           updated_at = now()`,
        [
          homeKey,
          row.tombstoneKey,
          row.kind,
          row.orgId,
          row.notePath,
          row.originalRelPath,
          row.pathId,
          row.contentHash,
          row.deletionRef,
          row.reason,
          row.erasedAt,
        ]
      );
    });
  });
}

export async function listPostgresErasureTombstones(
  env: NodeJS.ProcessEnv = process.env
): Promise<PostgresErasureTombstoneRow[]> {
  return runStatePromise(async () => {
    const homeKey = resolveStateNamespace(env);
    return withRoleTransaction(env, null, async (client) => {
      const result = await client.query<{
        tombstone_key: string;
        kind: "org" | "note";
        org_id: string | null;
        note_path: string | null;
        original_rel_path: string | null;
        path_id: string | null;
        content_hash: string | null;
        deletion_ref: string | null;
        reason: string | null;
        erased_at: Date | string;
      }>(
        `SELECT tombstone_key, kind, org_id, note_path, original_rel_path, path_id, content_hash, deletion_ref, reason, erased_at
         FROM ${CLAWQL_ERASURE_TOMBSTONES_TABLE}
         WHERE home = $1
         ORDER BY erased_at ASC, tombstone_key ASC`,
        [homeKey]
      );
      return result.rows.map((r) => ({
        tombstoneKey: r.tombstone_key,
        kind: r.kind,
        orgId: r.org_id,
        notePath: r.note_path,
        originalRelPath: r.original_rel_path,
        pathId: r.path_id,
        contentHash: r.content_hash,
        deletionRef: r.deletion_ref,
        reason: r.reason,
        erasedAt: r.erased_at instanceof Date ? r.erased_at.toISOString() : String(r.erased_at),
      }));
    });
  });
}

export function upsertPostgresErasureTombstoneEffect(
  row: PostgresErasureTombstoneRow,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => upsertPostgresErasureTombstone(row, env),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "erasure-tombstone-upsert"),
  });
}

export function listPostgresErasureTombstonesEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<readonly PostgresErasureTombstoneRow[], StateDatabaseError> {
  return Effect.tryPromise({
    try: () => listPostgresErasureTombstones(env),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "erasure-tombstone-list"),
  });
}

/**
 * Prune expired erasure tombstones (`erased_at < olderThanIso`) from
 * `clawql_erasure_tombstones` using the `clawql_state_system` role (T35 Decision 10).
 * Never touches tombstones whose `erased_at >= olderThanIso`.
 */
export async function prunePostgresErasureTombstones(
  olderThanIso: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  return runStatePromise(async () => {
    const homeKey = resolveStateNamespace(env);
    return withRoleTransaction(env, null, async (client) => {
      const result = await client.query(
        `DELETE FROM ${CLAWQL_ERASURE_TOMBSTONES_TABLE}
         WHERE home = $1 AND erased_at < $2::timestamptz`,
        [homeKey, olderThanIso]
      );
      return result.rowCount ?? 0;
    });
  });
}

export function prunePostgresErasureTombstonesEffect(
  olderThanIso: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<number, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => prunePostgresErasureTombstones(olderThanIso, env),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "erasure-tombstone-prune"),
  });
}

export type PendingExecutionsOrgDeleteResult = {
  readonly postgresDeleted: number;
  readonly sqliteDeleted: number;
};

type SqliteSyncDb = {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes?: number | bigint } | undefined;
  };
  close(): void;
};

function openSqliteSyncIfAvailable(dbPath: string): SqliteSyncDb | null {
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as { DatabaseSync: new (path: string) => SqliteSyncDb };
    return new mod.DatabaseSync(dbPath);
  } catch {
    try {
      const req = createRequire(import.meta.url);
      const mod = req("sqlite") as { DatabaseSync: new (path: string) => SqliteSyncDb };
      return new mod.DatabaseSync(dbPath);
    } catch {
      return null;
    }
  }
}

/**
 * Delete all `pending_executions` rows belonging to an erased organization
 * across both Postgres (`CLAWQL_PENDING_DATABASE_URL` and/or `CLAWQL_STATE_DATABASE_URL`)
 * and SQLite (`$CLAWQL_HOME/pending-executions.sqlite`).
 */
export async function deletePendingExecutionsForOrg(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PendingExecutionsOrgDeleteResult> {
  const env = input.env ?? process.env;
  const id = input.orgId.trim();
  if (!orgIdLooksValid(id)) {
    throw new StateDatabaseError({
      reason: `invalid org id for pending_executions delete: ${input.orgId}`,
    });
  }
  const idLower = id.toLowerCase();
  let postgresDeleted = 0;
  let sqliteDeleted = 0;

  const pgUrls = Array.from(
    new Set(
      [env.CLAWQL_PENDING_DATABASE_URL?.trim(), env.CLAWQL_STATE_DATABASE_URL?.trim()].filter(
        (u): u is string => Boolean(u)
      )
    )
  );
  for (const url of pgUrls) {
    const tempPool = surviveLostPgConnections(new Pool({ connectionString: url, max: 2 }), "state");
    try {
      const existsRes = await tempPool.query<{ exists: boolean }>(
        `SELECT to_regclass('public.pending_executions') IS NOT NULL AS exists`
      );
      if (existsRes.rows[0]?.exists) {
        const deleted = await tempPool.query(
          `DELETE FROM pending_executions WHERE org_id = $1 OR lower(org_id) = $2`,
          [id, idLower]
        );
        postgresDeleted += deleted.rowCount ?? 0;
      }
    } catch (cause) {
      // If pending_executions only lives on CLAWQL_PENDING_DATABASE_URL and the state DB role
      // lacks access to an unrelated table, only fail closed for the explicit pending DB URL.
      if (url === env.CLAWQL_PENDING_DATABASE_URL?.trim()) {
        throw wrapDbError(cause, "pending-executions-org-delete");
      }
      const code =
        cause && typeof cause === "object" && "code" in cause
          ? String((cause as { code?: unknown }).code ?? "")
          : "";
      if (code !== "42501" && code !== "42P01") {
        throw wrapDbError(cause, "pending-executions-org-delete");
      }
    } finally {
      await tempPool.end().catch(() => undefined);
    }
  }

  const sqlitePath = join(resolveStateHome(env), "pending-executions.sqlite");
  const sqliteExists = await access(sqlitePath)
    .then(() => true)
    .catch(() => false);
  if (sqliteExists) {
    const db = openSqliteSyncIfAvailable(sqlitePath);
    if (db) {
      try {
        const tableRow = db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type='table' AND name='pending_executions'`
          )
          .get();
        if (tableRow) {
          const res = db
            .prepare(`DELETE FROM pending_executions WHERE org_id = ? OR lower(org_id) = ?`)
            .run(id, idLower);
          sqliteDeleted += Number(res?.changes ?? 0);
        }
      } finally {
        db.close();
      }
    }
  }

  return { postgresDeleted, sqliteDeleted };
}

export function deletePendingExecutionsForOrgEffect(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<PendingExecutionsOrgDeleteResult, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => deletePendingExecutionsForOrg(input),
    catch: (cause) =>
      cause instanceof StateDatabaseError
        ? cause
        : wrapDbError(cause, "pending-executions-org-delete"),
  });
}

export type PostgresDocumentJobRow = {
  readonly jobId: string;
  readonly uploaderUserId: string;
  readonly status: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly startedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly payload: Record<string, unknown>;
};

export async function upsertPostgresDocumentJob(input: {
  readonly orgId: string;
  readonly row: PostgresDocumentJobRow;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  await runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      await client.query(
        `INSERT INTO ${CLAWQL_DOCUMENT_JOBS_TABLE}
           (home, org_id, job_id, uploader_user_id, status, lease_owner, lease_expires_at, started_at, created_at, updated_at, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
         ON CONFLICT (home, org_id, job_id) DO UPDATE SET
           uploader_user_id = EXCLUDED.uploader_user_id,
           status = EXCLUDED.status,
           lease_owner = EXCLUDED.lease_owner,
           lease_expires_at = EXCLUDED.lease_expires_at,
           started_at = EXCLUDED.started_at,
           updated_at = EXCLUDED.updated_at,
           payload = EXCLUDED.payload`,
        [
          home,
          input.orgId,
          input.row.jobId,
          input.row.uploaderUserId,
          input.row.status,
          input.row.leaseOwner,
          input.row.leaseExpiresAt,
          input.row.startedAt,
          input.row.createdAt,
          input.row.updatedAt,
          JSON.stringify(input.row.payload),
        ]
      );
    })
  );
}

export async function listPostgresDocumentJobs(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown>[]> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{ payload: Record<string, unknown> }>(
        `SELECT payload
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2
         ORDER BY created_at DESC, job_id DESC`,
        [home, input.orgId]
      );
      return res.rows.map((r) => r.payload);
    })
  );
}

/** Every document job row, including a payload that is no longer a usable job. */
export async function listPostgresDocumentJobRecords(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly jobId: string; readonly payload: unknown }[]> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{ job_id: string; payload: unknown }>(
        `SELECT job_id, payload
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2
         ORDER BY created_at DESC, job_id DESC`,
        [home, input.orgId]
      );
      return res.rows.map((row) => ({ jobId: row.job_id, payload: row.payload }));
    })
  );
}

export async function getPostgresDocumentJob(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown> | null> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{ payload: Record<string, unknown> }>(
        `SELECT payload
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2 AND job_id = $3`,
        [home, input.orgId, input.jobId]
      );
      return res.rows[0]?.payload ?? null;
    })
  );
}

export async function deletePostgresDocumentJob(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2 AND job_id = $3`,
        [home, input.orgId, input.jobId]
      );
      return (res.rowCount ?? 0) > 0;
    })
  );
}

export async function updatePostgresDocumentJobAtomic<T extends Record<string, unknown>>(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly change: (current: T | null) => {
    readonly next: T | null;
    readonly row?: PostgresDocumentJobRow;
  };
  readonly env?: NodeJS.ProcessEnv;
}): Promise<T | null> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{ payload: T }>(
        `SELECT payload
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2 AND job_id = $3
         FOR UPDATE`,
        [home, input.orgId, input.jobId]
      );
      const current = res.rows[0]?.payload ?? null;
      const decision = input.change(current);
      if (!decision.next || !decision.row) {
        return current;
      }
      await client.query(
        `UPDATE ${CLAWQL_DOCUMENT_JOBS_TABLE}
         SET uploader_user_id = $4,
             status = $5,
             lease_owner = $6,
             lease_expires_at = $7,
             started_at = $8,
             updated_at = $9,
             payload = $10::jsonb
         WHERE home = $1 AND org_id = $2 AND job_id = $3`,
        [
          home,
          input.orgId,
          input.jobId,
          decision.row.uploaderUserId,
          decision.row.status,
          decision.row.leaseOwner,
          decision.row.leaseExpiresAt,
          decision.row.startedAt,
          decision.row.updatedAt,
          JSON.stringify(decision.row.payload),
        ]
      );
      return decision.next;
    })
  );
}

/**
 * Recover ONLY jobs whose `status = 'reading'` AND `lease_expires_at < now`.
 * Active leases held by another server replica are never disturbed.
 */
export async function recoverExpiredPostgresDocumentJobs(input: {
  readonly orgId: string;
  readonly maxRetries: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly requeued: number; readonly failed: number }> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const expired = await client.query<{
        job_id: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT job_id, payload
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND status = 'reading'
           AND (lease_expires_at IS NULL OR lease_expires_at < $3::timestamptz)
         FOR UPDATE SKIP LOCKED`,
        [home, input.orgId, nowIso]
      );
      let requeued = 0;
      let failed = 0;
      for (const row of expired.rows) {
        const cur = row.payload;
        const retries = typeof cur.retries === "number" ? cur.retries : 0;
        if (retries < input.maxRetries) {
          requeued += 1;
          const next = {
            ...cur,
            status: "waiting",
            retries: retries + 1,
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            updatedAt: nowIso,
          };
          await client.query(
            `UPDATE ${CLAWQL_DOCUMENT_JOBS_TABLE}
             SET status = 'waiting',
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = $4::timestamptz,
                 payload = $5::jsonb
             WHERE home = $1 AND org_id = $2 AND job_id = $3`,
            [home, input.orgId, row.job_id, nowIso, JSON.stringify(next)]
          );
        } else {
          failed += 1;
          const next = {
            ...cur,
            status: "failed",
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            updatedAt: nowIso,
            finishedAt: nowIso,
            error: "Interrupted after maximum retries (lease expired).",
          };
          await client.query(
            `UPDATE ${CLAWQL_DOCUMENT_JOBS_TABLE}
             SET status = 'failed',
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = $4::timestamptz,
                 payload = $5::jsonb
             WHERE home = $1 AND org_id = $2 AND job_id = $3`,
            [home, input.orgId, row.job_id, nowIso, JSON.stringify(next)]
          );
        }
      }
      return { requeued, failed };
    })
  );
}

/**
 * Atomically claim the next fair `waiting` job for `orgId` with a lease (`FOR UPDATE SKIP LOCKED`).
 * Fair per-user scheduling chooses the user with the oldest `MAX(started_at)` (`NULLS FIRST`),
 * so one user's large batch never starves another user across replicas.
 */
export async function claimNextFairPostgresDocumentJob(input: {
  readonly orgId: string;
  readonly leaseOwner: string;
  readonly leaseTtlMs: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Record<string, unknown> | null> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresIso = new Date(nowMs + Math.max(1_000, input.leaseTtlMs)).toISOString();
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const candidate = await client.query<{
        job_id: string;
        payload: Record<string, unknown>;
      }>(
        `WITH user_last_started AS (
           SELECT uploader_user_id, MAX(started_at) AS last_started
           FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
           WHERE home = $1 AND org_id = $2 AND started_at IS NOT NULL
           GROUP BY uploader_user_id
         )
         SELECT j.job_id, j.payload
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE} j
         LEFT JOIN user_last_started u ON u.uploader_user_id = j.uploader_user_id
         WHERE j.home = $1 AND j.org_id = $2 AND j.status = 'waiting'
         ORDER BY u.last_started ASC NULLS FIRST, j.created_at ASC, j.job_id ASC
         LIMIT 1
         FOR UPDATE OF j SKIP LOCKED`,
        [home, input.orgId]
      );
      const picked = candidate.rows[0];
      if (!picked) return null;
      const cur = picked.payload;
      const attempts = typeof cur.attempts === "number" ? cur.attempts : 0;
      const claimed = {
        ...cur,
        status: "reading",
        attempts: attempts + 1,
        leaseOwner: input.leaseOwner,
        leaseExpiresAt: leaseExpiresIso,
        startedAt: nowIso,
        updatedAt: nowIso,
        error: undefined,
      };
      await client.query(
        `UPDATE ${CLAWQL_DOCUMENT_JOBS_TABLE}
         SET status = 'reading',
             lease_owner = $4,
             lease_expires_at = $5::timestamptz,
             started_at = $6::timestamptz,
             updated_at = $6::timestamptz,
             payload = $7::jsonb
         WHERE home = $1 AND org_id = $2 AND job_id = $3`,
        [
          home,
          input.orgId,
          picked.job_id,
          input.leaseOwner,
          leaseExpiresIso,
          nowIso,
          JSON.stringify(claimed),
        ]
      );
      return claimed;
    })
  );
}

export async function renewPostgresDocumentJobLease(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly leaseOwner: string;
  readonly leaseTtlMs: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresIso = new Date(nowMs + Math.max(1_000, input.leaseTtlMs)).toISOString();
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query(
        `UPDATE ${CLAWQL_DOCUMENT_JOBS_TABLE}
         SET lease_expires_at = $5::timestamptz,
             updated_at = $6::timestamptz,
             payload = jsonb_set(
               jsonb_set(payload, '{leaseExpiresAt}', to_jsonb($5::text), true),
               '{updatedAt}', to_jsonb($6::text), true
             )
         WHERE home = $1
           AND org_id = $2
           AND job_id = $3
           AND status = 'reading'
           AND lease_owner = $4`,
        [home, input.orgId, input.jobId, input.leaseOwner, leaseExpiresIso, nowIso]
      );
      return (res.rowCount ?? 0) > 0;
    })
  );
}

export async function listPostgresOrgsWithPendingDocumentJobs(
  env: NodeJS.ProcessEnv = process.env
): Promise<string[]> {
  if (!stateDatabaseUrl(env) || !stateSystemDatabaseUrl(env)) return [];
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, null, async (client) => {
      const res = await client.query<{ org_id: string }>(
        `SELECT org_id FROM clawql_list_pending_doc_job_orgs($1)`,
        [home]
      );
      return res.rows.map((r) => r.org_id).filter(Boolean);
    })
  );
}

export async function writePostgresDocumentStagingBytes(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly bytes: Uint8Array;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  await runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      await client.query(
        `INSERT INTO ${CLAWQL_DOCUMENT_STAGING_TABLE} (home, org_id, job_id, bytes)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (home, org_id, job_id) DO UPDATE SET bytes = EXCLUDED.bytes`,
        [home, input.orgId, input.jobId, Buffer.from(input.bytes)]
      );
    })
  );
}

export async function readPostgresDocumentStagingBytes(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Uint8Array | null> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{ bytes: Buffer }>(
        `SELECT bytes
         FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1 AND org_id = $2 AND job_id = $3`,
        [home, input.orgId, input.jobId]
      );
      const buf = res.rows[0]?.bytes;
      return buf ? new Uint8Array(buf) : null;
    })
  );
}

export async function deletePostgresDocumentStagingBytes(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  await runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1 AND org_id = $2 AND job_id = $3`,
        [home, input.orgId, input.jobId]
      );
    })
  );
}

/**
 * Delete ALL document conversion jobs and staged bytes for an org in Postgres
 * (used during company deletion and T32/#1940 post-restore erasure replay).
 */
export async function deletePostgresOrgDocumentJobsAndStaging(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly jobsDeleted: number; readonly stagingDeleted: number }> {
  const env = input.env ?? process.env;
  if (!stateDatabaseUrl(env)) return { jobsDeleted: 0, stagingDeleted: 0 };
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const staging = await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1 AND org_id = $2`,
        [home, input.orgId]
      );
      const jobs = await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2`,
        [home, input.orgId]
      );
      return {
        jobsDeleted: jobs.rowCount ?? 0,
        stagingDeleted: staging.rowCount ?? 0,
      };
    })
  );
}

/**
 * Delete all org-scoped rows from `clawql_state`, `clawql_document_jobs`, and
 * `clawql_document_staging` for a deleted org (preserves append-only WORM audit chain).
 * Also invoked by T32/#1940 post-restore erasure replay.
 */
export async function deletePostgresOrgStateRows(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{
  readonly stateDeleted: number;
  readonly jobsDeleted: number;
  readonly stagingDeleted: number;
}> {
  const env = input.env ?? process.env;
  if (!stateDatabaseUrl(env)) {
    return { stateDeleted: 0, jobsDeleted: 0, stagingDeleted: 0 };
  }
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const staging = await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1 AND org_id = $2`,
        [home, input.orgId]
      );
      const jobs = await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2`,
        [home, input.orgId]
      );
      await client.query(
        `DELETE FROM public.${CLAWQL_PREVIEW_FRAMES_TABLE}
         WHERE home = $1 AND org_id = $2`,
        [home, input.orgId]
      );
      const state = await client.query(
        `DELETE FROM ${CLAWQL_STATE_TABLE}
         WHERE home = $1 AND org_id = $2`,
        [home, input.orgId]
      );
      return {
        stateDeleted: state.rowCount ?? 0,
        jobsDeleted: jobs.rowCount ?? 0,
        stagingDeleted: staging.rowCount ?? 0,
      };
    })
  );
}

export async function listPostgresOrgsWithExpiredFailedDocumentStaging(input: {
  readonly olderThanIso: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<string[]> {
  const env = input.env ?? process.env;
  if (!stateDatabaseUrl(env) || !stateSystemDatabaseUrl(env)) return [];
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, null, async (client) => {
      const res = await client.query<{ org_id: string }>(
        `SELECT org_id FROM clawql_list_expired_failed_staging_orgs($1, $2::timestamptz)`,
        [home, input.olderThanIso]
      );
      return res.rows.map((r) => r.org_id).filter(Boolean);
    })
  );
}

/**
 * Remove staged bytes (including partial batch page pictures) AND `batchProgress`
 * for `failed` jobs older than `olderThanIso` (default 7 days), clearing
 * `stagingRelPath` and `batchProgress` from the job payload.
 */
export async function pruneExpiredFailedPostgresDocumentStaging(input: {
  readonly orgId: string;
  readonly olderThanIso: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  const env = input.env ?? process.env;
  if (!stateDatabaseUrl(env)) return 0;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const stale = await client.query<{ job_id: string }>(
        `SELECT job_id
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND status = 'failed'
           AND (
             ((payload->>'stagingRelPath') IS NOT NULL AND (payload->>'stagingRelPath') <> '')
             OR (payload ? 'batchProgress')
           )
           AND updated_at < $3::timestamptz
         FOR UPDATE SKIP LOCKED`,
        [home, input.orgId, input.olderThanIso]
      );
      if (stale.rows.length === 0) return 0;
      const ids = stale.rows.map((r) => r.job_id);
      await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND split_part(job_id, ':page:', 1) = ANY($3::text[])`,
        [home, input.orgId, ids]
      );
      await client.query(
        `UPDATE ${CLAWQL_DOCUMENT_JOBS_TABLE}
         SET payload = payload - 'stagingRelPath' - 'batchProgress'
         WHERE home = $1 AND org_id = $2 AND job_id = ANY($3::text[])`,
        [home, input.orgId, ids]
      );
      return ids.length;
    })
  );
}

export type PostgresOrgStateDeleteResult = {
  readonly stateDeleted: number;
  readonly jobsDeleted: number;
  readonly stagingDeleted: number;
};

export function deletePostgresOrgStateRowsEffect(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<PostgresOrgStateDeleteResult, StateDatabaseError> {
  return Effect.tryPromise({
    try: () => deletePostgresOrgStateRows(input),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "org-state-delete"),
  });
}

/**
 * Remove any `clawql_document_jobs` and `clawql_document_staging` rows (including
 * per-batch staged page picture rows keyed as `<jobId>:page:<N>`) for a specific
 * erased note/original inside a surviving org (used by T32/#1940 post-restore
 * erasure replay).
 */
export async function deletePostgresDocumentJobsAndStagingForNote(input: {
  readonly orgId: string;
  readonly notePath: string;
  readonly originalRelPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly jobsDeleted: number; readonly stagingDeleted: number }> {
  const env = input.env ?? process.env;
  if (!stateDatabaseUrl(env)) return { jobsDeleted: 0, stagingDeleted: 0 };
  const home = resolveStateNamespace(env);
  const notePath = input.notePath.trim().replace(/\\/g, "/");
  const originalPath = input.originalRelPath?.trim().replace(/\\/g, "/") || null;
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const matched = await client.query<{ job_id: string }>(
        `SELECT job_id
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND (
             payload->>'notePath' = $3
             OR ($4::text IS NOT NULL AND (payload->>'originalPath' = $4 OR payload->>'originalRelPath' = $4))
           )`,
        [home, input.orgId, notePath, originalPath]
      );
      if (matched.rows.length === 0) return { jobsDeleted: 0, stagingDeleted: 0 };
      const ids = matched.rows.map((r) => r.job_id);
      const staging = await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND (job_id = ANY($3::text[]) OR split_part(job_id, ':page:', 1) = ANY($3::text[]))`,
        [home, input.orgId, ids]
      );
      const jobs = await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1 AND org_id = $2 AND job_id = ANY($3::text[])`,
        [home, input.orgId, ids]
      );
      return {
        jobsDeleted: jobs.rowCount ?? 0,
        stagingDeleted: staging.rowCount ?? 0,
      };
    })
  );
}

export function deletePostgresDocumentJobsAndStagingForNoteEffect(input: {
  readonly orgId: string;
  readonly notePath: string;
  readonly originalRelPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  { readonly jobsDeleted: number; readonly stagingDeleted: number },
  StateDatabaseError
> {
  return Effect.tryPromise({
    try: () => deletePostgresDocumentJobsAndStagingForNote(input),
    catch: (cause) =>
      cause instanceof StateDatabaseError ? cause : wrapDbError(cause, "doc-jobs-note-delete"),
  });
}

/**
 * CAS progress + lease update: strictly requires `status = 'reading' AND lease_owner = $leaseOwner`.
 * Returns `false` if another replica took over the lease or the job was cancelled.
 */
export async function updatePostgresDocumentJobProgressCas(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly leaseOwner: string;
  readonly leaseTtlMs: number;
  readonly pagesProcessed: number;
  readonly totalPages: number;
  readonly batchProgress: Record<string, unknown>;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresIso = new Date(nowMs + Math.max(1_000, input.leaseTtlMs)).toISOString();
  const patch = {
    pagesProcessed: input.pagesProcessed,
    totalPages: input.totalPages,
    batchProgress: input.batchProgress,
    leaseExpiresAt: leaseExpiresIso,
    updatedAt: nowIso,
  };
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query(
        `UPDATE ${CLAWQL_DOCUMENT_JOBS_TABLE}
         SET lease_expires_at = $5::timestamptz,
             updated_at = $6::timestamptz,
             payload = payload || $7::jsonb
         WHERE home = $1
           AND org_id = $2
           AND job_id = $3
           AND status = 'reading'
           AND lease_owner = $4`,
        [
          home,
          input.orgId,
          input.jobId,
          input.leaseOwner,
          leaseExpiresIso,
          nowIso,
          JSON.stringify(patch),
        ]
      );
      return (res.rowCount ?? 0) > 0;
    })
  );
}

/** Delete both the main staged file and all per-batch staged page pictures (`<jobId>:page:<N>`). */
export async function deletePostgresDocumentStagingForJob(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  await runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      await client.query(
        `DELETE FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND (job_id = $3 OR split_part(job_id, ':page:', 1) = $3)`,
        [home, input.orgId, input.jobId]
      );
    })
  );
}

/**
 * Return `true` when any active (`waiting` or `reading`) document conversion job in this org
 * references `sha256`. Used before deleting shared original files (`Documents/<sha256>.<ext>`)
 * or scan page pictures (`Documents/pages/<sha256>/`) so a server that lost a lease or failed
 * cleanup never removes files another active job still needs.
 */
export async function hasActivePostgresDocumentJobForHash(input: {
  readonly orgId: string;
  readonly sha256: string;
  readonly excludeJobId?: string;
  readonly excludeOnlyIfLeaseOwner?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const cleanSha = input.sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanSha)) return false;
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const excludeJobId = input.excludeJobId?.trim() || null;
  const excludeLeaseOwner = input.excludeOnlyIfLeaseOwner?.trim() || null;
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{ one: number }>(
        `SELECT 1 AS one
         FROM ${CLAWQL_DOCUMENT_JOBS_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND status IN ('waiting', 'reading')
           AND LOWER(COALESCE(payload->>'sha256', payload->>'contentSha256', '')) = $3
           AND NOT (
             $4::text IS NOT NULL
             AND job_id = $4
             AND (
               $5::text IS NULL
               OR (status = 'reading' AND lease_owner = $5)
             )
           )
         LIMIT 1`,
        [home, input.orgId, cleanSha, excludeJobId, excludeLeaseOwner]
      );
      return (res.rowCount ?? 0) > 0;
    })
  );
}

/** List 1-based page numbers of staged page pictures saved for `jobId`. */
export async function listPostgresDocumentStagingPageNumbers(input: {
  readonly orgId: string;
  readonly jobId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number[]> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const prefix = `${input.jobId}:page:`;
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{ job_id: string }>(
        `SELECT job_id
         FROM ${CLAWQL_DOCUMENT_STAGING_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND split_part(job_id, ':page:', 1) = $3
           AND job_id <> $3`,
        [home, input.orgId, input.jobId]
      );
      return res.rows
        .map((r) => Number.parseInt(r.job_id.slice(prefix.length), 10))
        .filter((n) => Number.isFinite(n) && n >= 1)
        .sort((a, b) => a - b);
    })
  );
}

export type PostgresPreviewFrameRow = {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly previewId: string;
  readonly frameSeq: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly encryptedPayload: string;
  readonly expiresAt: string;
  readonly updatedAt: string;
};

/**
 * Upsert the single encrypted live preview frame row for `(home, org_id, session_id)`
 * into the UNLOGGED `public.clawql_preview_frames` table (never `clawql_state`).
 */
export async function upsertPostgresPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly previewId: string;
  readonly frameSeq: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly encryptedPayload: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = Math.max(1_000, Math.min(60_000, Math.floor(input.ttlMs ?? 30_000)));
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + ttlMs).toISOString();
  await runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      await client.query(
        `INSERT INTO public.${CLAWQL_PREVIEW_FRAMES_TABLE}
          (home, org_id, session_id, runner_id, owner_user_id, preview_id, frame_seq, sha256, width, height, encrypted_payload, expires_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz)
         ON CONFLICT (home, org_id, session_id)
         DO UPDATE SET
           runner_id = EXCLUDED.runner_id,
           owner_user_id = EXCLUDED.owner_user_id,
           preview_id = EXCLUDED.preview_id,
           frame_seq = EXCLUDED.frame_seq,
           sha256 = EXCLUDED.sha256,
           width = EXCLUDED.width,
           height = EXCLUDED.height,
           encrypted_payload = EXCLUDED.encrypted_payload,
           expires_at = EXCLUDED.expires_at,
           updated_at = EXCLUDED.updated_at`,
        [
          home,
          input.orgId,
          input.sessionId,
          input.runnerId,
          input.ownerUserId,
          input.previewId,
          input.frameSeq,
          input.sha256,
          input.width,
          input.height,
          input.encryptedPayload,
          expiresIso,
          nowIso,
        ]
      );
    })
  );
}

/**
 * Read the single non-expired encrypted preview frame row for `(orgId, sessionId)`
 * under tenant RLS, verifying `owner_user_id` and `expires_at > now`.
 */
export async function readPostgresPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ownerUserId: string;
  readonly runnerId?: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PostgresPreviewFrameRow | null> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query<{
        org_id: string;
        session_id: string;
        runner_id: string;
        owner_user_id: string;
        preview_id: string;
        frame_seq: number;
        sha256: string;
        width: number;
        height: number;
        encrypted_payload: string;
        expires_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT org_id, session_id, runner_id, owner_user_id, preview_id, frame_seq, sha256, width, height, encrypted_payload, expires_at, updated_at
         FROM public.${CLAWQL_PREVIEW_FRAMES_TABLE}
         WHERE home = $1
           AND org_id = $2
           AND session_id = $3
           AND owner_user_id = $4
           AND ($5::text IS NULL OR runner_id = $5)
           AND expires_at > $6::timestamptz`,
        [home, input.orgId, input.sessionId, input.ownerUserId, input.runnerId ?? null, nowIso]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        orgId: row.org_id,
        sessionId: row.session_id,
        runnerId: row.runner_id,
        ownerUserId: row.owner_user_id,
        previewId: row.preview_id,
        frameSeq: Number(row.frame_seq),
        sha256: row.sha256,
        width: Number(row.width),
        height: Number(row.height),
        encryptedPayload: row.encrypted_payload,
        expiresAt:
          row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
        updatedAt:
          row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      };
    })
  );
}

/** Immediately delete a thread's live preview frame row (on close, disconnect, archive, or delete). */
export async function deletePostgresPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query(
        `DELETE FROM public.${CLAWQL_PREVIEW_FRAMES_TABLE}
         WHERE home = $1 AND org_id = $2 AND session_id = $3`,
        [home, input.orgId, input.sessionId]
      );
      return (res.rowCount ?? 0) > 0;
    })
  );
}

/** Purge expired preview frame rows for an org (`expires_at <= now`). */
export async function purgeExpiredPostgresPreviewFrames(input: {
  readonly orgId: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  const env = input.env ?? process.env;
  const home = resolveStateNamespace(env);
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  return runStatePromise(() =>
    withRoleTransaction(env, input.orgId, async (client) => {
      const res = await client.query(
        `DELETE FROM public.${CLAWQL_PREVIEW_FRAMES_TABLE}
         WHERE home = $1 AND org_id = $2 AND expires_at <= $3::timestamptz`,
        [home, input.orgId, nowIso]
      );
      return res.rowCount ?? 0;
    })
  );
}

/** Purge expired preview frame rows across ALL orgs for this home (periodic sweeper). */
export async function purgeAllExpiredPostgresPreviewFrames(input?: {
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  const env = input?.env ?? process.env;
  if (!stateDatabaseUrl(env) || !stateSystemDatabaseUrl(env)) return 0;
  const home = resolveStateNamespace(env);
  const nowIso = new Date(input?.nowMs ?? Date.now()).toISOString();
  return runStatePromise(() =>
    withRoleTransaction(env, null, async (client) => {
      const res = await client.query<{ deleted: number }>(
        `SELECT clawql_delete_expired_preview_frames($1, $2) AS deleted`,
        [home, nowIso]
      );
      return Number(res.rows[0]?.deleted ?? 0);
    })
  );
}
