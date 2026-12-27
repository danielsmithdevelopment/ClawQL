import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  AUDIT_ACTION_NAMES,
  AUDIT_KEY_OUTAGE_CACHE_MAX_MS,
  AuditCryptoError,
  assertAuditActionName,
  decryptAuditDetails,
  destroyOrgAuditKeyEffect,
  destroyOrgConnectionSecretsMetadataEffect,
  encryptAuditDetails,
  getOrCreateOrgAuditKeyEffect,
  isAuditActionName,
  readOrgAuditKeyEffect,
  readOrgAuditKeyStatusEffect,
  registerAuditCryptoAlertHook,
  registerCrossStoreEncryptedEntriesChecker,
  resetOrgAuditKeyCacheForTests,
  sealEncryptedAuditChainRecord,
  setAuditKeyClockForTests,
  type AuditCryptoCriticalAlert,
} from "./audit-crypto.js";
import {
  applyBackupErasureTombstonesEffect,
  recordErasedOrgTombstoneEffect,
} from "./backup-erasure-tombstones.js";
import { HASH_CHAIN_GENESIS, verifyHashChain } from "../hash-chain/index.js";

type VaultRecord = {
  version: number;
  data: Record<string, unknown>;
};

async function startInMemoryVaultKv2(): Promise<{
  addr: string;
  token: string;
  setDown: (down: boolean) => void;
  getSecrets: () => Map<string, VaultRecord>;
  getCasConflicts: () => number;
  getCreateCount: (path: string) => number;
  restoreSnapshot: (snapshot: Map<string, VaultRecord>) => void;
  snapshot: () => Map<string, VaultRecord>;
  close: () => Promise<void>;
}> {
  const token = "test-vault-root-token";
  let down = false;
  let casConflicts = 0;
  const createCounts = new Map<string, number>();
  const secrets = new Map<string, VaultRecord>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (down) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: ["vault sealed or unreachable"] }));
      return;
    }
    if (req.headers["x-vault-token"] !== token) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: ["permission denied"] }));
      return;
    }
    const url = req.url ?? "";
    const dataMatch = /^\/v1\/secret\/data\/(.+)$/.exec(url);
    const metaMatch = /^\/v1\/secret\/metadata\/(.+)$/.exec(url);

    if (metaMatch) {
      const key = metaMatch[1]!;
      if (req.method === "DELETE") {
        const existed = secrets.delete(key);
        res.writeHead(existed ? 204 : 404);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const rec = secrets.get(key);
        if (!rec) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ errors: [] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { current_version: rec.version } }));
        return;
      }
    }

    if (dataMatch) {
      const key = dataMatch[1]!;
      if (req.method === "GET") {
        const rec = secrets.get(key);
        if (!rec) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ errors: [] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              data: rec.data,
              metadata: { version: rec.version, destroyed: false },
            },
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
          const current = secrets.get(key);
          const currentVer = current?.version ?? 0;
          if (body.options?.cas !== undefined && body.options.cas !== currentVer) {
            casConflicts += 1;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                errors: [
                  `check-and-set parameter did not match the current version (${currentVer})`,
                ],
              })
            );
            return;
          }
          const nextVer = currentVer + 1;
          secrets.set(key, { version: nextVer, data: body.data ?? {} });
          createCounts.set(key, (createCounts.get(key) ?? 0) + 1);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { version: nextVer } }));
        });
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addrObj = server.address();
  if (!addrObj || typeof addrObj === "string") throw new Error("no vault port");
  return {
    addr: `http://127.0.0.1:${addrObj.port}`,
    token,
    setDown: (v) => {
      down = v;
    },
    getSecrets: () => secrets,
    getCasConflicts: () => casConflicts,
    getCreateCount: (p) => createCounts.get(p) ?? 0,
    snapshot: () =>
      new Map(
        [...secrets.entries()].map(([k, v]) => [k, { version: v.version, data: { ...v.data } }])
      ),
    restoreSnapshot: (snap) => {
      secrets.clear();
      for (const [k, v] of snap.entries()) {
        secrets.set(k, { version: v.version, data: { ...v.data } });
      }
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe("audit-crypto (T35-5)", () => {
  afterEach(() => {
    resetOrgAuditKeyCacheForTests();
  });

  it("enforces closed AUDIT_ACTION_NAMES allowlist and rejects dynamic suffixes", () => {
    expect(AUDIT_ACTION_NAMES.length).toBeGreaterThan(20);
    expect(isAuditActionName("agent_chat.open_pr")).toBe(true);
    expect(isAuditActionName("agent_chat.preview_decision")).toBe(true);
    expect(isAuditActionName("agent_chat.preview.start")).toBe(true);
    expect(isAuditActionName("agent_chat.dev_server_decision")).toBe(true);
    expect(isAuditActionName("agent_chat.cloud_turn")).toBe(true);
    expect(isAuditActionName("agent_chat.cloud_turn_failed")).toBe(true);
    expect(isAuditActionName("org.delete_complete")).toBe(true);
    expect(isAuditActionName("agent_chat.open_pr:sess_1:https://github.com/a/b/pull/1")).toBe(
      false
    );
    expect(isAuditActionName("support.impersonation.start → victim@example.com")).toBe(false);
    expect(() => assertAuditActionName("unlisted.dynamic:foo")).toThrow(AuditCryptoError);
  });

  it("resolves concurrent cas:0 race so two servers converge on one identical 256-bit key", async () => {
    const vault = await startInMemoryVaultKv2();
    const env = { VAULT_ADDR: vault.addr, VAULT_TOKEN: vault.token };
    try {
      const keys = await Promise.all([
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_race_cas", env)),
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_race_cas", env)),
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_race_cas", env)),
      ]);
      expect(keys[0]!.length).toBe(32);
      expect(keys[0]!.equals(keys[1]!)).toBe(true);
      expect(keys[0]!.equals(keys[2]!)).toBe(true);
      expect(vault.getCreateCount("clawql/orgs/org_race_cas/audit-key")).toBe(1);
      expect(vault.getCasConflicts()).toBeGreaterThanOrEqual(1);
    } finally {
      await vault.close();
    }
  });

  it("serves RAM-cached key for up to 10 minutes during Vault outage and fails closed after 10 minutes", async () => {
    const vault = await startInMemoryVaultKv2();
    const env = { VAULT_ADDR: vault.addr, VAULT_TOKEN: vault.token };
    let now = 1_700_000_000_000;
    setAuditKeyClockForTests(() => now);
    try {
      const initial = await Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_outage", env));
      vault.setDown(true);

      // 9 minutes later: cached key still works.
      now += AUDIT_KEY_OUTAGE_CACHE_MAX_MS - 60_000;
      const cached = await Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_outage", env));
      expect(cached.equals(initial)).toBe(true);

      // 10 minutes + 1 ms after initial cache: MUST FAIL CLOSED (never plaintext!).
      now += 60_001;
      await expect(
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_outage", env))
      ).rejects.toThrow(/Vault audit key/i);

      // Brand-new org with no cache fails immediately while Vault is down.
      await expect(
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_never_cached", env))
      ).rejects.toThrow(/Vault audit key/i);
    } finally {
      await vault.close();
    }
  });

  it("binds AAD to (entryId, orgId, seq, action) and isolates Company A from Company B", async () => {
    const vault = await startInMemoryVaultKv2();
    const env = { VAULT_ADDR: vault.addr, VAULT_TOKEN: vault.token };
    try {
      const keyA = await Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_company_a", env));
      const keyB = await Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_company_b", env));
      expect(keyA.equals(keyB)).toBe(false);

      const envB = encryptAuditDetails(
        { actor: "bob@companyb.test", outcome: "Uploaded secret-b.pdf" },
        keyB,
        { entryId: "aud_b1", orgId: "org_company_b", seq: 1, action: "memory.upload" }
      );

      // Wrong key (Company A) fails.
      expect(() =>
        decryptAuditDetails(envB, keyA, {
          entryId: "aud_b1",
          orgId: "org_company_b",
          seq: 1,
          action: "memory.upload",
        })
      ).toThrow();

      // Right key, wrong orgId AAD fails.
      expect(() =>
        decryptAuditDetails(envB, keyB, {
          entryId: "aud_b1",
          orgId: "org_company_a",
          seq: 1,
          action: "memory.upload",
        })
      ).toThrow();

      // Right key, wrong entryId AAD fails.
      expect(() =>
        decryptAuditDetails(envB, keyB, {
          entryId: "aud_other",
          orgId: "org_company_b",
          seq: 1,
          action: "memory.upload",
        })
      ).toThrow();

      // Right key + right AAD succeeds.
      const dec = decryptAuditDetails(envB, keyB, {
        entryId: "aud_b1",
        orgId: "org_company_b",
        seq: 1,
        action: "memory.upload",
      });
      expect(dec.actor).toBe("bob@companyb.test");
    } finally {
      await vault.close();
    }
  });

  it("keeps hash chain verifiable after Vault key destruction, detects tampering, and re-destroys key on restore replay", async () => {
    const vault = await startInMemoryVaultKv2();
    const home = mkdtempSync(join(tmpdir(), "clawql-tombstone-vault-"));
    const tombstonesPath = join(
      mkdtempSync(join(tmpdir(), "clawql-tombstone-oob-")),
      "tombstones.json"
    );
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      const orgId = "org_shred_restore";
      const key = await Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env));
      const r1 = sealEncryptedAuditChainRecord({
        id: "aud_1",
        orgId,
        time: "10:00:00",
        action: "settings.update",
        tone: "ok",
        actor: "Alice Rivera <alice@shred.test>",
        outcome: "Changed settings for ConfidentialContract.pdf",
        seq: 1,
        prevHash: HASH_CHAIN_GENESIS,
        key,
      });
      const r2 = sealEncryptedAuditChainRecord({
        id: "aud_2",
        orgId,
        time: "10:01:00",
        action: "org.delete_complete",
        tone: "danger",
        actor: "",
        outcome: "",
        seq: 2,
        prevHash: r1.hash,
        key,
      });

      // Snapshot Vault BEFORE deletion (simulates restoring an older Vault backup!).
      const vaultBackup = vault.snapshot();

      // Record org tombstone and destroy key.
      await Effect.runPromise(recordErasedOrgTombstoneEffect({ orgId, tombstonesPath, env }));
      const destroyed = await Effect.runPromise(destroyOrgAuditKeyEffect(orgId, env));
      expect(destroyed.confirmedGone).toBe(true);
      // Idempotent second destroy also succeeds.
      expect((await Effect.runPromise(destroyOrgAuditKeyEffect(orgId, env))).confirmedGone).toBe(
        true
      );
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, env))).toBeNull();

      // Hash chain STILL verifies without the key!
      expect(verifyHashChain([r1, r2], { requireGenesis: true }).ok).toBe(true);

      // Tampering with ciphertext breaks verification!
      const tampered = {
        ...r1,
        encryptedDetails: { ...r1.encryptedDetails, ciphertext: "dGFtcGVy" },
      };
      expect(verifyHashChain([tampered, r2], { requireGenesis: true }).ok).toBe(false);

      // Simulate restoring old Vault snapshot + replaying erasure tombstones on startup.
      vault.restoreSnapshot(vaultBackup);
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, env))).not.toBeNull();

      const report = await Effect.runPromise(
        applyBackupErasureTombstonesEffect({
          tombstonesPath,
          targetHome: home,
          env,
        })
      );
      expect(report.vaultAuditKeysDestroyed).toContain(orgId);
      expect(report.vaultConnectionSecretsDestroyed).toContain(orgId);
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, env))).toBeNull();
      expect(verifyHashChain([r1, r2], { requireGenesis: true }).ok).toBe(true);
    } finally {
      await vault.close();
    }
  });

  it("refuses to recreate a Vault key after company deletion (late second-server write leaves Vault 404)", async () => {
    const vault = await startInMemoryVaultKv2();
    const home = mkdtempSync(join(tmpdir(), "clawql-no-resurrect-key-"));
    const tombstonesPath = join(
      mkdtempSync(join(tmpdir(), "clawql-no-resurrect-oob-")),
      "tombstones.json"
    );
    const orgId = "org_never_resurrect_key";
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      await Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env));
      await Effect.runPromise(recordErasedOrgTombstoneEffect({ orgId, tombstonesPath, env }));
      await Effect.runPromise(destroyOrgAuditKeyEffect(orgId, env));

      // Simulate a second server with an empty RAM cache trying a late audit write!
      resetOrgAuditKeyCacheForTests();
      await expect(Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env))).rejects.toThrow(
        /deleted organization/i
      );

      // Vault MUST STILL have NO key (404 / absent from store)!
      expect(vault.getSecrets().has(`clawql/orgs/${orgId}/audit-key`)).toBe(false);
      expect(await Effect.runPromise(readOrgAuditKeyStatusEffect(orgId, env))).toEqual({
        status: "key_destroyed",
      });
    } finally {
      await vault.close();
    }
  });

  it("never creates a replacement key when encrypted entries already exist and Vault returns 404, and emits critical alerts", async () => {
    const vault = await startInMemoryVaultKv2();
    const home = mkdtempSync(join(tmpdir(), "clawql-missing-key-alert-"));
    const orgId = "org_missing_key_alert";
    const env = {
      CLAWQL_HOME: home,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    const alerts: AuditCryptoCriticalAlert[] = [];
    const unregister = registerAuditCryptoAlertHook((a) => alerts.push(a));
    try {
      await Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env));
      expect(vault.getCreateCount(`clawql/orgs/${orgId}/audit-key`)).toBe(1);

      // Unexpectedly wipe the key from Vault WITHOUT any company deletion record.
      vault.getSecrets().delete(`clawql/orgs/${orgId}/audit-key`);
      resetOrgAuditKeyCacheForTests();

      await expect(
        Effect.runPromise(
          getOrCreateOrgAuditKeyEffect(orgId, env, {
            hasExistingEncryptedEntries: () => true,
          })
        )
      ).rejects.toThrow(/already has encrypted audit entries/i);

      // Must NOT have created a replacement key!
      expect(vault.getCreateCount(`clawql/orgs/${orgId}/audit-key`)).toBe(1);
      expect(vault.getSecrets().has(`clawql/orgs/${orgId}/audit-key`)).toBe(false);
      expect(
        alerts.some(
          (a) =>
            a.level === "critical" &&
            a.event === "audit_key_missing_with_existing_encrypted_entries" &&
            a.orgId === orgId
        )
      ).toBe(true);
      expect(
        alerts.some(
          (a) =>
            a.level === "critical" &&
            a.event === "vault_key_destroyed_without_deletion_record" &&
            a.orgId === orgId
        )
      ).toBe(true);
    } finally {
      unregister();
      await vault.close();
    }
  });

  it("distinguishes temporary Vault outage (vault_unavailable) from key destruction, and alerts on unexpected metadata destroy", async () => {
    const vault = await startInMemoryVaultKv2();
    const home = mkdtempSync(join(tmpdir(), "clawql-vault-status-"));
    const orgId = "org_status_check";
    const env = {
      CLAWQL_HOME: home,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    const alerts: AuditCryptoCriticalAlert[] = [];
    const unregister = registerAuditCryptoAlertHook((a) => alerts.push(a));
    try {
      await Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env));
      resetOrgAuditKeyCacheForTests();
      vault.setDown(true);

      const statusDown = await Effect.runPromise(readOrgAuditKeyStatusEffect(orgId, env));
      expect(statusDown.status).toBe("vault_unavailable");

      vault.setDown(false);
      // Destroying audit-key or connection-secrets WITHOUT a deletion record MUST emit critical alert.
      await Effect.runPromise(destroyOrgAuditKeyEffect(orgId, env));
      await Effect.runPromise(destroyOrgConnectionSecretsMetadataEffect(orgId, env));
      expect(
        alerts.some(
          (a) =>
            a.event === "vault_key_destroyed_without_deletion_record" &&
            a.secretKind === "audit-key" &&
            a.orgId === orgId
        )
      ).toBe(true);
      expect(
        alerts.some(
          (a) =>
            a.event === "vault_key_destroyed_without_deletion_record" &&
            a.secretKind === "connection-secrets" &&
            a.orgId === orgId
        )
      ).toBe(true);
    } finally {
      unregister();
      await vault.close();
    }
  });

  it("fails closed (refuses key creation) on corrupt tombstone file, missing tombstone decryption key, or DB query error", async () => {
    const vault = await startInMemoryVaultKv2();
    const home = mkdtempSync(join(tmpdir(), "clawql-failclosed-check-"));
    const oobDir = mkdtempSync(join(tmpdir(), "clawql-failclosed-oob-"));
    try {
      // 1. Corrupt tombstone JSON file -> MUST refuse key creation!
      const corruptPath = join(oobDir, "corrupt-tombstones.json");
      writeFileSync(corruptPath, "{not valid json", "utf8");
      const envCorrupt = {
        CLAWQL_HOME: home,
        CLAWQL_ERASURE_TOMBSTONES_PATH: corruptPath,
        VAULT_ADDR: vault.addr,
        VAULT_TOKEN: vault.token,
      };
      await expect(
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_corrupt_tomb", envCorrupt))
      ).rejects.toThrow(/corrupt JSON/i);
      expect(vault.getSecrets().has("clawql/orgs/org_corrupt_tomb/audit-key")).toBe(false);

      // 2. Encrypted tombstone file with MISSING decryption key -> MUST refuse key creation!
      const encPath = join(oobDir, "enc-tombstones.json");
      await Effect.runPromise(
        recordErasedOrgTombstoneEffect({
          orgId: "org_other_deleted",
          tombstonesPath: encPath,
          env: {
            CLAWQL_HOME: home,
            CLAWQL_ERASURE_TOMBSTONES_PATH: encPath,
            CLAWQL_ERASURE_TOMBSTONES_KEY: "super-secret-tombstone-key",
          },
        })
      );
      const envMissingKey = {
        CLAWQL_HOME: home,
        CLAWQL_ERASURE_TOMBSTONES_PATH: encPath,
        VAULT_ADDR: vault.addr,
        VAULT_TOKEN: vault.token,
      };
      await expect(
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_enc_missing_key", envMissingKey))
      ).rejects.toThrow(/CLAWQL_ERASURE_TOMBSTONES_KEY/i);
      expect(vault.getSecrets().has("clawql/orgs/org_enc_missing_key/audit-key")).toBe(false);

      // 3. Unreachable Postgres DB during deletion check -> MUST refuse key creation!
      const envBadDb = {
        CLAWQL_HOME: home,
        CLAWQL_STATE_DATABASE_URL: "postgres://user:pass@127.0.0.1:1/clawql_state",
        CLAWQL_STATE_SYSTEM_DATABASE_URL: "postgres://user:pass@127.0.0.1:1/clawql_state",
        VAULT_ADDR: vault.addr,
        VAULT_TOKEN: vault.token,
      };
      await expect(
        Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_db_error", envBadDb))
      ).rejects.toThrow(/clawql_erasure_tombstones/i);
      expect(vault.getSecrets().has("clawql/orgs/org_db_error/audit-key")).toBe(false);
    } finally {
      await vault.close();
    }
  });

  it("Direction B (cross-store): refuses key creation when console store is empty but WORM SQLite has encrypted entries, emits critical alerts, and keeps Vault 404", async () => {
    const vault = await startInMemoryVaultKv2();
    const home = mkdtempSync(join(tmpdir(), "clawql-dir-b-sqlite-"));
    const wormDbPath = join(home, "worm.sqlite");
    const orgId = "org_dir_b_worm_only";
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(wormDbPath);
    db.exec(`CREATE TABLE worm_entries (id TEXT PRIMARY KEY, entry_json TEXT NOT NULL)`);
    db.prepare(`INSERT INTO worm_entries (id, entry_json) VALUES (?, ?)`).run(
      "worm_1",
      JSON.stringify({
        id: "worm_1",
        metadata: { orgId, cryptoVersion: "v1", encryptedDetails: { alg: "aes-256-gcm" } },
      })
    );
    db.close();

    const env = {
      CLAWQL_HOME: home,
      CLAWQL_WORM_SQLITE_PATH: wormDbPath,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    const alerts: AuditCryptoCriticalAlert[] = [];
    const unregister = registerAuditCryptoAlertHook((a) => alerts.push(a));
    try {
      await expect(Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env))).rejects.toThrow(
        /already has encrypted audit entries/i
      );
      expect(vault.getSecrets().has(`clawql/orgs/${orgId}/audit-key`)).toBe(false);
      expect(
        alerts.some(
          (a) =>
            a.level === "critical" &&
            a.event === "audit_key_missing_with_existing_encrypted_entries" &&
            a.orgId === orgId
        )
      ).toBe(true);
      expect(
        alerts.some(
          (a) =>
            a.level === "critical" &&
            a.event === "vault_key_destroyed_without_deletion_record" &&
            a.orgId === orgId
        )
      ).toBe(true);
    } finally {
      unregister();
      await vault.close();
    }
  });

  it("fails closed when WORM SQLite is corrupt, WORM Postgres is unreachable, or a cross-store checker throws", async () => {
    const vault = await startInMemoryVaultKv2();
    const home = mkdtempSync(join(tmpdir(), "clawql-dir-b-failclosed-"));
    try {
      // 1. Corrupt WORM SQLite file -> refuse key creation!
      const corruptSqlitePath = join(home, "corrupt-worm.sqlite");
      writeFileSync(corruptSqlitePath, "not-a-sqlite-database", "utf8");
      await expect(
        Effect.runPromise(
          getOrCreateOrgAuditKeyEffect("org_corrupt_worm_sqlite", {
            CLAWQL_HOME: home,
            CLAWQL_WORM_SQLITE_PATH: corruptSqlitePath,
            VAULT_ADDR: vault.addr,
            VAULT_TOKEN: vault.token,
          })
        )
      ).rejects.toThrow(/WORM SQLite/i);
      expect(vault.getSecrets().has("clawql/orgs/org_corrupt_worm_sqlite/audit-key")).toBe(false);

      // 2. Unreachable WORM Postgres URL -> refuse key creation!
      await expect(
        Effect.runPromise(
          getOrCreateOrgAuditKeyEffect("org_bad_worm_pg", {
            CLAWQL_HOME: home,
            CLAWQL_WORM_POSTGRES_URL: "postgres://user:pass@127.0.0.1:1/worm_db",
            VAULT_ADDR: vault.addr,
            VAULT_TOKEN: vault.token,
          })
        )
      ).rejects.toThrow(/WORM entries in Postgres/i);
      expect(vault.getSecrets().has("clawql/orgs/org_bad_worm_pg/audit-key")).toBe(false);

      // 3. Throwing registered cross-store checker -> refuse key creation!
      const unregister = registerCrossStoreEncryptedEntriesChecker(async () => {
        throw new Error("simulated cross-store backend outage");
      });
      try {
        await expect(
          Effect.runPromise(
            getOrCreateOrgAuditKeyEffect("org_checker_throw", {
              CLAWQL_HOME: home,
              VAULT_ADDR: vault.addr,
              VAULT_TOKEN: vault.token,
            })
          )
        ).rejects.toThrow(/simulated cross-store backend outage/i);
        expect(vault.getSecrets().has("clawql/orgs/org_checker_throw/audit-key")).toBe(false);
      } finally {
        unregister();
      }
    } finally {
      await vault.close();
    }
  });
});
