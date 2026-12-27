/**
 * T35-5 LIVE Postgres 16 Integration Tests.
 *
 * Runs against REAL Postgres 16 (`CLAWQL_STATE_DATABASE_URL`,
 * `CLAWQL_STATE_SYSTEM_DATABASE_URL`, `CLAWQL_STATE_DATABASE_ADMIN_URL`) and
 * Vault KV v2 to prove ALL 7 required tests end-to-end on the real append-only
 * `clawql_audit_chain` table (RLS + BEFORE UPDATE / BEFORE DELETE triggers!).
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireStatePostgresTestLock,
  applyBackupErasureTombstonesEffect,
  bootstrapStateSchemaAsAdmin,
  createConsoleAuditEncryptedEntriesChecker,
  decryptAuditDetails,
  getOrCreateOrgAuditKeyEffect,
  readOrgAuditKeyEffect,
  releaseStatePostgresTestLock,
  resetOrgAuditKeyCacheForTests,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
  verifyPostgresAuditChainAppendOnlyInvariantsEffect,
} from "clawql-core";
import {
  createWORMAuditTrailEffect,
  MemoryBackend,
  PostgresBackend,
  registerWormCryptoAlertHook,
  resetWormOrgCryptoCacheForTests,
  type WormCryptoCriticalAlert,
} from "clawql-audit";
import { IdentityStoreService } from "clawql-auth";
import {
  AccountDeletionService,
  ProvisionOrgService,
} from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { Effect } from "effect";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  appendManagedAuditChainEntryEffect,
  isEncryptedAuditChainRecord,
  loadManagedAuditChainRecordsEffect,
  loadRawManagedAuditChainRecordsEffect,
  registerAuditCryptoAlertHook,
  verifyManagedAuditChainEffect,
  type AuditCryptoCriticalAlert,
} from "@/lib/managed/live/audit-chain";
import { uploadManagedMemoryFileEffect } from "@/lib/managed/live/memory-upload";
import type { ManagedSession } from "@/lib/managed/session";

const dbUrl = stateDatabaseUrl();
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
const defaultAdminDbUrl =
  "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";

type VaultRecord = { version: number; data: Record<string, unknown> };

async function startVaultKv2() {
  const token = "pg-t35-5-vault-token";
  const secrets = new Map<string, VaultRecord>();
  const createCounts = new Map<string, number>();
  let casConflicts = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers["x-vault-token"] !== token) {
      res.writeHead(403);
      res.end();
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
        res.end(JSON.stringify(rec ? { data: { current_version: rec.version } } : { errors: [] }));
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
            casConflicts += 1;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ errors: ["check-and-set parameter did not match"] }));
            return;
          }
          const nextVer = currentVer + 1;
          secrets.set(k, { version: nextVer, data: body.data ?? {} });
          createCounts.set(k, (createCounts.get(k) ?? 0) + 1);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { version: nextVer } }));
        });
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no vault port");
  return {
    addr: `http://127.0.0.1:${address.port}`,
    token,
    getCasConflicts: () => casConflicts,
    getCreateCount: (k: string) => createCounts.get(k) ?? 0,
    hasKey: (k: string) => secrets.has(k),
    deleteKey: (k: string) => secrets.delete(k),
    snapshot: () =>
      new Map([...secrets.entries()].map(([k, v]) => [k, { version: v.version, data: { ...v.data } }])),
    restore: (snap: Map<string, VaultRecord>) => {
      secrets.clear();
      for (const [k, v] of snap.entries()) {
        secrets.set(k, { version: v.version, data: { ...v.data } });
      }
    },
    close: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
  };
}

async function scanAllDiskText(root: string): Promise<string> {
  const parts: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (e.isFile()) parts.push(await readFile(abs, "utf8").catch(() => ""));
    }
  };
  await walk(root);
  return parts.join("\n");
}

async function dumpEntirePostgresDatabase(adminUrl: string): Promise<string> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const tables = await client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    const chunks: string[] = [];
    for (const row of tables.rows) {
      const data = await client.query(`SELECT row_to_json(t) AS r FROM public."${row.tablename}" t`);
      for (const r of data.rows) {
        chunks.push(`${row.tablename}:${JSON.stringify(r.r)}`);
      }
    }
    return chunks.join("\n");
  } finally {
    await client.end();
  }
}

describe.skipIf(!dbUrl)("T35-5 LIVE Postgres 16 crypto-shredded append-only audit log", () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of [
      "CLAWQL_STATE_DATABASE_URL",
      "CLAWQL_STATE_SYSTEM_DATABASE_URL",
      "CLAWQL_STATE_DATABASE_ADMIN_URL",
    ]) {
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
  }, 60_000);

  afterEach(() => {
    resetOrgAuditKeyCacheForTests();
    resetWormOrgCryptoCacheForTests();
  });

  afterAll(async () => {
    await truncateStateTableForTests(process.env).catch(() => undefined);
    await resetStatePostgresPoolForTests();
    await releaseStatePostgresTestLock();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("LIVE PG16: full org deletion leaves ZERO readable name/email/filename across ALL Postgres tables & disk while append-only triggers & hash chain stay 100% verified, and post-restore replay re-destroys key", async () => {
    const vault = await startVaultKv2();
    const home = await mkdtemp(join(tmpdir(), "clawql-pg-t35-5-"));
    const tombstonesPath = join(
      await mkdtemp(join(tmpdir(), "clawql-pg-t35-5-oob-")),
      "tombstones.json"
    );
    const orgId = "org_pg_crypto_delete";
    const personName = "Hector Salazar";
    const personEmail = "hector.salazar@pgshred.example";
    const filename = "Board-Audit-Confidential-2026.txt";

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_STATE_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };

    try {
      const user = await runPaymentsEffect(
        Effect.gen(function* () {
          const ids = yield* IdentityStoreService;
          const created = yield* ids.getOrCreateFromLinkedIdentity({
            provider: "google",
            subject: "sub_hector_pg",
            email: personEmail,
            displayName: personName,
          });
          const prov = yield* ProvisionOrgService;
          yield* prov.provisionOrg({
            orgName: "PG Shred Co",
            orgId,
            ownerEmail: personEmail,
            planId: "internal",
            createdVia: "self_serve",
            billingMode: "credits_only",
            ownerMemberTenantId: created.userId,
            clawqlUserId: created.userId,
          });
          return created;
        }),
        { ...env, CLAWQL_CREDITS_ENABLED: "1" }
      );
      const session: ManagedSession = {
        userId: user.userId,
        email: personEmail,
        displayName: personName,
        role: "Billing admin",
        orgId,
        orgName: "PG Shred Co",
        accessToken: `hdr.${Buffer.from(JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) })).toString("base64url")}.sig`,
        mode: "supabase",
      };

      await Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename,
          contentType: "text/plain",
          bytes: Buffer.from(`Secret file for ${personName}\n`, "utf8"),
          env,
        })
      );
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_pg_1",
            orgId,
            time: "16:00:00",
            actor: `${personName} <${personEmail}>`,
            action: "agent_chat.open_pr",
            outcome: `PR opened for ${filename}`,
            tone: "ok",
          },
        })
      );

      // Snapshot Vault before deletion (for post-restore replay test!).
      const vaultBackup = vault.snapshot();

      // Delete account + sole-owner org so identity is also wiped!
      const deleted = await runPaymentsEffect(
        Effect.gen(function* () {
          const svc = yield* AccountDeletionService;
          return yield* svc.deleteAccount({ clawqlUserId: user.userId, env });
        }),
        env
      );
      expect(deleted.status).toBe("completed");
      expect(deleted.wormWritten).toBe(true);

      // 1. Search the ENTIRE Postgres database AND disk for name, email, filename -> NOTHING found!
      const fullDbDump = await dumpEntirePostgresDatabase(process.env.CLAWQL_STATE_DATABASE_ADMIN_URL!);
      const fullDiskDump = await scanAllDiskText(home);
      for (const needle of [personName, personEmail, filename]) {
        expect(fullDbDump).not.toContain(needle);
        expect(fullDiskDump).not.toContain(needle);
      }

      // 2. Append-only triggers & RLS on clawql_audit_chain remain 100% intact!
      const invariants = await Effect.runPromise(
        verifyPostgresAuditChainAppendOnlyInvariantsEffect(env)
      );
      expect(invariants.ok).toBe(true);

      // Attempt DELETE on clawql_audit_chain as admin -> MUST be blocked by trigger!
      const delClient = new pg.Client({
        connectionString: process.env.CLAWQL_STATE_DATABASE_ADMIN_URL!,
      });
      await delClient.connect();
      try {
        await expect(
          delClient.query(`DELETE FROM clawql_audit_chain WHERE org_id = $1`, [orgId])
        ).rejects.toThrow(/append-only/i);
      } finally {
        await delClient.end();
      }

      // 3. Final row is `org.delete_complete`, hash chain STILL verifies after key destruction!
      const rawRows = await Effect.runPromise(loadRawManagedAuditChainRecordsEffect({ orgId, env }));
      expect(rawRows.length).toBeGreaterThanOrEqual(3);
      expect(rawRows.at(-1)?.action).toBe("org.delete_complete");
      const verifyAfterDestroy = await Effect.runPromise(
        verifyManagedAuditChainEffect({ orgId, env })
      );
      expect(verifyAfterDestroy.status).toBe("verified");
      expect(verifyAfterDestroy.entries).toBe(rawRows.length);

      // 4. Late audit write from a second server AFTER org deletion MUST FAIL and Vault STILL has NO key (404)!
      resetOrgAuditKeyCacheForTests();
      await expect(
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_pg_late_after_del",
              orgId,
              time: "16:10:00",
              actor: "late@pgshred.example",
              action: "settings.update",
              outcome: "Late write after deletion",
              tone: "ok",
            },
          })
        )
      ).rejects.toThrow(/deleted organization/i);
      expect(vault.hasKey(`clawql/orgs/${orgId}/audit-key`)).toBe(false);

      // 5. Simulate restoring Vault backup + running post-restore erasure replay!
      vault.restore(vaultBackup);
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, env))).not.toBeNull();
      const replay = await Effect.runPromise(
        applyBackupErasureTombstonesEffect({ tombstonesPath, targetHome: home, env })
      );
      expect(replay.vaultAuditKeysDestroyed).toContain(orgId);
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, env))).toBeNull();
      const rowsPostRestore = await Effect.runPromise(
        loadManagedAuditChainRecordsEffect({ orgId, env })
      );
      expect(rowsPostRestore.every((r) => r.cryptoShredded === true)).toBe(true);
      expect((await Effect.runPromise(verifyManagedAuditChainEffect({ orgId, env }))).status).toBe(
        "verified"
      );
    } finally {
      await vault.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("LIVE PG16: two concurrent servers write first audit entry -> one Vault key (cas:0) and one strictly linear verified Postgres chain, with cross-company isolation", async () => {
    const vault = await startVaultKv2();
    const home = await mkdtemp(join(tmpdir(), "clawql-pg-t35-5-race-"));
    const orgA = "org_pg_race_a";
    const orgB = "org_pg_race_b";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_STATE_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };

    try {
      const results = await Promise.all([
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_pg_srv_1",
              orgId: orgA,
              time: "17:00:00",
              actor: "srv1@alpha.example",
              action: "settings.update",
              outcome: "First concurrent write 1",
              tone: "ok",
            },
          })
        ),
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_pg_srv_2",
              orgId: orgA,
              time: "17:00:01",
              actor: "srv2@alpha.example",
              action: "settings.update",
              outcome: "First concurrent write 2",
              tone: "ok",
            },
          })
        ),
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_pg_orgb_1",
              orgId: orgB,
              time: "17:00:02",
              actor: "bob@beta.example",
              action: "settings.update",
              outcome: "Org B secret",
              tone: "ok",
            },
          })
        ),
      ]);

      expect(new Set([results[0]!.seq, results[1]!.seq])).toEqual(new Set([1, 2]));
      expect(vault.getCreateCount(`clawql/orgs/${orgA}/audit-key`)).toBe(1);

      const verifiedA = await Effect.runPromise(
        verifyManagedAuditChainEffect({ orgId: orgA, env })
      );
      expect(verifiedA.status).toBe("verified");
      expect(verifiedA.entries).toBe(2);

      // Cross-company isolation: Org A key cannot decrypt Org B row!
      const keyA = await Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgA, env));
      const rawB = (await Effect.runPromise(loadRawManagedAuditChainRecordsEffect({ orgId: orgB, env })))[0]!;
      expect(isEncryptedAuditChainRecord(rawB)).toBe(true);
      if (isEncryptedAuditChainRecord(rawB)) {
        expect(() =>
          decryptAuditDetails(rawB.encryptedDetails, keyA, {
            entryId: rawB.entryId,
            orgId: orgB,
            seq: rawB.seq,
            action: rawB.action,
          })
        ).toThrow();
      }

      // Item 3 on live Postgres 16: if Vault key disappears (404) for an active org with existing
      // encrypted Postgres rows, writing a new entry NEVER creates a replacement key and emits critical alert.
      const alerts: AuditCryptoCriticalAlert[] = [];
      const unregister = registerAuditCryptoAlertHook((a) => alerts.push(a));
      try {
        vault.deleteKey(`clawql/orgs/${orgA}/audit-key`);
        resetOrgAuditKeyCacheForTests();
        await expect(
          Effect.runPromise(
            appendManagedAuditChainEntryEffect({
              env,
              entry: {
                id: "aud_pg_orphan_must_fail",
                orgId: orgA,
                time: "17:05:00",
                actor: "srv1@alpha.example",
                action: "settings.update",
                outcome: "Must fail rather than orphan existing PG rows",
                tone: "ok",
              },
            })
          )
        ).rejects.toThrow(/already has encrypted audit entries/i);
        expect(vault.getCreateCount(`clawql/orgs/${orgA}/audit-key`)).toBe(1);
        expect(vault.hasKey(`clawql/orgs/${orgA}/audit-key`)).toBe(false);
        expect(
          alerts.some(
            (a) =>
              a.level === "critical" &&
              a.event === "audit_key_missing_with_existing_encrypted_entries" &&
              a.orgId === orgA
          )
        ).toBe(true);
      } finally {
        unregister();
      }
    } finally {
      await vault.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("LIVE PG16: cross-store lost-key guard works in BOTH directions (console->WORM and WORM->console), fails closed unwired in hosted mode, and fails closed on DB error", async () => {
    const vault = await startVaultKv2();
    const home = await mkdtemp(join(tmpdir(), "clawql-pg-t35-5-xstore-"));
    const adminUrl = process.env.CLAWQL_STATE_DATABASE_ADMIN_URL!;
    const orgDirA = "org_pg_xstore_dir_a";
    const orgDirB = "org_pg_xstore_dir_b";
    const orgErr = "org_pg_xstore_err";

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_STATE_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_WORM_POSTGRES_URL: adminUrl,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };

    const pgWormLocal = new PostgresBackend({ connectionString: adminUrl });
    const cleanWormTable = async () => {
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      try {
        await c.query(`DROP TABLE IF EXISTS worm_outbox, worm_merkle_roots, worm_entries CASCADE`);
      } finally {
        await c.end();
      }
    };

    try {
      await cleanWormTable();

      // 0. Hosted-mode unwired guard: creating a trail without hasExistingEncryptedEntries FAILS CLOSED!
      await expect(
        Effect.runPromise(
          createWORMAuditTrailEffect({
            local: pgWormLocal,
            remote: new MemoryBackend(),
            reconcileIntervalMs: 0,
            writeDialectFixedOnBoot: false,
            orgCrypto: { enabled: true, env },
          })
        )
      ).rejects.toThrow(/hasExistingEncryptedEntries/i);

      // Wire the real cross-store console checker into the Postgres WORM trail.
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

      // === DIRECTION A ===
      // Org has encrypted console `clawql_audit_chain` entries ONLY (0 WORM entries).
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_pg_dir_a_1",
            orgId: orgDirA,
            time: "18:00:00",
            actor: "alice@dir-a.example",
            action: "settings.update",
            outcome: "Console-only encrypted entry",
            tone: "ok",
          },
        })
      );
      expect(vault.hasKey(`clawql/orgs/${orgDirA}/audit-key`)).toBe(true);

      // Remove Vault key (404) without a deletion record!
      vault.deleteKey(`clawql/orgs/${orgDirA}/audit-key`);
      resetOrgAuditKeyCacheForTests();
      resetWormOrgCryptoCacheForTests();

      const wormAlerts: WormCryptoCriticalAlert[] = [];
      const unregWorm = registerWormCryptoAlertHook((a) => wormAlerts.push(a));
      try {
        await expect(
          Effect.runPromise(
            wormTrail.append({
              type: "AGENT_ACTION",
              timestamp: new Date().toISOString(),
              sessionId: "sess_pg_dir_a",
              metadata: {
                orgId: orgDirA,
                actor: "gateway@dir-a.example",
                detail: "WORM write MUST be refused when console entries already exist",
              },
            })
          )
        ).rejects.toThrow(/already has encrypted WORM entries/i);

        // Vault MUST STILL have NO key (404) and critical alerts MUST be emitted!
        expect(vault.hasKey(`clawql/orgs/${orgDirA}/audit-key`)).toBe(false);
        expect(
          wormAlerts.some(
            (a) =>
              a.level === "critical" &&
              a.event === "audit_key_missing_with_existing_encrypted_entries" &&
              a.orgId === orgDirA
          )
        ).toBe(true);
        expect(
          wormAlerts.some(
            (a) =>
              a.level === "critical" &&
              a.event === "vault_key_destroyed_without_deletion_record" &&
              a.orgId === orgDirA
          )
        ).toBe(true);
      } finally {
        unregWorm();
      }

      // === DIRECTION B ===
      // Org has encrypted WORM entries in Postgres `worm_entries` ONLY (0 console `clawql_audit_chain` entries).
      await Effect.runPromise(
        wormTrail.append({
          type: "AGENT_ACTION",
          timestamp: new Date().toISOString(),
          sessionId: "sess_pg_dir_b",
          metadata: {
            orgId: orgDirB,
            actor: "bob@dir-b.example",
            detail: "WORM-only encrypted entry",
          },
        })
      );
      expect(vault.hasKey(`clawql/orgs/${orgDirB}/audit-key`)).toBe(true);
      expect(
        (await Effect.runPromise(loadRawManagedAuditChainRecordsEffect({ orgId: orgDirB, env })))
          .length
      ).toBe(0);

      // Remove Vault key (404) without a deletion record!
      vault.deleteKey(`clawql/orgs/${orgDirB}/audit-key`);
      resetOrgAuditKeyCacheForTests();
      resetWormOrgCryptoCacheForTests();

      const coreAlerts: AuditCryptoCriticalAlert[] = [];
      const unregCore = registerAuditCryptoAlertHook((a) => coreAlerts.push(a));
      try {
        await expect(
          Effect.runPromise(
            appendManagedAuditChainEntryEffect({
              env,
              entry: {
                id: "aud_pg_dir_b_1",
                orgId: orgDirB,
                time: "18:05:00",
                actor: "bob@dir-b.example",
                action: "settings.update",
                outcome: "Console write MUST be refused when WORM entries already exist",
                tone: "ok",
              },
            })
          )
        ).rejects.toThrow(/already has encrypted audit entries/i);

        // Vault MUST STILL have NO key (404) and critical alerts MUST be emitted!
        expect(vault.hasKey(`clawql/orgs/${orgDirB}/audit-key`)).toBe(false);
        expect(
          coreAlerts.some(
            (a) =>
              a.level === "critical" &&
              a.event === "audit_key_missing_with_existing_encrypted_entries" &&
              a.orgId === orgDirB
          )
        ).toBe(true);
        expect(
          coreAlerts.some(
            (a) =>
              a.level === "critical" &&
              a.event === "vault_key_destroyed_without_deletion_record" &&
              a.orgId === orgDirB
          )
        ).toBe(true);
      } finally {
        unregCore();
      }

      // === ERROR FAIL-CLOSED ===
      // 1. Unreachable WORM Postgres URL during console key creation -> REFUSED and Vault stays 404!
      await expect(
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env: {
              ...env,
              CLAWQL_WORM_POSTGRES_URL: "postgres://user:pass@127.0.0.1:1/worm_unreachable",
            },
            entry: {
              id: "aud_pg_err_1",
              orgId: orgErr,
              time: "18:10:00",
              actor: "err@dir-err.example",
              action: "settings.update",
              outcome: "Must fail closed on WORM DB error",
              tone: "ok",
            },
          })
        )
      ).rejects.toThrow(/WORM entries in Postgres/i);
      expect(vault.hasKey(`clawql/orgs/${orgErr}/audit-key`)).toBe(false);

      // 2. Unreachable console state DB during WORM key creation -> REFUSED and Vault stays 404!
      const badConsoleEnv: NodeJS.ProcessEnv = {
        ...env,
        CLAWQL_STATE_DATABASE_URL: "postgres://user:pass@127.0.0.1:1/state_unreachable",
      };
      const wormTrailErr = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local: new MemoryBackend(),
          remote: new MemoryBackend(),
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: {
            enabled: true,
            env: badConsoleEnv,
            hasExistingEncryptedEntries: createConsoleAuditEncryptedEntriesChecker(badConsoleEnv),
          },
        })
      );
      await expect(
        Effect.runPromise(
          wormTrailErr.append({
            type: "AGENT_ACTION",
            timestamp: new Date().toISOString(),
            sessionId: "sess_pg_err_worm",
            metadata: {
              orgId: orgErr,
              actor: "err@dir-err.example",
              detail: "Must fail closed when console Postgres DB is unreachable",
            },
          })
        )
      ).rejects.toThrow(/Failed to check existing encrypted (WORM|audit) entries/i);
      expect(vault.hasKey(`clawql/orgs/${orgErr}/audit-key`)).toBe(false);
    } finally {
      await Effect.runPromise(pgWormLocal.close().pipe(Effect.catch(() => Effect.void)));
      await cleanWormTable().catch(() => undefined);
      await vault.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
