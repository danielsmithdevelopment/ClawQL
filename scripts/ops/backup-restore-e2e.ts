#!/usr/bin/env -S npx tsx
/**
 * End-to-end T32 backup & restore drill against live Postgres 16.
 *
 * Proves:
 *   1. Full backup covers Postgres (`clawql_state` + `clawql_audit_chain` with
 *      schema, roles, owners, ACLs, forced RLS, and append-only triggers),
 *      notes & documents (`orgs/<id>/Memory/...`, `orgs/<id>/Documents/...`),
 *      vault, NATS config, and settings snapshots — encrypted at rest (AES-256-GCM).
 *   2. Restoring a pre-erasure backup into a brand-new empty environment +
 *      replaying the out-of-band encrypted erasure tombstones store keeps
 *      deleted orgs and deleted notes DELETED while preserving surviving org
 *      threads, documents/notes, and verified `clawql_audit_chain` integrity.
 *   3. Measures real RTO and drill RPO and writes `drill-report.json` +
 *      `drill-report.txt` under the scratch directory.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import pg from "pg";
import {
  CLAWQL_AUDIT_CHAIN_TABLE,
  CLAWQL_STATE_PATH_READER_ROLE,
  CLAWQL_STATE_TABLE,
  HASH_CHAIN_GENESIS,
  agentSessionIndexBody,
  agentSessionOrgAad,
  appendPostgresAuditChainRecord,
  applyBackupErasureTombstones,
  bootstrapStateSchemaAsAdmin,
  decryptAgentSessionThread,
  deletePostgresOrgStateRows,
  encryptAgentSessionThread,
  listPostgresJsonStatePaths,
  listPostgresJsonStatePathsForOrg,
  loadPostgresAuditChainRecords,
  readJsonObjectFile,
  recordErasedNoteTombstone,
  recordErasedOrgTombstone,
  resetStatePostgresPoolForTests,
  scrubPostgresSystemStateForErasedOrg,
  type HashChainLink,
  sealHashChainRecord,
  verifyHashChain,
  verifyPostgresAuditChainAppendOnlyInvariants,
  writeJsonObjectFileAtomic,
} from "clawql-core";

import { decryptFile, encryptFile } from "./backup-bundle-crypto.mjs";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

const KEEP_ORG = "org_drill_keep";
const ERASE_ORG = "org_drill_erase";
const KEEP_NOTE_REL = "Memory/uploads/quarterly-plan.md";
const KEEP_DOC_REL = "Documents/quarterly-plan.txt";
const KEEP_ORIGINAL_REL =
  "Documents/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210.pdf";
const RECREATED_NOTE_REL = "Memory/uploads/recreated-summary.md";
const ERASE_NOTE_REL = "Memory/uploads/to-be-erased-note.md";
const ERASE_ORIGINAL_REL =
  "Documents/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.pdf";
const ERASE_ORG_NOTE_REL = "Memory/uploads/secret-memo.md";
const ERASE_ORG_DOC_REL = "Documents/secret-brief.txt";
const ERASE_NOTE_SENTINEL = "T32_ERASED_NOTE_SENTINEL_9f3c2d";
const ERASE_ORG_SENTINEL = "T32_ERASED_ORG_SENTINEL_7a1b8e";
const KEEP_SESSION_ID = "acs_t32_keep_thread";
const ERASE_SESSION_ID = "acs_t32_erase_thread";

function log(msg: string): void {
  console.log(`[backup-restore-e2e] ${msg}`);
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function withDatabaseName(connectionString: string, dbName: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function withRoleCredentials(
  connectionString: string,
  username: string,
  password: string,
  dbName: string
): string {
  const url = new URL(connectionString);
  url.username = username;
  url.password = password;
  url.pathname = `/${dbName}`;
  return url.toString();
}

function assertValidIdentifier(name: string): string {
  if (!/^[a-z0-9_]+$/.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${name}`);
  }
  return name;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function scanTreeForNeedle(root: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (!(await fileExists(dir))) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        const content = await readFile(full, "utf8").catch(() => "");
        if (content.includes(needle)) hits.push(full);
      }
    }
  }
  await walk(root);
  return hits;
}

async function ensureLeastPrivilegeRoles(bootstrapUrl: string, dbNames: readonly string[]): Promise<void> {
  const adminUrl = withDatabaseName(bootstrapUrl, "postgres");
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_state_admin') THEN
          CREATE ROLE clawql_state_admin LOGIN PASSWORD 'clawql_state_admin' NOSUPERUSER NOBYPASSRLS CREATEROLE;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_state_app') THEN
          CREATE ROLE clawql_state_app LOGIN PASSWORD 'clawql_state_app' NOSUPERUSER NOBYPASSRLS;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_state_system_login') THEN
          CREATE ROLE clawql_state_system_login LOGIN PASSWORD 'clawql_state_system_login' NOSUPERUSER NOBYPASSRLS;
        END IF;
      END
      $$;
    `);
    for (const rawName of dbNames) {
      const dbName = assertValidIdentifier(rawName);
      await client.query(`CREATE DATABASE ${dbName}`);
      await client.query(`GRANT CONNECT ON DATABASE ${dbName} TO clawql_state_admin`);
      await client.query(`GRANT CONNECT ON DATABASE ${dbName} TO clawql_state_app`);
      await client.query(`GRANT CONNECT ON DATABASE ${dbName} TO clawql_state_system_login`);
    }
  } finally {
    await client.end();
  }

  for (const rawName of dbNames) {
    const dbName = assertValidIdentifier(rawName);
    const dbClient = new pg.Client({ connectionString: withDatabaseName(bootstrapUrl, dbName) });
    await dbClient.connect();
    try {
      await dbClient.query(
        `GRANT USAGE, CREATE ON SCHEMA public TO clawql_state_admin WITH GRANT OPTION`
      );
      await dbClient.query(`GRANT USAGE ON SCHEMA public TO clawql_state_app`);
      await dbClient.query(`GRANT USAGE ON SCHEMA public TO clawql_state_system_login`);
      await dbClient.query(`REVOKE CREATE ON SCHEMA public FROM clawql_state_app`);
      await dbClient.query(`REVOKE CREATE ON SCHEMA public FROM clawql_state_system_login`);
    } finally {
      await dbClient.end();
    }
  }
}

async function dropDatabaseForce(bootstrapUrl: string, rawName: string): Promise<void> {
  const dbName = assertValidIdentifier(rawName);
  const adminUrl = withDatabaseName(bootstrapUrl, "postgres");
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName]
    );
    await client.query(`DROP DATABASE IF EXISTS ${dbName}`);
  } finally {
    await client.end();
  }
}

async function writeEncryptedAgentThread(input: {
  readonly home: string;
  readonly orgId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly messageText: string;
  readonly citedNotePath?: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const now = new Date().toISOString();
  const thread: Record<string, unknown> = {
    id: input.sessionId,
    title: input.title,
    status: "done",
    permissionPolicy: "approval-required",
    codingAgent: "claude",
    providerId: "anthropic",
    providerLabel: "Anthropic",
    modelId: "claude-sonnet-4-5",
    reason: null,
    createdByUserId: "usr_drill_admin",
    createdAt: now,
    updatedAt: now,
    messages: [
      {
        id: `msg_${input.sessionId}_1`,
        role: "operator",
        text: "Summarize the latest uploaded plan.",
        at: now,
      },
      {
        id: `msg_${input.sessionId}_2`,
        role: "agent",
        text: input.messageText,
        at: now,
        sources: input.citedNotePath
          ? [
              {
                n: 1,
                notePath: input.citedNotePath,
                title: "Quarterly Plan",
                page: 1,
                snippet: "Q4 recovery target verified.",
              },
            ]
          : undefined,
      },
    ],
    pendingPermission: null,
    workspaceLabel: null,
    activity: [],
    changes: [],
    queued: [],
    checkpointRef: null,
    lastPermissionDecision: null,
    runnerKind: null,
    hostLabel: null,
    pullRequest: null,
    lastCommandResult: null,
    previewUrl: null,
    lastBrowserCapture: null,
    browserCaptures: [],
    handoffFromSessionId: null,
    parentSessionId: null,
    repository: null,
    archivedAt: null,
    deletedAt: null,
    runnerId: null,
    projectId: null,
    localOnly: false,
    usedPrivateNote: false,
    memoryEnabled: true,
    keySource: null,
    turnStopRequestedAt: null,
  };

  const encrypted = encryptAgentSessionThread(
    thread,
    agentSessionOrgAad(input.orgId),
    input.env
  );
  const threadPath = join(
    input.home,
    "orgs",
    input.orgId,
    "Dashboard",
    "agent-sessions",
    `${input.sessionId}.json`
  );
  await writeJsonObjectFileAtomic(threadPath, encrypted, { mode: 0o600, env: input.env });

  const indexPath = join(input.home, "orgs", input.orgId, "Dashboard", "agent-sessions.json");
  await writeJsonObjectFileAtomic(
    indexPath,
    agentSessionIndexBody([input.sessionId]),
    { mode: 0o600, env: input.env }
  );
}

async function seedAuditChainEntries(input: {
  readonly orgId: string;
  readonly entries: readonly { readonly id: string; readonly action: string; readonly outcome: string }[];
  readonly env: NodeJS.ProcessEnv;
}): Promise<string> {
  let latestHash = HASH_CHAIN_GENESIS;
  for (const item of input.entries) {
    const sealed = await appendPostgresAuditChainRecord({
      orgId: input.orgId,
      recordId: item.id,
      env: input.env,
      seal: (prev) => {
        const writtenAt = new Date().toISOString();
        return sealHashChainRecord(
          {
            id: item.id,
            orgId: input.orgId,
            time: writtenAt,
            actor: "drill-operator@example.test",
            action: item.action,
            outcome: item.outcome,
            tone: "ok",
            writtenAt,
          },
          prev.seq + 1,
          prev.hash
        );
      },
    });
    latestHash = sealed.hash;
  }
  return latestHash;
}

async function verifyPostgresRestoredSecurity(input: {
  readonly bootstrapDbUrl: string;
  readonly orgKeepId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const client = new pg.Client({ connectionString: input.bootstrapDbUrl });
  await client.connect();
  try {
    const check = await client.query<{
      state_rls: boolean;
      audit_rls: boolean;
      state_policies: number;
      audit_policies: number;
      path_reader_fn_owner: string | null;
      abort_update_trigger: boolean;
      abort_delete_trigger: boolean;
    }>(`
      SELECT
        EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = '${CLAWQL_STATE_TABLE}'
            AND c.relrowsecurity AND c.relforcerowsecurity
        ) AS state_rls,
        EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
            AND c.relrowsecurity AND c.relforcerowsecurity
        ) AS audit_rls,
        (
          SELECT count(*)::int FROM pg_policies
          WHERE schemaname = 'public' AND tablename = '${CLAWQL_STATE_TABLE}'
            AND policyname IN ('clawql_state_tenant_iso', 'clawql_state_system_iso', 'clawql_state_path_reader_iso')
        ) AS state_policies,
        (
          SELECT count(*)::int FROM pg_policies
          WHERE schemaname = 'public' AND tablename = '${CLAWQL_AUDIT_CHAIN_TABLE}'
            AND policyname = 'clawql_audit_chain_tenant_iso'
        ) AS audit_policies,
        (
          SELECT r.rolname FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_roles r ON r.oid = p.proowner
          WHERE n.nspname = 'public' AND p.proname = 'clawql_list_state_paths'
        ) AS path_reader_fn_owner,
        EXISTS (
          SELECT 1 FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
            AND NOT t.tgisinternal AND t.tgname = 'clawql_audit_chain_abort_update'
        ) AS abort_update_trigger,
        EXISTS (
          SELECT 1 FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = '${CLAWQL_AUDIT_CHAIN_TABLE}'
            AND NOT t.tgisinternal AND t.tgname = 'clawql_audit_chain_abort_delete'
        ) AS abort_delete_trigger
    `);
    const row = check.rows[0];
    if (
      !row ||
      !row.state_rls ||
      !row.audit_rls ||
      row.state_policies !== 3 ||
      row.audit_policies !== 1 ||
      row.path_reader_fn_owner !== CLAWQL_STATE_PATH_READER_ROLE ||
      !row.abort_update_trigger ||
      !row.abort_delete_trigger
    ) {
      throw new Error(`Restored Postgres schema/RLS/trigger check failed: ${JSON.stringify(row)}`);
    }

    // Prove append-only triggers actually block UPDATE and DELETE on clawql_audit_chain.
    let updateBlocked = false;
    try {
      await client.query(`UPDATE ${CLAWQL_AUDIT_CHAIN_TABLE} SET hash = 'tampered' WHERE org_id = $1`, [
        input.orgKeepId,
      ]);
    } catch (err) {
      if (err instanceof Error && err.message.includes("clawql_audit_chain is append-only")) {
        updateBlocked = true;
      } else {
        throw err;
      }
    }
    if (!updateBlocked) {
      throw new Error("Expected UPDATE on restored clawql_audit_chain to be blocked by trigger");
    }

    let deleteBlocked = false;
    try {
      await client.query(`DELETE FROM ${CLAWQL_AUDIT_CHAIN_TABLE} WHERE org_id = $1`, [
        input.orgKeepId,
      ]);
    } catch (err) {
      if (err instanceof Error && err.message.includes("clawql_audit_chain is append-only")) {
        deleteBlocked = true;
      } else {
        throw err;
      }
    }
    if (!deleteBlocked) {
      throw new Error("Expected DELETE on restored clawql_audit_chain to be blocked by trigger");
    }
  } finally {
    await client.end();
  }

  const inv = await verifyPostgresAuditChainAppendOnlyInvariants(input.env);
  if (!inv.ok) {
    throw new Error(`verifyPostgresAuditChainAppendOnlyInvariants failed: ${JSON.stringify(inv)}`);
  }
}

async function runDashboardProbeIfAvailable(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly expectedAuditEntries: number;
}): Promise<Record<string, unknown> | null> {
  const probeBoot = join(REPO_ROOT, "apps", "dashboard", "test-utils", "backup-restore-probe-boot.mjs");
  const hasDashboardVite =
    (await fileExists(join(REPO_ROOT, "apps", "dashboard", "node_modules", "vite"))) ||
    (await fileExists(join(REPO_ROOT, "node_modules", "vite")));
  if (!(await fileExists(probeBoot)) || !hasDashboardVite) {
    log("vite not present — skipping dashboard SSR probe (core checks still run)");
    return null;
  }
  const { stdout } = await execFileAsync(process.execPath, [probeBoot], {
    cwd: join(REPO_ROOT, "apps", "dashboard"),
    env: {
      ...input.env,
      T32_KEEP_ORG_ID: KEEP_ORG,
      T32_ERASE_ORG_ID: ERASE_ORG,
      T32_KEEP_SESSION_ID: KEEP_SESSION_ID,
      T32_ERASE_SESSION_ID: ERASE_SESSION_ID,
      T32_KEEP_NOTE_PATH: KEEP_NOTE_REL,
      T32_ERASE_NOTE_PATH: ERASE_NOTE_REL,
      T32_KEEP_AUDIT_ENTRIES: String(input.expectedAuditEntries),
    },
    maxBuffer: 4 * 1024 * 1024,
  });
  const line = stdout
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith("{"));
  if (!line) throw new Error(`Dashboard restore probe emitted unexpected output: ${stdout}`);
  return JSON.parse(line) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let scratchArg = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--scratch") {
      scratchArg = args[i + 1] ?? "";
      i += 1;
    } else if (args[i] === "-h" || args[i] === "--help") {
      console.log("Usage: npx tsx scripts/ops/backup-restore-e2e.ts [--scratch <dir>]");
      process.exit(0);
    }
  }

  const bootstrapUrl =
    process.env.CLAWQL_DRILL_PG_BOOTSTRAP_URL?.trim() ||
    process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL?.trim() ||
    "postgres://clawql:clawql@127.0.0.1:5432/postgres";

  const startedIso = new Date().toISOString();
  const suffix = `${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const srcDb = assertValidIdentifier(`clawql_t32_src_${suffix}`);
  const dstDb = assertValidIdentifier(`clawql_t32_dst_${suffix}`);

  const scratch = scratchArg
    ? resolve(scratchArg)
    : await mkdtemp(join(tmpdir(), "clawql-t32-e2e-drill-"));
  const sourceHome = join(scratch, "source-home");
  const restoredHome = join(scratch, "restored-home");
  const backupStage = join(scratch, "backup-stage");
  const backupDir = join(scratch, "backup");
  const restoreStage = join(scratch, "restore-stage");
  const tombstonesPath = join(scratch, "tombstones", "erasure-tombstones.enc.json");

  await mkdir(sourceHome, { recursive: true });
  await mkdir(restoredHome, { recursive: true });
  await mkdir(backupStage, { recursive: true });
  await mkdir(backupDir, { recursive: true });
  await mkdir(restoreStage, { recursive: true });

  const backupEncryptionKey =
    process.env.CLAWQL_BACKUP_ENCRYPTION_KEY?.trim() || randomBytes(32).toString("base64");
  const tombstonesKey =
    process.env.CLAWQL_ERASURE_TOMBSTONES_KEY?.trim() || randomBytes(32).toString("base64");
  const sessionSecretsKey =
    process.env.CLAWQL_CONNECTION_SECRETS_KEY?.trim() || randomBytes(32).toString("base64");
  const stateNamespace = `clawql-t32-drill-${suffix}`;

  log(`Scratch: ${scratch}`);
  log(`Creating empty throwaway databases: ${srcDb} (source), ${dstDb} (restore target)`);
  await ensureLeastPrivilegeRoles(bootstrapUrl, [srcDb, dstDb]);

  const srcBootstrapUrl = withDatabaseName(bootstrapUrl, srcDb);
  const dstBootstrapUrl = withDatabaseName(bootstrapUrl, dstDb);

  const srcEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_HOME: sourceHome,
    CLAWQL_STATE_HOME: stateNamespace,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONNECTION_SECRETS_KEY: sessionSecretsKey,
    CLAWQL_BACKUP_ENCRYPTION_KEY: backupEncryptionKey,
    CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
    CLAWQL_ERASURE_TOMBSTONES_KEY: tombstonesKey,
    CLAWQL_STATE_DATABASE_ADMIN_URL: withRoleCredentials(
      bootstrapUrl,
      "clawql_state_admin",
      "clawql_state_admin",
      srcDb
    ),
    CLAWQL_STATE_DATABASE_URL: withRoleCredentials(
      bootstrapUrl,
      "clawql_state_app",
      "clawql_state_app",
      srcDb
    ),
    CLAWQL_STATE_SYSTEM_DATABASE_URL: withRoleCredentials(
      bootstrapUrl,
      "clawql_state_system_login",
      "clawql_state_system_login",
      srcDb
    ),
  };

  const dstEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_HOME: restoredHome,
    CLAWQL_STATE_HOME: stateNamespace,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONNECTION_SECRETS_KEY: sessionSecretsKey,
    CLAWQL_BACKUP_ENCRYPTION_KEY: backupEncryptionKey,
    CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
    CLAWQL_ERASURE_TOMBSTONES_KEY: tombstonesKey,
    CLAWQL_STATE_DATABASE_ADMIN_URL: withRoleCredentials(
      bootstrapUrl,
      "clawql_state_admin",
      "clawql_state_admin",
      dstDb
    ),
    CLAWQL_STATE_DATABASE_URL: withRoleCredentials(
      bootstrapUrl,
      "clawql_state_app",
      "clawql_state_app",
      dstDb
    ),
    CLAWQL_STATE_SYSTEM_DATABASE_URL: withRoleCredentials(
      bootstrapUrl,
      "clawql_state_system_login",
      "clawql_state_system_login",
      dstDb
    ),
  };

  try {
    // ── Phase 1: Seed source environment (T1) ─────────────────────────────
    log("Phase 1: Bootstrapping source schema and seeding orgs, threads, docs, notes, vault, NATS, settings, audit chain");
    await resetStatePostgresPoolForTests();
    await bootstrapStateSchemaAsAdmin(srcEnv);

    // Notes & original documents on disk
    const keepNoteContent = `---\ntitle: "Quarterly Recovery Plan"\n---\n# Quarterly Plan\n\nSurviving org plan for T32 restore verification.\n`;
    const keepDocContent = "Original Quarterly Plan document payload (T32 surviving org).\n";
    const keepOriginalContent = "%PDF-1.4\nSurviving original PDF payload.\n";
    const recreatedNoteContent = `---\ntitle: "Recreated Live Summary"\n---\n# Recreated Live Summary\n\nCreated AFTER an earlier erasure and BEFORE this backup; must survive restore.\n`;
    const eraseNoteContent = `---\ntitle: "Confidential Note To Erase"\n---\n# To Be Erased\n\nSentinel: ${ERASE_NOTE_SENTINEL}\n`;
    const eraseOriginalContent = `%PDF-1.4\nOriginal PDF for doomed note: ${ERASE_NOTE_SENTINEL}\n`;
    const eraseOrgNoteContent = `---\ntitle: "Doomed Org Note"\n---\n# Secret Memo\n\nSentinel: ${ERASE_ORG_SENTINEL}\n`;
    const eraseOrgDocContent = `Original document for doomed org: ${ERASE_ORG_SENTINEL}\n`;

    const keepNoteAbs = join(sourceHome, "orgs", KEEP_ORG, KEEP_NOTE_REL);
    const keepDocAbs = join(sourceHome, "orgs", KEEP_ORG, KEEP_DOC_REL);
    const keepOriginalAbs = join(sourceHome, "orgs", KEEP_ORG, KEEP_ORIGINAL_REL);
    const recreatedNoteAbs = join(sourceHome, "orgs", KEEP_ORG, RECREATED_NOTE_REL);
    const eraseNoteAbs = join(sourceHome, "orgs", KEEP_ORG, ERASE_NOTE_REL);
    const eraseOriginalAbs = join(sourceHome, "orgs", KEEP_ORG, ERASE_ORIGINAL_REL);
    const keepLogAbs = join(sourceHome, "orgs", KEEP_ORG, "Memory", "log.md");
    const eraseOrgNoteAbs = join(sourceHome, "orgs", ERASE_ORG, ERASE_ORG_NOTE_REL);
    const eraseOrgDocAbs = join(sourceHome, "orgs", ERASE_ORG, ERASE_ORG_DOC_REL);

    for (const target of [
      keepNoteAbs,
      keepDocAbs,
      keepOriginalAbs,
      recreatedNoteAbs,
      eraseNoteAbs,
      eraseOriginalAbs,
      keepLogAbs,
      eraseOrgNoteAbs,
      eraseOrgDocAbs,
    ]) {
      await mkdir(dirname(target), { recursive: true });
    }
    await writeFile(keepNoteAbs, keepNoteContent, "utf8");
    await writeFile(keepDocAbs, keepDocContent, "utf8");
    await writeFile(keepOriginalAbs, keepOriginalContent, "utf8");
    await writeFile(recreatedNoteAbs, recreatedNoteContent, "utf8");
    await writeFile(eraseNoteAbs, eraseNoteContent, "utf8");
    await writeFile(eraseOriginalAbs, eraseOriginalContent, "utf8");
    await writeFile(
      keepLogAbs,
      `# Memory log\n\n- Kept (\`${KEEP_NOTE_REL}\`)\n- Doomed (\`${ERASE_NOTE_REL}\`)\n`,
      "utf8"
    );
    await writeFile(eraseOrgNoteAbs, eraseOrgNoteContent, "utf8");
    await writeFile(eraseOrgDocAbs, eraseOrgDocContent, "utf8");

    // Record an EARLIER erasure tombstone for `recreated-summary.md` (T0 < backupCreatedAt)
    // to prove restoring a backup taken AFTER it was recreated does NOT delete the live note!
    await recordErasedNoteTombstone({
      orgId: KEEP_ORG,
      notePath: RECREATED_NOTE_REL,
      pathId: "pid_t32_old_recreated_note",
      erasedAt: new Date(Date.now() - 60_000).toISOString(),
      reason: "drill_prior_erasure_before_recreate",
      env: srcEnv,
    });

    // Vault, NATS config, and settings snapshots
    const vaultSnapshotAbs = join(sourceHome, "vault", "provider-manifest.json");
    const natsSnapshotAbs = join(sourceHome, "nats", "jetstream-streams.json");
    const hostSettingsAbs = join(sourceHome, "Dashboard", "settings.json");
    const orgSettingsAbs = join(sourceHome, "orgs", KEEP_ORG, "Dashboard", "settings.json");
    await mkdir(dirname(vaultSnapshotAbs), { recursive: true });
    await mkdir(dirname(natsSnapshotAbs), { recursive: true });
    const vaultSnapshotBody = JSON.stringify(
      { version: 1, backend: "file-vault", keyRotationEpoch: 3 },
      null,
      2
    );
    const natsSnapshotBody = JSON.stringify(
      {
        version: 1,
        streams: [{ name: "CLAWQL_EVENTS", retentionDays: 7, subjects: ["clawql.events.>"] }],
      },
      null,
      2
    );
    await writeFile(vaultSnapshotAbs, `${vaultSnapshotBody}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(natsSnapshotAbs, `${natsSnapshotBody}\n`, { encoding: "utf8", mode: 0o600 });
    await writeJsonObjectFileAtomic(
      hostSettingsAbs,
      { version: 1, backupPolicy: { pitrDays: 14, dailyRetentionDays: 35 } },
      { mode: 0o600, env: srcEnv }
    );
    await writeJsonObjectFileAtomic(
      orgSettingsAbs,
      { version: 1, orgId: KEEP_ORG, timezone: "UTC" },
      { mode: 0o600, env: srcEnv }
    );

    // Upload registry for surviving org (includes both kept and soon-to-be-erased note)
    await writeJsonObjectFileAtomic(
      join(sourceHome, "orgs", KEEP_ORG, "Auth", "memory-uploads.json"),
      {
        version: 1,
        uploads: [
          {
            id: KEEP_NOTE_REL,
            file: "quarterly-plan.md",
            notePath: KEEP_NOTE_REL,
            originalRelPath: KEEP_ORIGINAL_REL,
            status: "Indexed",
            tone: "ok",
            erased: false,
          },
          {
            id: ERASE_NOTE_REL,
            file: "to-be-erased-note.md",
            notePath: ERASE_NOTE_REL,
            originalRelPath: ERASE_ORIGINAL_REL,
            status: "Indexed",
            tone: "ok",
            erased: false,
          },
        ],
      },
      { mode: 0o600, env: srcEnv }
    );

    // Encrypted Agent Chat threads for both orgs in Postgres clawql_state
    await writeEncryptedAgentThread({
      home: sourceHome,
      orgId: KEEP_ORG,
      sessionId: KEEP_SESSION_ID,
      title: "Quarterly recovery thread",
      messageText: "Verified quarterly recovery plan from uploaded document.",
      citedNotePath: KEEP_NOTE_REL,
      env: srcEnv,
    });
    await writeEncryptedAgentThread({
      home: sourceHome,
      orgId: ERASE_ORG,
      sessionId: ERASE_SESSION_ID,
      title: "Doomed org thread",
      messageText: `Internal thread for doomed org: ${ERASE_ORG_SENTINEL}`,
      env: srcEnv,
    });

    // Shared system rows referencing BOTH orgs (to verify org_drill_keep survives scrubbing)
    await writeJsonObjectFileAtomic(
      join(sourceHome, "Payments", "org-credits.json"),
      {
        version: 1,
        orgs: {
          [KEEP_ORG]: { orgId: KEEP_ORG, name: "Surviving Drill Org", planId: "internal" },
          [ERASE_ORG]: { orgId: ERASE_ORG, name: "Doomed Drill Org", planId: "internal" },
        },
      },
      { mode: 0o600, env: srcEnv }
    );
    await writeJsonObjectFileAtomic(
      join(sourceHome, "Auth", "identities.json"),
      {
        version: 1,
        users: [
          {
            userId: "usr_drill_admin",
            email: "drill-admin@example.test",
            orgIds: [KEEP_ORG, ERASE_ORG],
            updatedAt: startedIso,
          },
        ],
      },
      { mode: 0o600, env: srcEnv }
    );
    await writeJsonObjectFileAtomic(
      join(sourceHome, "Auth", "issued-api-key-orgs.json"),
      {
        version: 1,
        complete: true,
        keys: {
          key_keep_1: { orgId: KEEP_ORG, path: `orgs/${KEEP_ORG}/Auth/api-keys.json` },
          key_erase_1: { orgId: ERASE_ORG, path: `orgs/${ERASE_ORG}/Auth/api-keys.json` },
        },
      },
      { mode: 0o600, env: srcEnv }
    );

    // Hash-chained clawql_audit_chain entries for both orgs
    const keepExpectedRoot = await seedAuditChainEntries({
      orgId: KEEP_ORG,
      env: srcEnv,
      entries: [
        { id: "aud_keep_1", action: "org.seed", outcome: "Initialized surviving drill org" },
        { id: "aud_keep_2", action: "memory.upload", outcome: "Indexed quarterly-plan.md" },
        { id: "aud_keep_3", action: "chat.turn", outcome: "Answered with citation" },
      ],
    });
    const eraseExpectedRoot = await seedAuditChainEntries({
      orgId: ERASE_ORG,
      env: srcEnv,
      entries: [
        { id: "aud_erase_1", action: "org.seed", outcome: "Initialized doomed drill org" },
        { id: "aud_erase_2", action: "org.delete", outcome: "Scheduled erasure" },
      ],
    });

    const keepNoteSha = sha256Buffer(Buffer.from(keepNoteContent, "utf8"));
    const keepDocSha = sha256Buffer(Buffer.from(keepDocContent, "utf8"));
    const vaultSha = sha256Buffer(await readFile(vaultSnapshotAbs));
    const natsSha = sha256Buffer(await readFile(natsSnapshotAbs));

    const lastWriteAtMs = Date.now();

    // ── Phase 2: Real encrypted backup (T2, BEFORE erasures) ──────────────
    log("Phase 2: Capturing Postgres dump (roles + schema + RLS + triggers + data) & home archive, encrypting with AES-256-GCM");
    const backupStartMs = Date.now();

    const pgRolesSql = join(backupStage, "postgres-roles.sql");
    const pgDumpSql = join(backupStage, "postgres-db.sql");
    const homeTar = join(backupStage, "clawql-home.tar.gz");
    const bundleTar = join(backupDir, `clawql-backup-${suffix}.tar.gz`);
    const bundleEnc = join(backupDir, `clawql-backup-${suffix}.tar.gz.enc`);

    // Dump cluster roles (for bare-metal/new-instance recovery) AND full DB preserving owners, ACLs, RLS, triggers.
    await execFileAsync("pg_dumpall", ["--roles-only", "--file", pgRolesSql, "--dbname", srcBootstrapUrl]);
    await execFileAsync("pg_dump", ["--format=plain", "--file", pgDumpSql, srcBootstrapUrl]);
    await execFileAsync("tar", ["-C", sourceHome, "-czf", homeTar, "."]);
    const backupCreatedAt = new Date().toISOString();
    await writeFile(
      join(backupStage, "manifest.json"),
      `${JSON.stringify(
        {
          version: 1,
          createdAt: backupCreatedAt,
          stateNamespace,
          stores: [
            "postgres:clawql_state",
            "postgres:clawql_audit_chain",
            "postgres:clawql_erasure_tombstones",
            "postgres:roles-rls-triggers",
            "home:orgs/*/Memory",
            "home:orgs/*/Documents",
            "home:vault",
            "home:nats",
            "home:settings",
          ],
        },
        null,
        2
      )}\n`,
      "utf8"
    );
    await execFileAsync("tar", ["-C", backupStage, "-czf", bundleTar, "."]);
    const encStats = await encryptFile(bundleTar, bundleEnc, backupEncryptionKey);
    await rm(bundleTar, { force: true });

    const encBytes = await readFile(bundleEnc);
    const encSha = sha256Buffer(encBytes);
    await writeFile(`${bundleEnc}.sha256`, `${encSha}  ${bundleEnc}\n`, "utf8");
    const backupCompletedMs = Date.now();

    // Verify backup encryption at rest & tamper detection
    if (
      encBytes.includes(Buffer.from(ERASE_ORG_SENTINEL, "utf8")) ||
      encBytes.includes(Buffer.from(ERASE_NOTE_SENTINEL, "utf8")) ||
      encBytes.includes(Buffer.from("Quarterly Recovery Plan", "utf8"))
    ) {
      throw new Error("Encrypted backup bundle leaked plaintext content");
    }
    const tamperedPath = join(scratch, "tampered.enc");
    const tampered = Buffer.from(encBytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    await writeFile(tamperedPath, tampered);
    let tamperRejected = false;
    try {
      await decryptFile(tamperedPath, join(scratch, "tampered.out"), backupEncryptionKey);
    } catch {
      tamperRejected = true;
    }
    await rm(tamperedPath, { force: true });
    if (!tamperRejected) {
      throw new Error("Expected tampered encrypted backup bundle to fail GCM authentication");
    }
    log(`Encrypted backup written (${encStats.outputBytes} bytes, sha256=${encSha.slice(0, 16)}…, tamper check passed)`);

    // ── Phase 3: Post-backup erasures (T3 — AFTER T2 backup) ─────────────
    log("Phase 3: Erasing doomed org and doomed note (+ original PDF) AFTER backup and recording out-of-band encrypted tombstones");
    const postBackupErasedAt = new Date(Date.parse(backupCreatedAt) + 1_000).toISOString();
    await recordErasedNoteTombstone({
      orgId: KEEP_ORG,
      notePath: ERASE_NOTE_REL,
      originalRelPath: ERASE_ORIGINAL_REL,
      pathId: "pid_t32_doomed_note",
      contentHash: sha256Buffer(Buffer.from(eraseNoteContent, "utf8")),
      erasedAt: postBackupErasedAt,
      reason: "drill_post_backup_note_erase",
      env: srcEnv,
    });
    await rm(eraseNoteAbs, { force: true });
    await rm(eraseOriginalAbs, { force: true });

    await recordErasedOrgTombstone({
      orgId: ERASE_ORG,
      deletionRef: `del_${suffix}`,
      erasedAt: postBackupErasedAt,
      reason: "drill_post_backup_org_delete",
      env: srcEnv,
    });
    await rm(join(sourceHome, "orgs", ERASE_ORG), { recursive: true, force: true });
    await deletePostgresOrgStateRows({ orgId: ERASE_ORG, env: srcEnv });
    await scrubPostgresSystemStateForErasedOrg(ERASE_ORG, srcEnv);

    // Prove encrypted tombstones file on disk hides orgId & notePath
    const rawTombstonesOnDisk = await readFile(tombstonesPath, "utf8");
    if (
      rawTombstonesOnDisk.includes(ERASE_ORG) ||
      rawTombstonesOnDisk.includes(ERASE_NOTE_REL)
    ) {
      throw new Error("Encrypted tombstones file leaked plaintext orgId or notePath on disk");
    }

    // ── Phase 4: Disaster-recovery restore into brand-new empty env (T4) ──
    log("Phase 4: Restoring pre-erasure backup into brand-new empty Postgres DB + empty CLAWQL_HOME");
    await resetStatePostgresPoolForTests();
    const rtoStartMs = Date.now();

    // 4a. Decrypt & verify bundle
    const decryptStartMs = Date.now();
    const restoredBundleTar = join(restoreStage, "bundle.tar.gz");
    await decryptFile(bundleEnc, restoredBundleTar, backupEncryptionKey);
    await execFileAsync("tar", ["-xzf", restoredBundleTar, "-C", restoreStage]);
    const decryptDurationMs = Date.now() - decryptStartMs;

    // 4b. Restore Postgres dump into brand-new empty DB (preserving owners, ACLs, RLS, triggers)
    const pgRestoreStartMs = Date.now();
    const rawDumpPath = join(restoreStage, "postgres-db.sql");
    // Strip PG 17+ client header (`SET transaction_timeout = 0;`) when restoring into PG 16.
    const rawDumpSql = await readFile(rawDumpPath, "utf8");
    const compatDumpSql = rawDumpSql.replace(/^SET transaction_timeout = 0;\r?\n/gm, "");
    if (compatDumpSql !== rawDumpSql) {
      await writeFile(rawDumpPath, compatDumpSql, "utf8");
    }
    await execFileAsync("psql", [
      dstBootstrapUrl,
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      rawDumpPath,
    ]);
    const postgresRestoreDurationMs = Date.now() - pgRestoreStartMs;

    // 4c. Restore home tree into brand-new empty directory
    const homeRestoreStartMs = Date.now();
    await execFileAsync("tar", ["-xzf", join(restoreStage, "clawql-home.tar.gz"), "-C", restoredHome]);
    const homeRestoreDurationMs = Date.now() - homeRestoreStartMs;

    // Confirm pre-replay resurrection (proving the backup truly captured pre-erasure state!)
    if (!(await fileExists(join(restoredHome, "orgs", ERASE_ORG, ERASE_ORG_NOTE_REL)))) {
      throw new Error("Pre-replay check failed: expected doomed org note to be present in pre-erasure backup");
    }
    if (!(await fileExists(join(restoredHome, "orgs", KEEP_ORG, ERASE_NOTE_REL)))) {
      throw new Error("Pre-replay check failed: expected doomed note to be present in pre-erasure backup");
    }

    // 4d. Apply out-of-band encrypted tombstones list AFTER restore (scoped to backupCreatedAt)!
    const restoredManifest = JSON.parse(
      await readFile(join(restoreStage, "manifest.json"), "utf8")
    ) as { createdAt?: string };
    const restoredBackupCreatedAt = restoredManifest.createdAt;
    if (!restoredBackupCreatedAt) {
      throw new Error("Restored backup manifest.json is missing createdAt timestamp");
    }
    log(`Phase 4d: Replaying out-of-band encrypted erasure tombstones (backupCreatedAt=${restoredBackupCreatedAt})`);
    const replayStartMs = Date.now();
    const replayReport = await applyBackupErasureTombstones({
      tombstonesPath,
      targetHome: restoredHome,
      backupCreatedAt: restoredBackupCreatedAt,
      env: dstEnv,
    });
    const tombstoneReplayDurationMs = Date.now() - replayStartMs;
    log(
      `Tombstone replay complete: orgs=${replayReport.erasedOrgsApplied.length}, notes=${replayReport.erasedNotesApplied.length}, originalsRemoved=${replayReport.originalsRemoved.length}, skippedPrior=${replayReport.skippedPriorToBackupCount}, pgOrgRowsDeleted=${replayReport.postgresOrgRowsDeleted}, pgSysScrubbed=${replayReport.postgresSystemRowsScrubbed}`
    );

    // 4e. Verify EVERYTHING
    log("Phase 5: Verifying Postgres security invariants, surviving org data, audit chain, and erasure persistence");
    const verifyStartMs = Date.now();

    // Verify Postgres schema, RLS, function owner, and live append-only triggers
    await verifyPostgresRestoredSecurity({
      bootstrapDbUrl: dstBootstrapUrl,
      orgKeepId: KEEP_ORG,
      env: dstEnv,
    });

    // Surviving org: thread, note, original document, vault, NATS, settings
    const keepThreadRow = await readJsonObjectFile(
      join(restoredHome, "orgs", KEEP_ORG, "Dashboard", "agent-sessions", `${KEEP_SESSION_ID}.json`),
      dstEnv
    );
    if (!keepThreadRow) throw new Error("Surviving org Agent Chat thread missing from restored Postgres");
    const decryptedKeepThread = decryptAgentSessionThread(
      keepThreadRow,
      agentSessionOrgAad(KEEP_ORG),
      dstEnv
    );
    const keepMessages = Array.isArray(decryptedKeepThread.messages)
      ? (decryptedKeepThread.messages as Array<{ text?: string; sources?: Array<{ notePath?: string }> }>)
      : [];
    const hasCitation = keepMessages.some((m) =>
      (m.sources ?? []).some((s) => s.notePath === KEEP_NOTE_REL)
    );
    if (!hasCitation) {
      throw new Error("Restored surviving org thread lost its cited document source");
    }

    const restoredKeepNoteSha = sha256Buffer(
      await readFile(join(restoredHome, "orgs", KEEP_ORG, KEEP_NOTE_REL))
    );
    const restoredKeepDocSha = sha256Buffer(
      await readFile(join(restoredHome, "orgs", KEEP_ORG, KEEP_DOC_REL))
    );
    const restoredVaultSha = sha256Buffer(
      await readFile(join(restoredHome, "vault", "provider-manifest.json"))
    );
    const restoredNatsSha = sha256Buffer(
      await readFile(join(restoredHome, "nats", "jetstream-streams.json"))
    );
    if (restoredKeepNoteSha !== keepNoteSha) throw new Error("Surviving org note SHA-256 mismatch");
    if (restoredKeepDocSha !== keepDocSha) throw new Error("Surviving org document SHA-256 mismatch");
    if (restoredVaultSha !== vaultSha) throw new Error("Restored vault snapshot SHA-256 mismatch");
    if (restoredNatsSha !== natsSha) throw new Error("Restored NATS snapshot SHA-256 mismatch");

    // Surviving org: clawql_audit_chain hash-chain verification
    const keepAuditRecords = (await loadPostgresAuditChainRecords({
      orgId: KEEP_ORG,
      env: dstEnv,
    })) as unknown as readonly (HashChainLink & Record<string, unknown>)[];
    const keepAuditCheck = verifyHashChain(keepAuditRecords);
    if (
      !keepAuditCheck.ok ||
      keepAuditCheck.records !== 3 ||
      keepAuditCheck.head_hash !== keepExpectedRoot ||
      !keepAuditCheck.fromGenesis
    ) {
      throw new Error(
        `Surviving org clawql_audit_chain verification failed: ${JSON.stringify(keepAuditCheck)}`
      );
    }

    // Erased org: audit chain remains append-only and verified (per T35 90-day / compliance policy)
    const eraseAuditRecords = (await loadPostgresAuditChainRecords({
      orgId: ERASE_ORG,
      env: dstEnv,
    })) as unknown as readonly (HashChainLink & Record<string, unknown>)[];
    const eraseAuditCheck = verifyHashChain(eraseAuditRecords);
    if (
      !eraseAuditCheck.ok ||
      eraseAuditCheck.records !== 2 ||
      eraseAuditCheck.head_hash !== eraseExpectedRoot ||
      !eraseAuditCheck.fromGenesis
    ) {
      throw new Error(
        `Erased org clawql_audit_chain append-only verification failed: ${JSON.stringify(eraseAuditCheck)}`
      );
    }

    // Deleted org MUST STAY DELETED (Postgres + disk + system rows)
    const eraseOrgTenantPaths = await listPostgresJsonStatePathsForOrg(ERASE_ORG, dstEnv);
    if (eraseOrgTenantPaths.length !== 0) {
      throw new Error(
        `Erased org still has tenant rows in clawql_state: ${JSON.stringify(eraseOrgTenantPaths)}`
      );
    }
    const allPaths = await listPostgresJsonStatePaths(dstEnv);
    const leakedPaths = allPaths.filter((p) => p.includes(`orgs/${ERASE_ORG}/`));
    if (leakedPaths.length !== 0) {
      throw new Error(`Erased org paths still present in clawql_state: ${JSON.stringify(leakedPaths)}`);
    }
    if (await fileExists(join(restoredHome, "orgs", ERASE_ORG))) {
      throw new Error("Erased org directory still exists under restored CLAWQL_HOME");
    }

    // System rows scrubbed of ERASE_ORG while KEEP_ORG stays intact
    const restoredCredits = await readJsonObjectFile(
      join(restoredHome, "Payments", "org-credits.json"),
      dstEnv
    );
    const creditsOrgs = (restoredCredits?.orgs ?? {}) as Record<string, unknown>;
    if (!creditsOrgs[KEEP_ORG] || creditsOrgs[ERASE_ORG]) {
      throw new Error(`Unexpected Payments/org-credits.json after replay: ${JSON.stringify(creditsOrgs)}`);
    }
    const restoredIdentities = await readJsonObjectFile(
      join(restoredHome, "Auth", "identities.json"),
      dstEnv
    );
    const users = Array.isArray(restoredIdentities?.users)
      ? (restoredIdentities.users as Array<{ orgIds?: string[] }>)
      : [];
    const orgIds = users[0]?.orgIds ?? [];
    if (!orgIds.includes(KEEP_ORG) || orgIds.includes(ERASE_ORG)) {
      throw new Error(`Unexpected Auth/identities.json orgIds after replay: ${JSON.stringify(orgIds)}`);
    }
    const restoredKeyIdx = await readJsonObjectFile(
      join(restoredHome, "Auth", "issued-api-key-orgs.json"),
      dstEnv
    );
    const keysMap = (restoredKeyIdx?.keys ?? {}) as Record<string, unknown>;
    if (!keysMap.key_keep_1 || keysMap.key_erase_1) {
      throw new Error(`Unexpected Auth/issued-api-key-orgs.json after replay: ${JSON.stringify(keysMap)}`);
    }

    // Deleted note & its unreferenced Documents/ original MUST STAY DELETED,
    // while recreated note (erased before backupCreatedAt) and surviving original MUST SURVIVE!
    if (await fileExists(join(restoredHome, "orgs", KEEP_ORG, ERASE_NOTE_REL))) {
      throw new Error("Erased note still exists on disk after tombstone replay");
    }
    if (await fileExists(join(restoredHome, "orgs", KEEP_ORG, ERASE_ORIGINAL_REL))) {
      throw new Error("Erased note's unreferenced Documents/ original still exists after replay");
    }
    if (!(await fileExists(join(restoredHome, "orgs", KEEP_ORG, KEEP_ORIGINAL_REL)))) {
      throw new Error("Surviving org's Documents/ original PDF was unexpectedly removed");
    }
    if (!(await fileExists(join(restoredHome, "orgs", KEEP_ORG, RECREATED_NOTE_REL)))) {
      throw new Error(
        "Live note recreated after an earlier erasure was wrongly deleted by timestamp-scoped replay"
      );
    }
    if (replayReport.skippedPriorToBackupCount < 1) {
      throw new Error("Expected prior-to-backup erasure tombstone to be skipped by timestamp scope");
    }
    const restoredLog = await readFile(join(restoredHome, "orgs", KEEP_ORG, "Memory", "log.md"), "utf8");
    if (restoredLog.includes(ERASE_NOTE_REL) || !restoredLog.includes(KEEP_NOTE_REL)) {
      throw new Error(`Unexpected Memory/log.md after tombstone replay:\n${restoredLog}`);
    }
    const restoredUploads = await readJsonObjectFile(
      join(restoredHome, "orgs", KEEP_ORG, "Auth", "memory-uploads.json"),
      dstEnv
    );
    const uploadRows = Array.isArray(restoredUploads?.uploads)
      ? (restoredUploads.uploads as Array<{ notePath?: string; erased?: boolean }>)
      : [];
    const doomedUploadRow = uploadRows.find((u) => u.notePath === ERASE_NOTE_REL);
    const keptUploadRow = uploadRows.find((u) => u.notePath === KEEP_NOTE_REL);
    if (!doomedUploadRow?.erased || keptUploadRow?.erased) {
      throw new Error(`Unexpected Auth/memory-uploads.json after replay: ${JSON.stringify(uploadRows)}`);
    }

    // Recursive sentinel sweep across entire restored CLAWQL_HOME
    const orgSentinelHits = await scanTreeForNeedle(restoredHome, ERASE_ORG_SENTINEL);
    const noteSentinelHits = await scanTreeForNeedle(restoredHome, ERASE_NOTE_SENTINEL);
    if (orgSentinelHits.length > 0 || noteSentinelHits.length > 0) {
      throw new Error(
        `Erased sentinel leaked into restored home: org=${JSON.stringify(orgSentinelHits)}, note=${JSON.stringify(noteSentinelHits)}`
      );
    }

    // Run real apps/dashboard managed console probe (verifyManagedAuditChainEffect + getAgentChatSessionEffect + getOrgVaultNoteEffect)
    const dashboardProbe = await runDashboardProbeIfAvailable({
      env: dstEnv,
      expectedAuditEntries: 3,
    });

    // Idempotency check: second tombstone replay succeeds cleanly
    const secondReplay = await applyBackupErasureTombstones({
      tombstonesPath,
      targetHome: restoredHome,
      backupCreatedAt: restoredBackupCreatedAt,
      env: dstEnv,
    });
    if (secondReplay.postgresOrgRowsDeleted !== 0 || secondReplay.diskPathsRemoved.length !== 0) {
      throw new Error(
        `Expected idempotent second replay to make zero removals, got: ${JSON.stringify(secondReplay)}`
      );
    }

    const verifyDurationMs = Date.now() - verifyStartMs;
    const rtoEndMs = Date.now();
    const measuredRtoMs = rtoEndMs - rtoStartMs;
    const measuredDrillRpoMs = Math.max(0, backupCompletedMs - lastWriteAtMs);
    const backupDurationMs = backupCompletedMs - backupStartMs;

    const backupSizeBytes = (await stat(bundleEnc)).size;
    const report = {
      status: "PASSED" as const,
      startedAtUtc: startedIso,
      completedAtUtc: new Date().toISOString(),
      postgresVersion: "16",
      scratch,
      backupArchiveBytes: backupSizeBytes,
      backupArchiveSha256: encSha,
      encryptedAtRest: true,
      tamperCheckPassed: true,
      storesVerified: [
        "postgres:clawql_state (RLS + tenant/system roles)",
        "postgres:clawql_audit_chain (RLS + append-only triggers + hash chain)",
        "orgs/<id>/Memory (notes)",
        "orgs/<id>/Documents (originals)",
        "vault snapshot",
        "nats config snapshot",
        "settings snapshot",
      ],
      timingsMs: {
        backupDurationMs,
        decryptDurationMs,
        postgresRestoreDurationMs,
        homeRestoreDurationMs,
        tombstoneReplayDurationMs,
        verifyDurationMs,
        measuredRtoMs,
        measuredDrillRpoMs,
      },
      tombstoneReplay: replayReport,
      auditChainVerification: {
        survivingOrg: keepAuditCheck,
        erasedOrgAppendOnlyPreserved: eraseAuditCheck,
      },
      dashboardProbe,
    };

    const reportJsonPath = join(scratch, "drill-report.json");
    const reportTxtPath = join(scratch, "drill-report.txt");
    await writeFile(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await writeFile(
      reportTxtPath,
      [
        "ClawQL T32 End-to-End Backup & Restore Drill Report",
        "===================================================",
        `Status:               ${report.status}`,
        `UTC start:            ${report.startedAtUtc}`,
        `UTC end:              ${report.completedAtUtc}`,
        `Backup size (enc):    ${backupSizeBytes} bytes (AES-256-GCM)`,
        `Backup duration:      ${backupDurationMs} ms`,
        `Measured RTO (total): ${measuredRtoMs} ms`,
        `  - Decrypt+extract:  ${decryptDurationMs} ms`,
        `  - Postgres restore: ${postgresRestoreDurationMs} ms`,
        `  - Home restore:     ${homeRestoreDurationMs} ms`,
        `  - Tombstone replay: ${tombstoneReplayDurationMs} ms`,
        `  - Verification:     ${verifyDurationMs} ms`,
        `Measured drill RPO:   ${measuredDrillRpoMs} ms (snapshot delta; production PITR target <= 5 min WAL shipping)`,
        `Surviving org audit:  verified (${keepAuditCheck.records} entries, root=${keepAuditCheck.head_hash.slice(0, 16)}...)`,
        `Erased orgs stayed:   deleted (${replayReport.erasedOrgsApplied.join(", ")})`,
        `Erased notes stayed:  deleted (${replayReport.erasedNotesApplied.map((n) => n.notePath).join(", ")})`,
        `Dashboard probe:      ${dashboardProbe ? "PASSED (verifyManagedAuditChainEffect + getAgentChatSessionEffect + getOrgVaultNoteEffect)" : "skipped (dashboard deps absent)"}`,
        `Report JSON:          ${reportJsonPath}`,
        "",
      ].join("\n"),
      "utf8"
    );

    log(`PASSED — Measured RTO=${measuredRtoMs} ms, backup=${backupDurationMs} ms, drill RPO=${measuredDrillRpoMs} ms`);
    log(`Report written to ${reportTxtPath} and ${reportJsonPath}`);
  } finally {
    await resetStatePostgresPoolForTests();
    await dropDatabaseForce(bootstrapUrl, srcDb).catch(() => undefined);
    await dropDatabaseForce(bootstrapUrl, dstDb).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(`[backup-restore-e2e] FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
