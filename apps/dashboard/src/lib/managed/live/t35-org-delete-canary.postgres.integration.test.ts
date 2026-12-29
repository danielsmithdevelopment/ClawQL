/**
 * T35-4 — The Test That Catches the Future: Post-Deletion Full-Stack Canary Search.
 *
 * Runs against REAL Postgres 16 (`CLAWQL_STATE_DATABASE_URL`,
 * `CLAWQL_STATE_SYSTEM_DATABASE_URL`, `CLAWQL_STATE_DATABASE_ADMIN_URL`),
 * HashiCorp Vault KV v2 HTTP server, `$CLAWQL_HOME` filesystem, and a
 * `CLAWQL_EVENTS` NATS JetStream harness.
 *
 * Populates Org A with unique canary values (orgId, secret word, person name,
 * person email, uploaded PDF filename) across EVERY live feature AND creates a
 * surviving Org B in the same DB/disk/Vault/NATS. Deletes Org A through the real
 * `runOrgAccountDeletionEffect` / `AccountDeletionService` flow, then exhaustively
 * scans ALL FOUR persistence layers (every Postgres table/row/column, every file
 * on disk, Vault KV v2 data+metadata endpoints, and NATS `CLAWQL_EVENTS`), failing
 * if ANY canary value leaks OR if `orgA` appears anywhere outside stores explicitly
 * approved in `COMPANY_DATA_REGISTRY`.
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { writePendingExecutionEffect } from "clawql-api";
import {
  createWORMAuditTrailEffect,
  MemoryBackend,
  PostgresBackend,
  resetWormOrgCryptoCacheForTests,
} from "clawql-audit";
import { createIssuedApiKeyStore, IdentityStoreService } from "clawql-auth";
import {
  acquireStatePostgresTestLock,
  appendErasureDenyRecordEffect,
  appendErasureTombstoneRecordEffect,
  bootstrapStateSchemaAsAdmin,
  createConsoleAuditEncryptedEntriesChecker,
  decryptConnectionSecret,
  encryptConnectionSecret,
  getApprovedKeptOrgDeletePostgresTables,
  getCompanyDataStoreEntry,
  isOrgIdAllowedInStatePathAfterOrgDelete,
  readErasureDenyRecordsEffect,
  readErasureTombstoneRecordsEffect,
  releaseStatePostgresTestLock,
  resetOrgAuditKeyCacheForTests,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
  upsertPostgresDocumentJob,
  upsertPostgresPreviewFrame,
  verifyPostgresAuditChainAppendOnlyInvariantsEffect,
  writeJsonObjectFileAtomic,
  writePostgresDocumentStagingBytes,
} from "clawql-core";
import {
  AccountDeletionService,
  ProvisionOrgService,
  purgeNatsOrgEventsBestEffortEffect,
} from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { Effect } from "effect";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { persistRunnerHostedCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
} from "@/lib/managed/live/agent-session-journal";
import {
  appendManagedAuditChainEntryEffect,
  loadManagedAuditChainRecordsEffect,
  loadRawManagedAuditChainRecordsEffect,
  verifyManagedAuditChainEffect,
} from "@/lib/managed/live/audit-chain";
import {
  readHashicorpConnectionSecretsEffect,
  writeHashicorpConnectionSecretsEffect,
} from "@/lib/managed/live/hashicorp-connection-secrets";
import { runOrgAccountDeletionEffect } from "@/lib/managed/live/org-delete";
import { buildOrgDataExportZipEffect } from "@/lib/managed/live/org-export";
import type { ManagedSession } from "@/lib/managed/session";

const dbUrl = stateDatabaseUrl();
const defaultBootstrapDbUrl = "postgres://clawql:clawql@127.0.0.1:5432/clawql_state";
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
const defaultAdminDbUrl =
  "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";

const SUPABASE_TEST_URL = "https://t35-canary.supabase.co";
const SUPABASE_TEST_JWT_SECRET = "t35-4-canary-supabase-jwt-secret-32chars!!";

function mintSupabaseHs256Jwt(claims: {
  readonly sub: string;
  readonly email: string;
  readonly authTimeSec?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: claims.sub,
      email: claims.email,
      role: "authenticated",
      aud: "authenticated",
      iss: `${SUPABASE_TEST_URL}/auth/v1`,
      iat: nowSec,
      auth_time: claims.authTimeSec ?? nowSec,
      exp: nowSec + 3600,
    })
  ).toString("base64url");
  const sig = createHmac("sha256", SUPABASE_TEST_JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

type VaultRecord = { version: number; data: Record<string, unknown> };

async function startVaultKv2Server() {
  const token = "t35-4-canary-vault-token";
  const secrets = new Map<string, VaultRecord>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers["x-vault-token"] !== token) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: ["permission denied"] }));
      return;
    }
    const url = req.url ?? "";
    const dataMatch = /^\/v1\/secret\/data\/(.+)$/.exec(url);
    const metaMatch = /^\/v1\/secret\/metadata\/(.+)$/.exec(url);

    if (metaMatch) {
      const k = metaMatch[1]!;
      if (req.method === "DELETE") {
        const existed = secrets.delete(k);
        res.writeHead(existed ? 204 : 404);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const rec = secrets.get(k);
        res.writeHead(rec ? 200 : 404, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            rec ? { data: { current_version: rec.version, versions: { [rec.version]: {} } } } : { errors: [] }
          )
        );
        return;
      }
    }

    if (dataMatch) {
      const k = dataMatch[1]!;
      if (req.method === "GET") {
        const rec = secrets.get(k);
        if (!rec) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ errors: [] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: { data: rec.data, metadata: { version: rec.version, destroyed: false } },
          })
        );
        return;
      }
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            options?: { cas?: number };
            data?: Record<string, unknown>;
          };
          const currentVer = secrets.get(k)?.version ?? 0;
          if (body.options?.cas !== undefined && body.options.cas !== currentVer) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ errors: ["check-and-set parameter did not match"] }));
            return;
          }
          const nextVer = currentVer + 1;
          secrets.set(k, { version: nextVer, data: body.data ?? {} });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { version: nextVer } }));
        });
        return;
      }
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [] }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind Vault KV v2 test server");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    addr: baseUrl,
    token,
    getStatus: async (vaultPath: string): Promise<number> => {
      const res = await fetch(`${baseUrl}/v1/${vaultPath}`, {
        method: "GET",
        headers: { "X-Vault-Token": token },
      });
      return res.status;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

type JetStreamMessage = {
  readonly seq: number;
  readonly subject: string;
  readonly msgId: string;
  readonly payload: string;
  readonly publishedAtMs: number;
};

/**
 * In-process NATS JetStream `CLAWQL_EVENTS` stream harness matching the production
 * `src/mcp/mcp-events-jetstream.ts` contract (`subjects: ["clawql.events.>"]`,
 * `max_age: 7d`, subject format `clawql.events.<eventName>.<orgId>`, and
 * subject-filtered purge).
 */
function createClawqlEventsJetStreamHarness() {
  const MAX_AGE_NS = 7 * 24 * 60 * 60 * 1_000_000_000;
  let nextSeq = 1;
  let messages: JetStreamMessage[] = [];

  const matchesNatsFilter = (subject: string, filter: string): boolean => {
    const subParts = subject.split(".");
    const filParts = filter.split(".");
    for (let i = 0; i < filParts.length; i++) {
      const f = filParts[i]!;
      if (f === ">") return true;
      if (i >= subParts.length) return false;
      if (f !== "*" && f !== subParts[i]) return false;
    }
    return subParts.length === filParts.length;
  };

  return {
    streamName: "CLAWQL_EVENTS" as const,
    subjects: ["clawql.events.>"] as const,
    maxAgeNs: MAX_AGE_NS,
    publish: (eventName: string, orgId: string, cloudEvent: Record<string, unknown>): void => {
      const subject = `clawql.events.${eventName}.${orgId}`;
      messages.push({
        seq: nextSeq++,
        subject,
        msgId: String(cloudEvent.id ?? `evt_${nextSeq}`),
        payload: JSON.stringify(cloudEvent),
        publishedAtMs: Date.now(),
      });
    },
    listMessages: (): readonly JetStreamMessage[] => [...messages],
    purgeByFilter: (filter: string): number => {
      const before = messages.length;
      messages = messages.filter((m) => !matchesNatsFilter(m.subject, filter));
      return before - messages.length;
    },
  };
}

type ScannedPostgresRow = {
  readonly table: string;
  readonly row: Record<string, unknown>;
  readonly serialized: string;
};

function serializeRowIncludingByteaUtf8(row: Record<string, unknown>): string {
  const parts: string[] = [JSON.stringify(row)];
  for (const val of Object.values(row)) {
    if (typeof val === "string" && /^\\x[0-9a-f]+$/i.test(val) && val.length > 2) {
      parts.push(Buffer.from(val.slice(2), "hex").toString("utf8"));
    }
  }
  return parts.join("\n");
}

async function scanAllPostgresRows(bootstrapUrl: string): Promise<readonly ScannedPostgresRow[]> {
  const client = new pg.Client({ connectionString: bootstrapUrl });
  await client.connect();
  try {
    // Fail-closed: the full-database scanner MUST bypass RLS so no tenant row
    // can ever hide behind `FORCE ROW LEVEL SECURITY` during the canary scan.
    const roleCheck = await client.query<{ can_bypass: boolean }>(
      `SELECT (rolsuper OR rolbypassrls) AS can_bypass FROM pg_roles WHERE rolname = current_user`
    );
    if (!roleCheck.rows[0]?.can_bypass) {
      throw new Error(
        "Full-database canary scanner requires a role with BYPASSRLS / superuser (CLAWQL_STATE_DATABASE_BOOTSTRAP_URL)"
      );
    }

    const tablesRes = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    const out: ScannedPostgresRow[] = [];
    for (const { tablename } of tablesRes.rows) {
      const quoted = `"${tablename.replace(/"/g, '""')}"`;
      const dataRes = await client.query<{ r: Record<string, unknown> }>(
        `SELECT row_to_json(t) AS r FROM public.${quoted} t`
      );
      for (const item of dataRes.rows) {
        out.push({
          table: tablename,
          row: item.r,
          serialized: serializeRowIncludingByteaUtf8(item.r),
        });
      }
    }
    return out;
  } finally {
    await client.end();
  }
}

type ScannedDiskFile = {
  readonly relPath: string;
  readonly bytes: Buffer;
  readonly text: string;
};

async function scanAllDiskFiles(root: string): Promise<readonly ScannedDiskFile[]> {
  const out: ScannedDiskFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        const bytes = await readFile(abs);
        out.push({
          relPath: relative(root, abs).split("\\").join("/"),
          bytes,
          text: bytes.toString("utf8"),
        });
      }
    }
  };
  await walk(root);
  return out;
}

function containsNeedleCaseInsensitive(haystack: string, needle: string): boolean {
  return haystack.includes(needle) || haystack.toLowerCase().includes(needle.toLowerCase());
}

function bufferContainsNeedle(bytes: Buffer, needle: string): boolean {
  return (
    bytes.includes(Buffer.from(needle, "utf8")) ||
    containsNeedleCaseInsensitive(bytes.toString("utf8"), needle)
  );
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!dbUrl)("T35-4 Post-Deletion Full-Stack Canary Search (LIVE Postgres 16)", () => {
  const saved: Record<string, string | undefined> = {};
  const managedEnvKeys = [
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_STATE_DATABASE_ADMIN_URL",
    "CLAWQL_PENDING_DATABASE_URL",
    "CLAWQL_WORM_POSTGRES_URL",
    "CLAWQL_PAYMENTS_AUDIT_STORE",
    "CLAWQL_PAYMENTS_DATABASE_URL",
    "CLAWQL_CONNECTION_SECRETS_KEY",
    "CLAWQL_HOME",
    "CLAWQL_STATE_HOME",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "VAULT_ADDR",
    "VAULT_TOKEN",
  ] as const;

  const cleanupAuxiliaryTables = async (adminUrl: string): Promise<void> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query(
        `DROP TABLE IF EXISTS worm_outbox, worm_merkle_roots, worm_entries, clawql_payments_audit, clawql_payments_audit_meta, pending_executions CASCADE`
      );
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    for (const key of managedEnvKeys) {
      saved[key] = process.env[key];
    }
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl;
    process.env.CLAWQL_STATE_DATABASE_ADMIN_URL =
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ?? defaultAdminDbUrl;

    await acquireStatePostgresTestLock(process.env);
    await bootstrapStateSchemaAsAdmin(process.env);
    await truncateStateTableForTests(process.env);
    await cleanupAuxiliaryTables(process.env.CLAWQL_STATE_DATABASE_ADMIN_URL!);
  }, 60_000);

  afterEach(async () => {
    resetOrgAuditKeyCacheForTests();
    resetWormOrgCryptoCacheForTests();
  });

  afterAll(async () => {
    const adminUrl = process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ?? defaultAdminDbUrl;
    await cleanupAuxiliaryTables(adminUrl).catch(() => undefined);
    await truncateStateTableForTests(process.env).catch(() => undefined);
    await resetStatePostgresPoolForTests();
    await releaseStatePostgresTestLock();
    for (const key of managedEnvKeys) {
      const val = saved[key];
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  it("populates EVERY live feature for Org A + surviving Org B, deletes Org A via runOrgAccountDeletionEffect, and proves ZERO unapproved leakage across Postgres, disk, Vault, and NATS while Org B stays 100% intact", async () => {
    const vault = await startVaultKv2Server();
    const natsStream = createClawqlEventsJetStreamHarness();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-4-canary-home-"));
    const oobDir = await mkdtemp(join(tmpdir(), "clawql-t35-4-canary-oob-"));
    const tombstonesPath = join(oobDir, "erasure-tombstones.json");
    const adminUrl = process.env.CLAWQL_STATE_DATABASE_ADMIN_URL!;
    const bootstrapUrl = process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL ?? defaultBootstrapDbUrl;

    const orgA = "org_t35_canary_alpha";
    const canaryWord = "CANARY_SECRET_WORD_T35_9F3A7C1D";
    const personName = "Alice Canary-Vance";
    const personEmail = "alice.canary.vance@canary-corp.example";
    const uploadedFilename = "canary-contract-t35-2026.pdf";
    const contentNeedles = [canaryWord, personName, personEmail, uploadedFilename] as const;

    const orgB = "org_t35_survivor_beta";
    const orgBWord = "SURVIVOR_ORG_B_WORD_T35_44B8E2";
    const orgBName = "Bob Survivor";
    const orgBEmail = "bob.survivor@survivor-corp.example";
    const orgBFilename = "survivor-handbook-2026.pdf";

    const adminEmail = "ops.admin@multi-org-platform.example";
    const adminSub = "sub_t35_multi_org_admin";
    const runnerIdA = "rnr_a1b2c3d4e5f60708";
    const runnerIdB = "rnr_b1b2c3d4e5f60708";
    const runnerLabelA = `${personName}'s MacBook (${canaryWord})`;
    const legacyRunnerId = "rnr_deadbeefcafebabe";
    const legacyLabel = `${personName}'s Legacy MacBook (${canaryWord})`;
    const oauthClientId = "gh_t35_canary_client";
    const oauthClientSecret = "gh_t35_canary_secret";
    const oauthAccessTokenA = `gho_${canaryWord}`;
    const oauthAccessTokenB = `gho_${orgBWord}`;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_STATE_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: "c".repeat(64),
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      CLAWQL_STATE_DATABASE_URL: dbUrl!,
      CLAWQL_STATE_SYSTEM_DATABASE_URL: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL!,
      CLAWQL_STATE_DATABASE_ADMIN_URL: adminUrl,
      CLAWQL_PENDING_DATABASE_URL: adminUrl,
      CLAWQL_WORM_POSTGRES_URL: adminUrl,
      CLAWQL_PAYMENTS_AUDIT_STORE: "jsonl",
      CLAWQL_PAYMENTS_AUDIT_FSYNC: "0",
      CLAWQL_ENABLE_SUPABASE: "1",
      CLAWQL_SUPABASE_URL: SUPABASE_TEST_URL,
      CLAWQL_SUPABASE_JWT_SECRET: SUPABASE_TEST_JWT_SECRET,
      CLAWQL_SUPABASE_JWKS_URL: "",
      CLAWQL_OAUTH_GITHUB_CLIENT_ID: oauthClientId,
      CLAWQL_OAUTH_GITHUB_CLIENT_SECRET: oauthClientSecret,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };

    const pgWormLocal = new PostgresBackend({ connectionString: adminUrl });

    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = "c".repeat(64);
    process.env.VAULT_ADDR = vault.addr;
    process.env.VAULT_TOKEN = vault.token;

    try {
      await cleanupAuxiliaryTables(adminUrl);
      await truncateStateTableForTests(env);

      // -----------------------------------------------------------------------
      // 1. Provision multi-org billing admin + Org A + surviving Org B
      // -----------------------------------------------------------------------
      const adminUser = await runPaymentsEffect(
        Effect.gen(function* () {
          const ids = yield* IdentityStoreService;
          const admin = yield* ids.getOrCreateFromLinkedIdentity({
            provider: "supabase",
            subject: adminSub,
            email: adminEmail,
            displayName: "Platform Admin",
          });
          const prov = yield* ProvisionOrgService;
          yield* prov.provisionOrg({
            orgName: `Canary Alpha (${canaryWord})`,
            orgId: orgA,
            ownerEmail: adminEmail,
            planId: "internal",
            createdVia: "self_serve",
            billingMode: "credits_only",
            ownerMemberTenantId: admin.userId,
            clawqlUserId: admin.userId,
          });
          yield* prov.provisionOrg({
            orgName: `Survivor Beta (${orgBWord})`,
            orgId: orgB,
            ownerEmail: adminEmail,
            planId: "internal",
            createdVia: "self_serve",
            billingMode: "credits_only",
            ownerMemberTenantId: admin.userId,
            clawqlUserId: admin.userId,
          });
          return admin;
        }),
        env
      );

      const accessToken = mintSupabaseHs256Jwt({
        sub: adminSub,
        email: adminEmail,
      });

      const sessionA: ManagedSession = {
        userId: adminUser.userId,
        email: adminEmail,
        displayName: "Platform Admin",
        role: "Billing admin",
        orgId: orgA,
        orgName: `Canary Alpha (${canaryWord})`,
        accessToken,
        mode: "supabase",
      };
      const sessionB: ManagedSession = {
        ...sessionA,
        orgId: orgB,
        orgName: `Survivor Beta (${orgBWord})`,
      };

      const orgARoot = join(home, "orgs", orgA);
      const orgBRoot = join(home, "orgs", orgB);

      // -----------------------------------------------------------------------
      // 2. Populate EVERY live feature for Org A (and corresponding Org B data)
      // -----------------------------------------------------------------------

      // 2a. Agent Chat threads + private thread index + partials + checkpoints + workspaces
      const chatA = createAgentChatSession({
        id: "acs_t35_canary_a",
        title: `Contract Review for ${personName} (${canaryWord})`,
        model: "gpt-5",
      });
      await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: orgA,
          env,
          mutate: (sessions) => ({
            sessions: [
              ...sessions,
              {
                ...chatA,
                messages: [
                  {
                    id: "msg_a_1",
                    role: "user" as const,
                    text: `Please analyze ${uploadedFilename} from ${personName} <${personEmail}> with keyword ${canaryWord}.`,
                    at: new Date().toISOString(),
                  },
                ],
              },
            ],
            result: chatA,
          }),
        })
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "agent-chat-private-threads.json"),
        { version: 1, threads: { [chatA.id]: { ownerUserId: adminUser.userId, note: canaryWord } } },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "agent-chat-partials", `${chatA.id}.json`),
        {
          version: 1,
          sessionId: chatA.id,
          text: `Streaming partial reply for ${personName} about ${uploadedFilename}: ${canaryWord}`,
        },
        { env }
      );
      await Effect.runPromise(
        persistRunnerHostedCheckpointEffect({
          orgId: orgA,
          sessionId: chatA.id,
          checkpointId: "ckpt_t35canary01",
          messageId: "msg_a_1",
          changeCount: 1,
          skippedPaths: [`docs/${uploadedFilename}`],
          env,
        })
      );
      await mkdir(join(orgARoot, "Dashboard", "agent-workspaces", chatA.id), { recursive: true });
      await writeFile(
        join(orgARoot, "Dashboard", "agent-workspaces", chatA.id, "notes.txt"),
        `${canaryWord} ${personName} ${personEmail} ${uploadedFilename}\n`,
        "utf8"
      );

      // Surviving Org B chat thread
      const chatB = createAgentChatSession({
        id: "acs_t35_survivor_b",
        title: `Survivor Thread (${orgBWord})`,
        model: "gpt-5",
      });
      await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: orgB,
          env,
          mutate: (sessions) => ({
            sessions: [
              ...sessions,
              {
                ...chatB,
                messages: [
                  {
                    id: "msg_b_1",
                    role: "user" as const,
                    text: `Keep ${orgBFilename} for ${orgBName} <${orgBEmail}>: ${orgBWord}`,
                    at: new Date().toISOString(),
                  },
                ],
              },
            ],
            result: chatB,
          }),
        })
      );

      // 2b. Terminal metadata, chunks, org cleanup marker, AND system cleanup index
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "agent-chat-terminals", `${chatA.id}.json`),
        {
          version: 2,
          kind: "agent-chat-terminal",
          sessionId: chatA.id,
          runnerId: runnerIdA,
          ownerUserId: adminUser.userId,
          cwd: `/workspace/${canaryWord}/${uploadedFilename}`,
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "agent-chat-terminal-chunks", chatA.id, "pty1_1.json"),
        {
          version: 2,
          kind: "agent-chat-terminal-chunk",
          seq: 1,
          data: `echo ${canaryWord} ${personEmail}`,
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "agent-chat-terminal-cleanup", `${chatA.id}.json`),
        {
          version: 1,
          kind: "agent-chat-terminal-cleanup",
          orgId: orgA,
          sessionId: chatA.id,
          deletedAt: new Date().toISOString(),
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Dashboard", "agent-chat-terminal-cleanup-index", `${chatA.id}.json`),
        {
          version: 1,
          kind: "agent-chat-terminal-cleanup",
          orgId: orgA,
          sessionId: chatA.id,
          deletedAt: new Date().toISOString(),
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Dashboard", "agent-chat-terminal-cleanup-index", `${chatB.id}.json`),
        {
          version: 1,
          kind: "agent-chat-terminal-cleanup",
          orgId: orgB,
          sessionId: chatB.id,
          deletedAt: new Date().toISOString(),
        },
        { env }
      );

      // 2c. Preview frames (`clawql_preview_frames` UNLOGGED table + preview metadata)
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "agent-chat-previews", `${chatA.id}.json`),
        { version: 1, sessionId: chatA.id, runnerId: runnerIdA, title: canaryWord },
        { env }
      );
      await upsertPostgresPreviewFrame({
        orgId: orgA,
        sessionId: chatA.id,
        runnerId: runnerIdA,
        ownerUserId: adminUser.userId,
        previewId: "prv_canary_a",
        frameSeq: 1,
        sha256: createHash("sha256").update(canaryWord).digest("hex"),
        width: 1280,
        height: 720,
        encryptedPayload: JSON.stringify({ canary: canaryWord, actor: personEmail }),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        env,
      });
      await upsertPostgresPreviewFrame({
        orgId: orgB,
        sessionId: chatB.id,
        runnerId: runnerIdB,
        ownerUserId: adminUser.userId,
        previewId: "prv_survivor_b",
        frameSeq: 1,
        sha256: createHash("sha256").update(orgBWord).digest("hex"),
        width: 1280,
        height: 720,
        encryptedPayload: JSON.stringify({ survivor: orgBWord }),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        env,
      });

      // 2d. Memory notes, uploaded document originals, page pictures, document jobs, & staged bytes
      const pdfBytesA = Buffer.from(
        `%PDF-1.4\n% ${canaryWord} | ${personName} <${personEmail}> | ${uploadedFilename}\n`,
        "utf8"
      );
      const pdfShaA = createHash("sha256").update(pdfBytesA).digest("hex");
      const pagePngA = Buffer.from(`\x89PNG\r\n\x1a\n${canaryWord}:${uploadedFilename}`, "utf8");

      await mkdir(join(orgARoot, "Memory"), { recursive: true });
      await writeFile(
        join(orgARoot, "Memory", "canary-contract.md"),
        `---\ntitle: "${uploadedFilename}"\nownerUserId: "${adminUser.userId}"\nvisibility: "org"\n---\n# ${uploadedFilename}\n\nAuthor: ${personName} (${personEmail})\nSecret: ${canaryWord}\n`,
        "utf8"
      );
      await writeFile(
        join(orgARoot, "Memory", "index.md"),
        `# Index\n- [[canary-contract]] (${uploadedFilename} — ${personName})\n`,
        "utf8"
      );
      await writeFile(
        join(orgARoot, "Memory", "log.md"),
        `- Uploaded ${uploadedFilename} by ${personEmail} (${canaryWord})\n`,
        "utf8"
      );
      await mkdir(join(orgARoot, "Documents", "pages", pdfShaA), { recursive: true });
      await mkdir(join(orgARoot, "Documents", ".staging"), { recursive: true });
      await writeFile(join(orgARoot, "Documents", `${pdfShaA}.pdf`), pdfBytesA);
      await writeFile(join(orgARoot, "Documents", "pages", pdfShaA, "page-1.png"), pagePngA);
      await writeFile(join(orgARoot, "Documents", ".staging", "job_canary_a.pdf"), pdfBytesA);

      await writeJsonObjectFileAtomic(
        join(orgARoot, "Auth", "memory-uploads.json"),
        {
          version: 1,
          uploads: [
            {
              id: "upl_canary_a_1",
              file: uploadedFilename,
              sha256: pdfShaA,
              uploaderUserId: adminUser.userId,
              uploaderName: personName,
              uploaderEmail: personEmail,
              notePath: "Memory/canary-contract.md",
              visibility: "org",
            },
          ],
        },
        { env }
      );
      const nowIso = new Date().toISOString();
      await upsertPostgresDocumentJob({
        orgId: orgA,
        row: {
          jobId: "job_canary_a",
          uploaderUserId: adminUser.userId,
          status: "running",
          leaseOwner: null,
          leaseExpiresAt: null,
          startedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          payload: {
            jobId: "job_canary_a",
            filename: uploadedFilename,
            uploaderName: personName,
            uploaderEmail: personEmail,
            excerpt: canaryWord,
            sha256: pdfShaA,
          },
        },
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: orgA,
        jobId: "job_canary_a",
        bytes: pdfBytesA,
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: orgA,
        jobId: "job_canary_a:page:1",
        bytes: pagePngA,
        env,
      });

      // Surviving Org B notes, documents, job, and staging
      const pdfBytesB = Buffer.from(`%PDF-1.4\n% ${orgBWord} ${orgBName} ${orgBFilename}\n`, "utf8");
      const pdfShaB = createHash("sha256").update(pdfBytesB).digest("hex");
      await mkdir(join(orgBRoot, "Memory"), { recursive: true });
      await writeFile(
        join(orgBRoot, "Memory", "survivor.md"),
        `---\ntitle: "${orgBFilename}"\nownerUserId: "${adminUser.userId}"\nvisibility: "org"\n---\n# ${orgBFilename}\n\n${orgBWord} (${orgBName} <${orgBEmail}>)\n`,
        "utf8"
      );
      await mkdir(join(orgBRoot, "Documents"), { recursive: true });
      await writeFile(join(orgBRoot, "Documents", `${pdfShaB}.pdf`), pdfBytesB);
      await upsertPostgresDocumentJob({
        orgId: orgB,
        row: {
          jobId: "job_survivor_b",
          uploaderUserId: adminUser.userId,
          status: "done",
          leaseOwner: null,
          leaseExpiresAt: null,
          startedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          payload: { jobId: "job_survivor_b", filename: orgBFilename, excerpt: orgBWord },
        },
        env,
      });
      await writePostgresDocumentStagingBytes({
        orgId: orgB,
        jobId: "job_survivor_b",
        bytes: pdfBytesB,
        env,
      });

      // 2e. Org settings, data-policy, usage-limits, agent-chat-usage, models, local-inference
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "settings.json"),
        { name: `Canary Alpha ${canaryWord}`, securityContact: personEmail, owner: personName },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "data-policy.json"),
        { allowCloudDocumentRead: true, allowedCloudProviders: ["openai"], note: canaryWord },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "usage-limits.json"),
        { monthlyBudgetUsd: 500, contactEmail: personEmail },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "agent-chat-usage.json"),
        { totalTurns: 7, lastActor: personName },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgBRoot, "Dashboard", "settings.json"),
        { name: `Survivor Beta ${orgBWord}`, securityContact: orgBEmail },
        { env }
      );

      // 2f. API keys (org store + global lookup index)
      const keyStoreA = createIssuedApiKeyStore({ path: join(orgARoot, "Auth", "api-keys.json") });
      await Effect.runPromise(
        keyStoreA.issue({
          subjectId: adminUser.userId,
          orgId: orgA,
          role: "member",
          scope: ["execute"],
          label: `Key for ${personName} (${canaryWord})`,
        })
      );
      const keyStoreB = createIssuedApiKeyStore({ path: join(orgBRoot, "Auth", "api-keys.json") });
      const keyB = await Effect.runPromise(
        keyStoreB.issue({
          subjectId: adminUser.userId,
          orgId: orgB,
          role: "member",
          scope: ["execute"],
          label: `Survivor key (${orgBWord})`,
        })
      );

      // 2g. Paired runners + runner channel + system runner watch + automation index + team invites + credits files + registries
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "runners.json"),
        {
          runners: [
            {
              id: runnerIdA,
              ownerUserId: adminUser.userId,
              label: runnerLabelA,
              platform: "darwin",
              tokenHash: createHash("sha256").update(`clrnr_token_${orgA}`).digest("hex"),
              createdAt: "2026-12-27T00:00:00.000Z",
              lastSeenAt: null,
              revokedAt: null,
              capabilities: null,
            },
          ],
          pairingCodes: [],
        },
        { env }
      );
      // Seed already-saved legacy records carrying personal computer `label`s
      // (both a prior completed deletion job AND a prior pending wipe record)
      // to prove deletion/scrub cleans `label` out of already-saved records too!
      await writeJsonObjectFileAtomic(
        join(home, "Auth", "account-deletion-jobs.json"),
        {
          version: 1,
          jobs: [
            {
              jobId: "adj_00000000000000000000000000000001",
              clawqlUserId: "usr_legacy_prior",
              status: "completed",
              scope: "org",
              orgIds: ["org_legacy_prior"],
              stripeCustomerIds: [],
              supabaseSubjects: [],
              steps: {
                runners: {
                  status: "completed",
                  runnersRevoked: 1,
                  scheduledComputers: [
                    {
                      runnerId: legacyRunnerId,
                      label: legacyLabel,
                      commandId: "cmd_wipe_legacy0001",
                      online: false,
                    },
                  ],
                },
                oauth: { status: "completed" },
                keys: { status: "completed" },
                org: { status: "completed" },
                stripe: { status: "skipped" },
                vault: { status: "completed" },
                supabase: { status: "skipped" },
              },
              identityDeleted: true,
              wormWritten: true,
              createdAt: "2026-12-20T00:00:00.000Z",
              updatedAt: "2026-12-20T00:00:05.000Z",
            },
          ],
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Dashboard", "runner-pending-org-wipe", `${legacyRunnerId}.json`),
        {
          version: 1,
          runnerId: legacyRunnerId,
          orgId: "org_legacy_prior",
          label: legacyLabel,
          tokenHash: createHash("sha256").update("legacy-token").digest("hex"),
          seq: 1,
          commandId: "cmd_wipe_legacy0001",
          createdAt: "2026-12-20T00:00:00.000Z",
          expiresAt: new Date(Date.now() + 350 * 86_400_000).toISOString(),
          envelope: {
            protocolVersion: 1,
            direction: "console_to_runner",
            sessionId: "__org_purge__",
            seq: 1,
            at: "2026-12-20T00:00:00.000Z",
            event: {
              type: "org.purge_local",
              orgId: "org_legacy_prior",
              reason: "Organization deleted.",
            },
          },
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgBRoot, "Dashboard", "runners.json"),
        {
          runners: [
            {
              id: runnerIdB,
              ownerUserId: adminUser.userId,
              label: "Survivor Mac Studio",
              platform: "darwin",
              tokenHash: createHash("sha256").update(`clrnr_token_${orgB}`).digest("hex"),
              createdAt: "2026-12-27T00:00:00.000Z",
              lastSeenAt: null,
              revokedAt: null,
              capabilities: null,
            },
          ],
          pairingCodes: [],
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "runner-channel", runnerIdA, "commands.json"),
        { commands: [{ id: "cmd_1", prompt: `${canaryWord} ${uploadedFilename}` }] },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Dashboard", "runner-channel-watch", `${runnerIdA}.json`),
        {
          orgId: orgA,
          runnerId: runnerIdA,
          nextExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          updatedAt: new Date().toISOString(),
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Dashboard", "runner-channel-watch", `${runnerIdB}.json`),
        {
          orgId: orgB,
          runnerId: runnerIdB,
          nextExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          updatedAt: new Date().toISOString(),
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Dashboard", "agent-chat-automation-index.json"),
        {
          version: 1,
          entries: [
            { tokenHash: "tok_hash_a", orgId: orgA, automationId: "aut_canary_a" },
            { tokenHash: "tok_hash_b", orgId: orgB, automationId: "aut_survivor_b" },
          ],
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Payments", "org-team-invites.json"),
        {
          version: 1,
          invites: {
            inv_canary_a: {
              inviteId: "inv_canary_a",
              orgId: orgA,
              email: personEmail,
              displayName: personName,
              tokenHash: "inv_hash_a",
              status: "pending",
            },
            inv_survivor_b: {
              inviteId: "inv_survivor_b",
              orgId: orgB,
              email: orgBEmail,
              displayName: orgBName,
              tokenHash: "inv_hash_b",
              status: "pending",
            },
          },
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Payments", "cancelled-org-reminder-claims.json"),
        {
          version: 1,
          claims: {
            [`${orgA}:1700000000:1`]: { claimedAtUnix: 1700000000, pid: 1, sent: true },
            [`${orgB}:1700000000:1`]: { claimedAtUnix: 1700000000, pid: 1, sent: true },
          },
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Payments", "credits-balances", `${orgA}.json`),
        { orgId: orgA, balanceUsd: 42, note: canaryWord },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "Payments", "credits-balances", `${orgB}.json`),
        { orgId: orgB, balanceUsd: 99, note: orgBWord },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "agents", "registry", "orgs", orgA, "instances.json"),
        { orgId: orgA, instances: [{ id: "inst_a", label: canaryWord }] },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(home, "network", "registry", "orgs", orgA, "gateways.json"),
        { orgId: orgA, gateways: [{ id: "gw_a", label: canaryWord }] },
        { env }
      );

      // Deleted-note records: the path still names the person, so they must go with the company.
      for (const [root, word] of [
        [orgARoot, canaryWord],
        [orgBRoot, orgBWord],
      ] as const) {
        const contentHash = createHash("sha256").update(`deleted ${word}`).digest("hex");
        await Effect.runPromise(
          appendErasureTombstoneRecordEffect(
            root,
            { path: `Memory/deleted-${word}.md`, contentHash },
            env
          )
        );
        await Effect.runPromise(
          appendErasureDenyRecordEffect(root, { contentHash, pathId: `path-${word}` }, env)
        );
      }

      // 2h. Connections (`oauth_code`) + HashiCorp Vault & disk `connection-secrets`
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Connections", "accounts.json"),
        {
          version: 1,
          accounts: [
            {
              id: "acc_canary_a",
              providerId: "github",
              authMethod: "oauth_code",
              label: `${personName} GitHub (${canaryWord})`,
              handle: "canary-org",
              status: "connected",
            },
          ],
        },
        { env }
      );
      await writeJsonObjectFileAtomic(
        join(orgBRoot, "Connections", "accounts.json"),
        {
          version: 1,
          accounts: [
            {
              id: "acc_survivor_b",
              providerId: "github",
              authMethod: "oauth_code",
              label: `${orgBName} GitHub (${orgBWord})`,
              handle: "survivor-org",
              status: "connected",
            },
          ],
        },
        { env }
      );
      const encryptedOAuthSecretA = encryptConnectionSecret(
        JSON.stringify({ kind: "oauth_token", token: { accessToken: oauthAccessTokenA } }),
        env,
        { orgId: orgA, accountId: "acc_canary_a" }
      );
      const encryptedOAuthSecretB = encryptConnectionSecret(
        JSON.stringify({ kind: "oauth_token", token: { accessToken: oauthAccessTokenB } }),
        env,
        { orgId: orgB, accountId: "acc_survivor_b" }
      );
      await Effect.runPromise(
        writeHashicorpConnectionSecretsEffect(
          orgA,
          { version: 1, secrets: { acc_canary_a: encryptedOAuthSecretA } },
          env
        )
      );
      await mkdir(join(orgARoot, "vault"), { recursive: true });
      await writeFile(
        join(orgARoot, "vault", "connection-secrets.json"),
        JSON.stringify({ version: 1, secrets: { acc_canary_a: encryptedOAuthSecretA } }),
        "utf8"
      );
      await Effect.runPromise(
        writeHashicorpConnectionSecretsEffect(
          orgB,
          { version: 1, secrets: { acc_survivor_b: encryptedOAuthSecretB } },
          env
        )
      );

      // 2i. Encrypted `clawql_audit_chain` + Vault `audit-key` + local audit JSONL + Postgres `worm_entries`
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_canary_a_1",
            orgId: orgA,
            time: "12:00:00",
            actor: `${personName} <${personEmail}>`,
            action: "memory.upload",
            outcome: `Uploaded ${uploadedFilename} (${canaryWord})`,
            tone: "ok",
          },
        })
      );
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_survivor_b_1",
            orgId: orgB,
            time: "12:00:05",
            actor: `${orgBName} <${orgBEmail}>`,
            action: "memory.upload",
            outcome: `Uploaded ${orgBFilename} (${orgBWord})`,
            tone: "ok",
          },
        })
      );
      await mkdir(join(orgARoot, "Dashboard"), { recursive: true });
      await writeFile(
        join(orgARoot, "Dashboard", "audit-chain.jsonl"),
        `${JSON.stringify({ id: "local_aud_1", actor: personEmail, outcome: canaryWord })}\n`,
        "utf8"
      );

      const wormTrail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local: pgWormLocal,
          remote: new MemoryBackend(),
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: {
            enabled: true,
            env,
            hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(env),
          },
        })
      );
      await Effect.runPromise(
        wormTrail.append({
          type: "AGENT_ACTION",
          timestamp: new Date().toISOString(),
          sessionId: chatA.id,
          metadata: {
            orgId: orgA,
            actor: `${personName} <${personEmail}>`,
            detail: `Read ${uploadedFilename} containing ${canaryWord}`,
          },
        })
      );
      await Effect.runPromise(
        wormTrail.append({
          type: "AGENT_ACTION",
          timestamp: new Date().toISOString(),
          sessionId: chatB.id,
          metadata: {
            orgId: orgB,
            actor: `${orgBName} <${orgBEmail}>`,
            detail: `Read ${orgBFilename} containing ${orgBWord}`,
          },
        })
      );

      // 2j. Postgres `pending_executions`
      process.env.CLAWQL_PENDING_DATABASE_URL = adminUrl;
      process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
      const futureIso = new Date(Date.now() + 600_000).toISOString();
      await Effect.runPromise(
        writePendingExecutionEffect(
          {
            executionId: "pex_canary_a_000001",
            orgId: orgA,
            provider: "github",
            operation: "create_pr",
            args: { title: `${canaryWord} for ${personName}`, file: uploadedFilename, email: personEmail },
            argsHash: createHash("sha256").update(canaryWord).digest("hex"),
            where: null,
            riskLevel: "high",
            status: "pending",
            createdAt: new Date().toISOString(),
            expiresAt: futureIso,
            approvedAt: null,
            completedAt: null,
            consumedAt: null,
            consumedBy: null,
            lastError: null,
            idempotencyCapable: false,
            redriveClaimedAt: null,
            redriveClaimedBy: null,
          },
          orgARoot,
          orgA
        )
      );
      await Effect.runPromise(
        writePendingExecutionEffect(
          {
            executionId: "pex_survivor_b_000001",
            orgId: orgB,
            provider: "github",
            operation: "create_pr",
            args: { title: `${orgBWord} for ${orgBName}`, file: orgBFilename },
            argsHash: createHash("sha256").update(orgBWord).digest("hex"),
            where: null,
            riskLevel: "high",
            status: "pending",
            createdAt: new Date().toISOString(),
            expiresAt: futureIso,
            approvedAt: null,
            completedAt: null,
            consumedAt: null,
            consumedBy: null,
            lastError: null,
            idempotencyCapable: false,
            redriveClaimedAt: null,
            redriveClaimedBy: null,
          },
          orgBRoot,
          orgB
        )
      );

      // 2k. NATS `CLAWQL_EVENTS` stream (operational CloudEvents — no document text!)
      natsStream.publish("memory.uploaded", orgA, {
        specversion: "1.0",
        id: "evt_canary_a_1",
        source: "clawql/gateway",
        type: "clawql.memory.uploaded",
        subject: orgA,
        time: new Date().toISOString(),
        data: { orgId: orgA, uploadId: "upl_canary_a_1", sha256: pdfShaA },
      });
      natsStream.publish("memory.uploaded", orgB, {
        specversion: "1.0",
        id: "evt_survivor_b_1",
        source: "clawql/gateway",
        type: "clawql.memory.uploaded",
        subject: orgB,
        time: new Date().toISOString(),
        data: { orgId: orgB, uploadId: "upl_survivor_b_1", sha256: pdfShaB },
      });

      // 2l. Org export artifacts (`.exports/<id>.zip.enc` on disk + `Dashboard/org-exports/<id>.json` in Postgres)
      const exportA = await Effect.runPromise(
        buildOrgDataExportZipEffect({ session: sessionA, scope: "org", env })
      );
      await mkdir(join(orgARoot, ".exports"), { recursive: true });
      await writeFile(join(orgARoot, ".exports", "exp_canary_a.zip.enc"), exportA.bytes);
      await writeJsonObjectFileAtomic(
        join(orgARoot, "Dashboard", "org-exports", "exp_canary_a.json"),
        {
          id: "exp_canary_a",
          orgId: orgA,
          status: "ready",
          requestedBy: personEmail,
          artifactRelPath: ".exports/exp_canary_a.zip.enc",
        },
        { env }
      );
      const exportB = await Effect.runPromise(
        buildOrgDataExportZipEffect({ session: sessionB, scope: "org", env })
      );
      await mkdir(join(orgBRoot, ".exports"), { recursive: true });
      await writeFile(join(orgBRoot, ".exports", "exp_survivor_b.zip.enc"), exportB.bytes);
      await writeJsonObjectFileAtomic(
        join(orgBRoot, "Dashboard", "org-exports", "exp_survivor_b.json"),
        {
          id: "exp_survivor_b",
          orgId: orgB,
          status: "ready",
          requestedBy: orgBEmail,
          artifactRelPath: ".exports/exp_survivor_b.zip.enc",
        },
        { env }
      );

      // -----------------------------------------------------------------------
      // 3. Pre-deletion sanity proof: scanners actually SEE all canary needles!
      // -----------------------------------------------------------------------
      const prePgRows = await scanAllPostgresRows(bootstrapUrl);
      const prePgText = prePgRows.map((r) => `${r.table}:${r.serialized}`).join("\n");
      for (const needle of [...contentNeedles, orgA]) {
        expect(prePgText, `pre-delete Postgres must contain ${needle}`).toContain(needle);
      }
      const preDiskFiles = await scanAllDiskFiles(home);
      for (const needle of contentNeedles) {
        expect(
          preDiskFiles.some((f) => bufferContainsNeedle(f.bytes, needle)),
          `pre-delete disk must contain ${needle}`
        ).toBe(true);
      }
      expect(await vault.getStatus(`secret/data/clawql/orgs/${orgA}/connection-secrets`)).toBe(200);
      expect(await vault.getStatus(`secret/metadata/clawql/orgs/${orgA}/connection-secrets`)).toBe(200);
      expect(await vault.getStatus(`secret/data/clawql/orgs/${orgA}/audit-key`)).toBe(200);
      expect(await vault.getStatus(`secret/metadata/clawql/orgs/${orgA}/audit-key`)).toBe(200);

      // -----------------------------------------------------------------------
      // 4. Delete Org A through the REAL `runOrgAccountDeletionEffect` flow!
      //    Tracks upstream OAuth revocation calls while forwarding Vault calls.
      // -----------------------------------------------------------------------
      const oauthRevokeCalls: Array<{
        readonly url: string;
        readonly method: string;
        readonly body: string | undefined;
      }> = [];
      const trackingFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith(vault.addr)) {
          return fetch(input, init);
        }
        oauthRevokeCalls.push({
          url,
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(null, { status: 204 });
      };

      const deleted = await Effect.runPromise(
        runOrgAccountDeletionEffect({
          session: sessionA,
          accessToken,
          env,
          correlationId: "corr_t35_4_canary",
          fetchImpl: trackingFetch,
        })
      );
      expect(deleted.ok).toBe(true);
      expect(deleted.status).toBe("completed");
      expect(deleted.deletionCertificate).toBeTruthy();

      // Verify durable `"runners"` step (#1961): runner revoked + pending wipe record scheduled,
      // and the completion response STILL returns the personal computer label to the admin!
      expect(deleted.steps.runners.status).toBe("completed");
      expect(deleted.runnerRevoke.status).toBe("ok");
      expect(deleted.runnerRevoke.revoked).toBe(1);
      expect(deleted.computers).toEqual([
        { runnerId: runnerIdA, label: runnerLabelA, status: "waiting to connect" },
      ]);
      expect(deleted.offlineComputersNotifiedOnReconnect).toEqual([
        { runnerId: runnerIdA, label: runnerLabelA },
      ]);

      // Verify durable `"oauth"` step (#1961): upstream GitHub `/token` (NEVER `/grant`) revoked for Org A only
      expect(deleted.steps.oauth.status).toBe("completed");
      expect(deleted.upstreamRevocationWarnings).toEqual([]);
      expect(oauthRevokeCalls).toHaveLength(1);
      expect(oauthRevokeCalls[0]?.method).toBe("DELETE");
      expect(oauthRevokeCalls[0]?.url).toBe(
        `https://api.github.com/applications/${oauthClientId}/token`
      );
      expect(oauthRevokeCalls[0]?.url).not.toContain("/grant");
      expect(JSON.parse(oauthRevokeCalls[0]?.body ?? "{}")).toEqual({
        access_token: oauthAccessTokenA,
      });

      expect(deleted.registryCoverage.executedStoreIds).toContain("state.org.runners");
      expect(deleted.registryCoverage.executedStoreIds).toContain("runner.customer_computer_files");
      expect(deleted.registryCoverage.executedStoreIds).toContain("state.sys.runner_pending_org_wipe");
      expect(deleted.registryCoverage.executedStoreIds).toContain("ext.oauth_providers");
      expect(deleted.registryCoverage.executedStoreIds).toContain("pg.pending_executions");
      expect(deleted.registryCoverage.executedStoreIds).toContain("vault.hashicorp_audit_key");
      expect(deleted.registryCoverage.executedStoreIds).toContain("vault.hashicorp_connection_secrets");

      // -----------------------------------------------------------------------
      // 5. LAYER 1: Exhaustively scan EVERY table and EVERY row in Postgres!
      // -----------------------------------------------------------------------
      const postPgRows = await scanAllPostgresRows(bootstrapUrl);
      const approvedKeptTables = getApprovedKeptOrgDeletePostgresTables();

      const contentViolations: string[] = [];
      const orgIdViolations: string[] = [];

      for (const entry of postPgRows) {
        for (const needle of contentNeedles) {
          if (containsNeedleCaseInsensitive(entry.serialized, needle)) {
            contentViolations.push(`${entry.table} leaked "${needle}": ${entry.serialized.slice(0, 200)}`);
          }
        }

        if (containsNeedleCaseInsensitive(entry.serialized, orgA)) {
          if (approvedKeptTables.has(entry.table)) {
            continue;
          }
          if (
            entry.table === "clawql_state" &&
            entry.row.org_id === null &&
            typeof entry.row.path === "string" &&
            isOrgIdAllowedInStatePathAfterOrgDelete(entry.row.path)
          ) {
            continue;
          }
          orgIdViolations.push(
            `${entry.table} (path=${String(entry.row.path ?? "-")}, org_id=${String(entry.row.org_id ?? "-")}) leaked orgId ${orgA}`
          );
        }
      }

      expect(
        contentViolations,
        `Post-delete Postgres leaked canary word/name/email/filename:\n${contentViolations.join("\n")}`
      ).toEqual([]);
      expect(
        orgIdViolations,
        `Post-delete Postgres leaked orgId ${orgA} in unapproved table/path:\n${orgIdViolations.join("\n")}`
      ).toEqual([]);

      // Confirm Org A rows in deletable dedicated tables are strictly 0
      expect(
        postPgRows.filter((r) => r.table === "clawql_document_jobs" && r.row.org_id === orgA)
      ).toEqual([]);
      expect(
        postPgRows.filter((r) => r.table === "clawql_document_staging" && r.row.org_id === orgA)
      ).toEqual([]);
      expect(
        postPgRows.filter((r) => r.table === "clawql_preview_frames" && r.row.org_id === orgA)
      ).toEqual([]);
      expect(
        postPgRows.filter((r) => r.table === "pending_executions" && r.row.org_id === orgA)
      ).toEqual([]);
      expect(
        postPgRows.filter((r) => r.table === "clawql_state" && r.row.org_id === orgA)
      ).toEqual([]);

      // Confirm pending runner wipe record (`Dashboard/runner-pending-org-wipe/<runnerIdA>.json`)
      // exists under the approved 12m-TTL registry entry with ZERO customer canary/name/email/filename!
      const pendingWipeEntry = getCompanyDataStoreEntry("state.sys.runner_pending_org_wipe");
      expect(pendingWipeEntry?.retention).toBe("12m_ttl");
      expect(pendingWipeEntry?.onOrgDelete).toBe("send_runner_command");
      expect(pendingWipeEntry?.containsDocText).toBe(false);
      expect(pendingWipeEntry?.containsPersonalOrDocText).toBe(false);
      const pendingWipeRows = postPgRows.filter(
        (r) =>
          r.table === "clawql_state" &&
          r.row.org_id === null &&
          r.row.path === `Dashboard/runner-pending-org-wipe/${runnerIdA}.json`
      );
      expect(pendingWipeRows).toHaveLength(1);
      const pendingWipeBody = pendingWipeRows[0]?.row.body as {
        readonly commandId?: string;
        readonly orgId?: string;
        readonly expiresAt?: string;
        readonly envelope?: { readonly event?: { readonly type?: string } };
      };
      expect(pendingWipeBody?.orgId).toBe(orgA);
      expect(pendingWipeBody?.commandId).toMatch(/^cmd_wipe_/);
      expect(pendingWipeBody?.envelope?.event?.type).toBe("org.purge_local");
      expect("label" in (pendingWipeBody ?? {})).toBe(false);
      expect(Date.parse(pendingWipeBody?.expiresAt ?? "")).toBeGreaterThan(
        Date.now() + 300 * 86_400_000
      );
      for (const needle of [...contentNeedles, runnerLabelA, legacyLabel]) {
        expect(containsNeedleCaseInsensitive(pendingWipeRows[0]!.serialized, needle)).toBe(false);
      }

      // Confirm already-saved legacy pending wipe record ALSO had `label` stripped!
      const legacyPendingWipeRows = postPgRows.filter(
        (r) =>
          r.table === "clawql_state" &&
          r.row.org_id === null &&
          r.row.path === `Dashboard/runner-pending-org-wipe/${legacyRunnerId}.json`
      );
      expect(legacyPendingWipeRows).toHaveLength(1);
      expect("label" in ((legacyPendingWipeRows[0]?.row.body as Record<string, unknown>) ?? {})).toBe(
        false
      );
      expect(containsNeedleCaseInsensitive(legacyPendingWipeRows[0]!.serialized, legacyLabel)).toBe(
        false
      );

      // Confirm `Auth/account-deletion-jobs.json` stripped `label` from BOTH the newly completed
      // Org A job AND the pre-existing legacy completed job!
      const deletionJobsRow = postPgRows.find(
        (r) =>
          r.table === "clawql_state" &&
          r.row.org_id === null &&
          r.row.path === "Auth/account-deletion-jobs.json"
      );
      expect(deletionJobsRow).toBeDefined();
      expect(containsNeedleCaseInsensitive(deletionJobsRow!.serialized, runnerLabelA)).toBe(false);
      expect(containsNeedleCaseInsensitive(deletionJobsRow!.serialized, legacyLabel)).toBe(false);
      const savedJobs = ((deletionJobsRow?.row.body as { jobs?: unknown[] })?.jobs ?? []) as Array<{
        readonly status?: string;
        readonly steps?: {
          readonly runners?: {
            readonly scheduledComputers?: ReadonlyArray<Record<string, unknown>>;
          };
        };
      }>;
      expect(savedJobs.length).toBeGreaterThanOrEqual(2);
      for (const savedJob of savedJobs) {
        expect(savedJob.status).toBe("completed");
        for (const comp of savedJob.steps?.runners?.scheduledComputers ?? []) {
          expect("label" in comp).toBe(false);
        }
      }

      // Confirm `clawql_audit_chain` rows for Org A are encrypted & unreadable, and hash chain STILL VERIFIES!
      const rawAuditA = await Effect.runPromise(
        loadRawManagedAuditChainRecordsEffect({ orgId: orgA, env })
      );
      expect(rawAuditA.length).toBeGreaterThanOrEqual(2);
      expect(rawAuditA.at(-1)?.action).toBe("org.delete_complete");
      const loadedAuditA = await Effect.runPromise(
        loadManagedAuditChainRecordsEffect({ orgId: orgA, env })
      );
      expect(loadedAuditA.every((r) => r.cryptoShredded === true)).toBe(true);
      const verifiedAuditA = await Effect.runPromise(
        verifyManagedAuditChainEffect({ orgId: orgA, env })
      );
      expect(verifiedAuditA.status).toBe("verified");
      expect(verifiedAuditA.entries).toBe(rawAuditA.length);
      const appendOnlyCheck = await Effect.runPromise(
        verifyPostgresAuditChainAppendOnlyInvariantsEffect(env)
      );
      expect(appendOnlyCheck.ok).toBe(true);

      // Confirm payments WORM audit (`Payments/audit.jsonl`) recorded opaque ACCOUNT_DELETED with ZERO orgA/PII,
      // and the full append-only ledger holds ZERO canary word, name, email, or filename!
      const paymentsAuditPath = join(home, "Payments", "audit.jsonl");
      const paymentsAuditText = await readFile(paymentsAuditPath, "utf8");
      const accountDeletedLines = paymentsAuditText
        .split("\n")
        .filter((line) => line.includes("ACCOUNT_DELETED"));
      expect(accountDeletedLines.length).toBeGreaterThanOrEqual(1);
      for (const line of accountDeletedLines) {
        expect(containsNeedleCaseInsensitive(line, orgA)).toBe(false);
      }
      for (const needle of contentNeedles) {
        expect(containsNeedleCaseInsensitive(paymentsAuditText, needle)).toBe(false);
      }

      // -----------------------------------------------------------------------
      // 6. LAYER 2: Exhaustively scan EVERY file on disk under `$CLAWQL_HOME`!
      // -----------------------------------------------------------------------
      expect(await pathExists(orgARoot)).toBe(false);
      const postDiskFiles = await scanAllDiskFiles(home);
      const diskContentViolations: string[] = [];
      const diskOrgIdViolations: string[] = [];
      for (const file of postDiskFiles) {
        for (const needle of contentNeedles) {
          if (bufferContainsNeedle(file.bytes, needle)) {
            diskContentViolations.push(`${file.relPath} leaked "${needle}"`);
          }
        }
        if (
          bufferContainsNeedle(file.bytes, orgA) &&
          !isOrgIdAllowedInStatePathAfterOrgDelete(file.relPath)
        ) {
          diskOrgIdViolations.push(`${file.relPath} leaked orgId ${orgA}`);
        }
      }
      expect(diskContentViolations).toEqual([]);
      expect(diskOrgIdViolations).toEqual([]);

      // -----------------------------------------------------------------------
      // 7. LAYER 3: HashiCorp Vault — ALL 4 endpoints for Org A MUST return 404!
      // -----------------------------------------------------------------------
      expect(await vault.getStatus(`secret/data/clawql/orgs/${orgA}/connection-secrets`)).toBe(404);
      expect(await vault.getStatus(`secret/metadata/clawql/orgs/${orgA}/connection-secrets`)).toBe(404);
      expect(await vault.getStatus(`secret/data/clawql/orgs/${orgA}/audit-key`)).toBe(404);
      expect(await vault.getStatus(`secret/metadata/clawql/orgs/${orgA}/audit-key`)).toBe(404);

      // -----------------------------------------------------------------------
      // 8. LAYER 4: NATS `CLAWQL_EVENTS` stream verification!
      // -----------------------------------------------------------------------
      const natsEntry = getCompanyDataStoreEntry("nats.clawql_events");
      expect(natsEntry?.onOrgDelete).toBe("kept_with_disclosure");
      expect(natsEntry?.retention).toBe("7d_nats_stream");
      expect(natsEntry?.containsDocText).toBe(false);
      expect(
        deleted.registryCoverage.keptDisclosureItems.some((item) => item.id === "nats.clawql_events")
      ).toBe(true);
      expect(natsStream.maxAgeNs).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1_000_000_000);

      for (const msg of natsStream.listMessages()) {
        for (const needle of contentNeedles) {
          expect(
            containsNeedleCaseInsensitive(msg.payload, needle),
            `CLAWQL_EVENTS message ${msg.seq} must never contain ${needle}`
          ).toBe(false);
        }
      }

      // The filters the deletion job uses remove every Org A event and keep Org B's.
      const purge = await Effect.runPromise(
        purgeNatsOrgEventsBestEffortEffect({
          orgId: orgA,
          requestPurge: async (_subject, { filter }) => ({
            success: true,
            purged: natsStream.purgeByFilter(filter),
          }),
        })
      );
      expect(purge).toMatchObject({ status: "purged", purgedCount: 1 });
      const remainingNats = natsStream.listMessages();
      expect(remainingNats.some((m) => m.subject.includes(orgA) || m.payload.includes(orgA))).toBe(
        false
      );
      expect(remainingNats.some((m) => m.subject === `clawql.events.memory.uploaded.${orgB}`)).toBe(
        true
      );

      // -----------------------------------------------------------------------
      // 9. SURVIVING ORG B MUST BE 100% INTACT ACROSS POSTGRES, DISK, VAULT, NATS!
      // -----------------------------------------------------------------------
      const postPgText = postPgRows.map((r) => `${r.table}:${r.serialized}`).join("\n");
      expect(postPgText).toContain(orgB);
      expect(postPgText).toContain(orgBWord);
      expect(postPgText).toContain(orgBFilename);
      expect(
        postPgRows.filter((r) => r.table === "clawql_document_jobs" && r.row.org_id === orgB).length
      ).toBe(1);
      expect(
        postPgRows.filter((r) => r.table === "clawql_document_staging" && r.row.org_id === orgB).length
      ).toBe(1);
      expect(
        postPgRows.filter((r) => r.table === "clawql_preview_frames" && r.row.org_id === orgB).length
      ).toBe(1);
      expect(
        postPgRows.filter((r) => r.table === "pending_executions" && r.row.org_id === orgB).length
      ).toBe(1);
      expect(
        postPgRows.filter((r) => r.table === "clawql_state" && r.row.org_id === orgB).length
      ).toBeGreaterThanOrEqual(4);

      // Org B's deleted-note records survive. Org A's are gone, covered by the scans above.
      const tombstonesB = await Effect.runPromise(
        readErasureTombstoneRecordsEffect(orgBRoot, env)
      );
      expect(tombstonesB.entries.map((entry) => entry.path)).toEqual([
        `Memory/deleted-${orgBWord}.md`,
      ]);
      const deniedB = await Effect.runPromise(readErasureDenyRecordsEffect(orgBRoot, env));
      expect(deniedB.entries).toHaveLength(1);
      expect(deleted.registryCoverage.executedStoreIds).toContain(
        "state.org.vault_erasure_and_sync_plumbing"
      );

      // Org B API key still active
      const activeKeysB = await Effect.runPromise(keyStoreB.listActive({ orgId: orgB }));
      expect(activeKeysB.some((k) => k.id === keyB.record.id)).toBe(true);

      // Org B disk files intact
      expect(await pathExists(join(orgBRoot, "Memory", "survivor.md"))).toBe(true);
      expect(await pathExists(join(orgBRoot, "Documents", `${pdfShaB}.pdf`))).toBe(true);
      expect(await pathExists(join(orgBRoot, ".exports", "exp_survivor_b.zip.enc"))).toBe(true);

      // Org B Vault secrets & audit key intact (HTTP 200) and Org B audit chain decrypts cleanly!
      expect(await vault.getStatus(`secret/data/clawql/orgs/${orgB}/connection-secrets`)).toBe(200);
      expect(await vault.getStatus(`secret/data/clawql/orgs/${orgB}/audit-key`)).toBe(200);
      const secretsB = await Effect.runPromise(readHashicorpConnectionSecretsEffect(orgB, env));
      const decryptedOAuthB = decryptConnectionSecret(secretsB.secrets.acc_survivor_b ?? "", env, {
        orgId: orgB,
        accountId: "acc_survivor_b",
      });
      expect(JSON.parse(decryptedOAuthB)).toEqual({
        kind: "oauth_token",
        token: { accessToken: oauthAccessTokenB },
      });
      const auditB = await Effect.runPromise(
        loadManagedAuditChainRecordsEffect({ orgId: orgB, env })
      );
      expect(auditB.length).toBeGreaterThanOrEqual(1);
      expect(auditB.every((r) => r.cryptoShredded !== true)).toBe(true);
      expect(auditB.some((r) => r.outcome.includes(orgBWord))).toBe(true);
      const verifiedAuditB = await Effect.runPromise(
        verifyManagedAuditChainEffect({ orgId: orgB, env })
      );
      expect(verifiedAuditB.status).toBe("verified");
    } finally {
      await Effect.runPromise(pgWormLocal.close().pipe(Effect.catch(() => Effect.void)));
      await cleanupAuxiliaryTables(adminUrl).catch(() => undefined);
      await vault.close();
      await rm(home, { recursive: true, force: true });
      await rm(oobDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("sole-owner AccountDeletionService.deleteAccount wipes even Auth/identities.json so the owner's own name and email have ZERO traces in Postgres or disk", async () => {
    const vault = await startVaultKv2Server();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-4-sole-home-"));
    const oobDir = await mkdtemp(join(tmpdir(), "clawql-t35-4-sole-oob-"));
    const tombstonesPath = join(oobDir, "erasure-tombstones.json");
    const adminUrl = process.env.CLAWQL_STATE_DATABASE_ADMIN_URL!;
    const bootstrapUrl = process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL ?? defaultBootstrapDbUrl;

    const soleOrgId = "org_t35_sole_owner";
    const soleName = "Sole Owner Canary";
    const soleEmail = "sole.owner.canary@sole-canary.example";
    const soleWord = "SOLE_CANARY_WORD_T35_8811AA";

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_STATE_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: "d".repeat(64),
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      CLAWQL_STATE_DATABASE_URL: dbUrl!,
      CLAWQL_STATE_SYSTEM_DATABASE_URL: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL!,
      CLAWQL_STATE_DATABASE_ADMIN_URL: adminUrl,
      CLAWQL_PENDING_DATABASE_URL: adminUrl,
      CLAWQL_PAYMENTS_AUDIT_STORE: "jsonl",
      CLAWQL_PAYMENTS_AUDIT_FSYNC: "0",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };

    try {
      await cleanupAuxiliaryTables(adminUrl);
      await truncateStateTableForTests(env);

      const user = await runPaymentsEffect(
        Effect.gen(function* () {
          const ids = yield* IdentityStoreService;
          const created = yield* ids.getOrCreateFromLinkedIdentity({
            provider: "google",
            subject: "sub_t35_sole_owner",
            email: soleEmail,
            displayName: soleName,
          });
          const prov = yield* ProvisionOrgService;
          yield* prov.provisionOrg({
            orgName: `Sole Co (${soleWord})`,
            orgId: soleOrgId,
            ownerEmail: soleEmail,
            planId: "internal",
            createdVia: "self_serve",
            billingMode: "credits_only",
            ownerMemberTenantId: created.userId,
            clawqlUserId: created.userId,
          });
          return created;
        }),
        env
      );

      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_sole_1",
            orgId: soleOrgId,
            time: "13:00:00",
            actor: `${soleName} <${soleEmail}>`,
            action: "settings.update",
            outcome: `Updated org with ${soleWord}`,
            tone: "ok",
          },
        })
      );

      const deleted = await runPaymentsEffect(
        Effect.gen(function* () {
          const svc = yield* AccountDeletionService;
          return yield* svc.deleteAccount({ clawqlUserId: user.userId, env });
        }),
        env
      );
      expect(deleted.status).toBe("completed");
      expect(deleted.wormWritten).toBe(true);

      const postPgRows = await scanAllPostgresRows(bootstrapUrl);
      for (const row of postPgRows) {
        for (const needle of [soleName, soleEmail, soleWord]) {
          expect(
            containsNeedleCaseInsensitive(row.serialized, needle),
            `${row.table} must not contain ${needle}`
          ).toBe(false);
        }
      }
      const postDiskFiles = await scanAllDiskFiles(home);
      for (const file of postDiskFiles) {
        for (const needle of [soleName, soleEmail, soleWord]) {
          expect(bufferContainsNeedle(file.bytes, needle)).toBe(false);
        }
      }
      expect(await vault.getStatus(`secret/data/clawql/orgs/${soleOrgId}/audit-key`)).toBe(404);
      expect(await vault.getStatus(`secret/metadata/clawql/orgs/${soleOrgId}/audit-key`)).toBe(404);
      expect(
        (await Effect.runPromise(verifyManagedAuditChainEffect({ orgId: soleOrgId, env }))).status
      ).toBe("verified");
    } finally {
      await cleanupAuxiliaryTables(adminUrl).catch(() => undefined);
      await vault.close();
      await rm(home, { recursive: true, force: true });
      await rm(oobDir, { recursive: true, force: true });
    }
  }, 60_000);
});
