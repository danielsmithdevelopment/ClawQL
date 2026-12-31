import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  decryptWormEntryDetailsEffect,
  getOrCreateWormOrgAuditKeyEffect,
  isWormEntryEncrypted,
  registerWormCryptoAlertHook,
  resetWormOrgCryptoCacheForTests,
  setWormOrgCryptoClockForTests,
  type WormCryptoCriticalAlert,
} from "./org-crypto.js";
import { bootProcessWormFromEnvEffect, resetProcessWormForTests } from "./process-worm.js";
import { MemoryBackend } from "./storage/memory.js";
import { S3Backend } from "./storage/s3.js";
import { createWORMAuditTrailEffect } from "./trail.js";

async function startVaultStub() {
  const token = "worm-vault-token";
  const store = new Map<string, { version: number; data: Record<string, unknown> }>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers["x-vault-token"] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    const url = req.url ?? "";
    const dataMatch = /^\/v1\/secret\/data\/(.+)$/.exec(url);
    const metaMatch = /^\/v1\/secret\/metadata\/(.+)$/.exec(url);
    if (metaMatch && req.method === "DELETE") {
      store.delete(metaMatch[1]!);
      res.writeHead(204);
      res.end();
      return;
    }
    if (dataMatch) {
      const key = dataMatch[1]!;
      if (req.method === "GET") {
        const rec = store.get(key);
        if (!rec) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { data: rec.data, metadata: { version: rec.version } } }));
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
          const cur = store.get(key)?.version ?? 0;
          if (body.options?.cas !== undefined && body.options.cas !== cur) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ errors: ["check-and-set mismatch"] }));
            return;
          }
          store.set(key, { version: cur + 1, data: body.data ?? {} });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { version: cur + 1 } }));
        });
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return {
    addr: `http://127.0.0.1:${addr.port}`,
    token,
    destroyKey: (orgId: string) =>
      store.delete(`clawql/orgs/${encodeURIComponent(orgId)}/audit-key`),
    close: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
  };
}

describe("clawql-audit per-org crypto-shredding (T35-5)", () => {
  afterEach(() => {
    resetWormOrgCryptoCacheForTests();
  });

  it("encrypts sensitive metadata in worm_entries and S3 WORM objects, verifies after key destroy, and detects tamper", async () => {
    const vault = await startVaultStub();
    const env = { VAULT_ADDR: vault.addr, VAULT_TOKEN: vault.token };
    const s3Bodies: string[] = [];
    const s3 = new S3Backend({
      bucket: "test-worm-bucket",
      client: {
        send: async (cmd: unknown) => {
          const input = (cmd as { input?: { Body?: string } }).input;
          if (typeof input?.Body === "string") s3Bodies.push(input.Body);
          return {};
        },
      },
    });
    const local = new MemoryBackend();

    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote: s3,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: { enabled: true, env },
        })
      );

      const entry = await Effect.runPromise(
        trail.append({
          type: "AGENT_ACTION",
          timestamp: new Date().toISOString(),
          sessionId: "sess_1",
          metadata: {
            orgId: "org_worm_crypto",
            source: "mcp",
            toolName: "docs.read",
            actor: "Elena Vance",
            email: "elena.vance@acmecorp.example",
            filename: "Board-Compensation-2026.pdf",
            detail: "Sensitive free text for Elena",
          },
        })
      );

      expect(isWormEntryEncrypted(entry)).toBe(true);
      const localJson = JSON.stringify(entry);
      const s3Json = s3Bodies.join("\n");
      for (const needle of [
        "Elena Vance",
        "elena.vance@acmecorp.example",
        "Board-Compensation-2026.pdf",
        "Sensitive free text",
      ]) {
        expect(localJson).not.toContain(needle);
        expect(s3Json).not.toContain(needle);
      }

      // Readable while key exists.
      const dec = await Effect.runPromise(decryptWormEntryDetailsEffect(entry, env));
      expect(dec?.email).toBe("elena.vance@acmecorp.example");
      expect(dec?.filename).toBe("Board-Compensation-2026.pdf");

      // Destroy Vault key -> unreadable, yet hash chain STILL verifies!
      vault.destroyKey("org_worm_crypto");
      resetWormOrgCryptoCacheForTests();
      const decAfter = await Effect.runPromise(decryptWormEntryDetailsEffect(entry, env));
      expect(decAfter).toBeNull();

      const verified = await Effect.runPromise(trail.verify());
      expect(verified.valid).toBe(true);

      // Tampering with encryptedDetails breaks chain verification!
      const tampered = {
        ...entry,
        metadata: {
          ...entry.metadata,
          encryptedDetails: {
            ...(entry.metadata?.encryptedDetails as Record<string, unknown>),
            ciphertext: "dGFtcGVyZWQ=",
          },
        },
      };
      const tamperCheck = await Effect.runPromise(trail.verify([tampered]));
      expect(tamperCheck.valid).toBe(false);
    } finally {
      await vault.close();
    }
  });

  it("asks Vault once in the reuse window, also when Vault stops answering", async () => {
    let requests = 0;
    let down = false;
    const vault = createServer((req, res) => {
      requests += 1;
      if (down) return void req.socket.destroy();
      res.writeHead(200, { "content-type": "application/json" });
      const key = Buffer.alloc(32, 7).toString("base64");
      res.end(JSON.stringify({ data: { data: { key }, metadata: { version: 1 } } }));
    });
    await new Promise<void>((resolve) => vault.listen(0, "127.0.0.1", resolve));
    const env = {
      VAULT_ADDR: `http://127.0.0.1:${(vault.address() as { port: number }).port}`,
      VAULT_TOKEN: "t",
    };
    let now = 1_000_000;
    setWormOrgCryptoClockForTests(() => now);
    const ask = (reuseKeyMs?: number) =>
      Effect.runPromise(getOrCreateWormOrgAuditKeyEffect("acme", env, { reuseKeyMs }));
    try {
      for (let i = 0; i < 5; i += 1) await ask(30_000);
      expect(requests).toBe(1);
      await ask();
      expect(requests).toBe(2);

      down = true;
      now += 31_000;
      for (let i = 0; i < 5; i += 1) await ask(30_000);
      expect(requests).toBe(3);
      now += 11 * 60_000;
      await expect(ask(30_000)).rejects.toThrow();
    } finally {
      vault.close();
    }
  });

  it("refuses to create a Vault key for a deleted org (tombstone present) and keeps Vault 404", async () => {
    const vault = await startVaultStub();
    const tombDir = mkdtempSync(join(tmpdir(), "clawql-worm-deleted-org-"));
    const tombstonesPath = join(tombDir, "tombstones.json");
    const orgId = "org_worm_deleted";
    writeFileSync(
      tombstonesPath,
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        entries: [{ kind: "org", orgId, erasedAt: new Date().toISOString() }],
      }),
      "utf8"
    );
    const env = {
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
    };
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: { enabled: true, env },
        })
      );
      await expect(
        Effect.runPromise(
          trail.append({
            type: "AGENT_ACTION",
            timestamp: new Date().toISOString(),
            sessionId: "sess_late",
            metadata: {
              orgId,
              actor: "late@deleted.test",
              detail: "Late write after org delete",
            },
          })
        )
      ).rejects.toThrow(/deleted organization/i);

      // Confirm Vault STILL has NO key (404)!
      const checkRes = await fetch(
        `${vault.addr}/v1/secret/data/clawql/orgs/${encodeURIComponent(orgId)}/audit-key`,
        { headers: { "X-Vault-Token": vault.token } }
      );
      expect(checkRes.status).toBe(404);
    } finally {
      await vault.close();
    }
  });

  it("fails closed in hosted production (CLAWQL_MANAGED_MULTI_TENANT=1) when Vault is not configured", async () => {
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    const hostedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const trail = await Effect.runPromise(
      createWORMAuditTrailEffect({
        local,
        remote,
        reconcileIntervalMs: 0,
        writeDialectFixedOnBoot: true,
        orgCrypto: {
          env: hostedEnv,
          hasExistingEncryptedEntries: () => false,
        },
      })
    );
    await expect(
      Effect.runPromise(
        trail.append({
          type: "AGENT_ACTION",
          timestamp: new Date().toISOString(),
          sessionId: "sess_hosted_no_vault",
          metadata: {
            orgId: "org_hosted_prod",
            actor: "alice@hosted.example",
            detail: "Must never be written plaintext in hosted production",
          },
        })
      )
    ).rejects.toThrow(/Hosted production WORM refuses plaintext/i);
  });

  it("refuses to create a replacement key when encrypted WORM entries already exist and Vault returns 404, emitting critical alerts", async () => {
    const vault = await startVaultStub();
    const orgId = "org_worm_existing_missing_key";
    const env = { VAULT_ADDR: vault.addr, VAULT_TOKEN: vault.token };
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    const alerts: WormCryptoCriticalAlert[] = [];
    const unregister = registerWormCryptoAlertHook((a) => alerts.push(a));
    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: { enabled: true, env },
        })
      );
      await Effect.runPromise(
        trail.append({
          type: "AGENT_ACTION",
          timestamp: new Date().toISOString(),
          sessionId: "sess_1",
          metadata: { orgId, actor: "alice@worm.test", detail: "First encrypted entry" },
        })
      );

      // Unexpectedly remove Vault key without a deletion record!
      vault.destroyKey(orgId);
      resetWormOrgCryptoCacheForTests();

      await expect(
        Effect.runPromise(
          trail.append({
            type: "AGENT_ACTION",
            timestamp: new Date().toISOString(),
            sessionId: "sess_2",
            metadata: { orgId, actor: "alice@worm.test", detail: "Must refuse new key" },
          })
        )
      ).rejects.toThrow(/already has encrypted WORM entries/i);

      // Vault MUST STILL have NO key (404)!
      const checkRes = await fetch(
        `${vault.addr}/v1/secret/data/clawql/orgs/${encodeURIComponent(orgId)}/audit-key`,
        { headers: { "X-Vault-Token": vault.token } }
      );
      expect(checkRes.status).toBe(404);
      expect(
        alerts.some(
          (a) =>
            a.level === "critical" &&
            a.event === "audit_key_missing_with_existing_encrypted_entries" &&
            a.orgId === orgId
        )
      ).toBe(true);
    } finally {
      unregister();
      await vault.close();
    }
  });

  it("fails closed (refuses key creation) when tombstone file is corrupt or encrypted without decryption key", async () => {
    const vault = await startVaultStub();
    const dir = mkdtempSync(join(tmpdir(), "clawql-worm-corrupt-tomb-"));
    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{broken-json", "utf8");
    const env = {
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
      CLAWQL_ERASURE_TOMBSTONES_PATH: corruptPath,
    };
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: { enabled: true, env },
        })
      );
      await expect(
        Effect.runPromise(
          trail.append({
            type: "AGENT_ACTION",
            timestamp: new Date().toISOString(),
            sessionId: "sess_corrupt",
            metadata: { orgId: "org_worm_corrupt", actor: "a@b.test", detail: "fail closed" },
          })
        )
      ).rejects.toThrow(/corrupt JSON/i);

      const checkRes = await fetch(
        `${vault.addr}/v1/secret/data/clawql/orgs/org_worm_corrupt/audit-key`,
        { headers: { "X-Vault-Token": vault.token } }
      );
      expect(checkRes.status).toBe(404);
    } finally {
      await vault.close();
    }
  });

  it("refuses to start a WORM trail in hosted mode (CLAWQL_MANAGED_MULTI_TENANT=1) without hasExistingEncryptedEntries wired", async () => {
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    const hostedEnv: NodeJS.ProcessEnv = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_WORM_ENABLED: "1",
      CLAWQL_WORM_LOCAL: "memory",
      CLAWQL_WORM_REMOTE: "memory",
    };

    await expect(
      Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: { env: hostedEnv },
        })
      )
    ).rejects.toThrow(/hasExistingEncryptedEntries/i);

    await Effect.runPromise(resetProcessWormForTests());
    try {
      await expect(Effect.runPromise(bootProcessWormFromEnvEffect(hostedEnv))).rejects.toThrow(
        /hasExistingEncryptedEntries/i
      );
    } finally {
      await Effect.runPromise(resetProcessWormForTests());
    }
  });

  it("replaces a session id that names a person with one only the company's key can link", async () => {
    const vault = await startVaultStub();
    const env = {
      NODE_ENV: "production",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local: new MemoryBackend(),
          remote: new MemoryBackend(),
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: { enabled: true, env, hasExistingEncryptedEntries: async () => false },
        })
      );
      const append = (sessionId: string, metadata: Record<string, unknown>) =>
        Effect.runPromise(
          trail.append({
            type: "TOOL_CALL_ATTEMPT",
            timestamp: "2026-12-30T00:00:00.000Z",
            sessionId,
            metadata,
          })
        );
      const personal = "org-a::grpc:dana";
      const first = await append(personal, { orgId: "org-a", sub: "dana", toolName: "cache" });
      const again = await append(personal, { orgId: "org-a", toolName: "cache" });
      const other = await append(personal, { orgId: "org-b", toolName: "cache" });

      expect(first.sessionId).toMatch(/^session-hmac:[0-9a-f]{32}$/);
      expect(again.sessionId).toBe(first.sessionId);
      expect(other.sessionId).not.toBe(first.sessionId);
      for (const text of [personal, "grpc:dana", "dana", `worm-session-id:v1:${personal}`]) {
        const plain = createHash("sha256").update(text).digest("hex");
        expect(first.sessionId).not.toContain(plain.slice(0, 32));
      }
      expect(JSON.stringify([first, again, other])).not.toContain("dana");
      for (const entry of [first, again, other]) {
        const details = await Effect.runPromise(decryptWormEntryDetailsEffect(entry, env));
        expect(details).toMatchObject({ sessionId: personal });
      }

      const random = "org-a::0b0e6c0e-7c1f-4a55-9a43-0f4c6f1c1c11";
      expect((await append(random, { orgId: "org-a", sub: "dana" })).sessionId).toBe(random);
      // Without a company there is no key.
      const noCompany = await append("grpc:dana", { toolName: "cache" });
      expect(JSON.stringify(noCompany)).not.toContain("dana");
      expect((await Effect.runPromise(trail.verify())).valid).toBe(true);
    } finally {
      await vault.close();
    }
  });

  it("Direction A (cross-store): refuses key creation when WORM store is empty but wired console store has encrypted entries, emits critical alerts, and keeps Vault 404", async () => {
    const vault = await startVaultStub();
    const orgId = "org_worm_cross_store_dir_a";
    const env = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    const alerts: WormCryptoCriticalAlert[] = [];
    const unregister = registerWormCryptoAlertHook((a) => alerts.push(a));
    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: {
            enabled: true,
            env,
            // Simulates console clawql_audit_chain having encrypted entries while WORM has 0 entries.
            hasExistingEncryptedEntries: async (id) => id === orgId,
          },
        })
      );

      await expect(
        Effect.runPromise(
          trail.append({
            type: "AGENT_ACTION",
            timestamp: new Date().toISOString(),
            sessionId: "sess_cross_dir_a",
            metadata: {
              orgId,
              actor: "alice@cross.test",
              detail: "Must fail rather than orphan console audit entries",
            },
          })
        )
      ).rejects.toThrow(/already has encrypted WORM entries/i);

      const checkRes = await fetch(
        `${vault.addr}/v1/secret/data/clawql/orgs/${encodeURIComponent(orgId)}/audit-key`,
        { headers: { "X-Vault-Token": vault.token } }
      );
      expect(checkRes.status).toBe(404);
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

  it("fails closed when cross-store hasExistingEncryptedEntries check throws an error and keeps Vault 404", async () => {
    const vault = await startVaultStub();
    const orgId = "org_worm_cross_store_error";
    const env = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    const local = new MemoryBackend();
    const remote = new MemoryBackend();
    try {
      const trail = await Effect.runPromise(
        createWORMAuditTrailEffect({
          local,
          remote,
          reconcileIntervalMs: 0,
          writeDialectFixedOnBoot: false,
          orgCrypto: {
            enabled: true,
            env,
            hasExistingEncryptedEntries: async () => {
              throw new Error("simulated console audit DB read timeout");
            },
          },
        })
      );

      await expect(
        Effect.runPromise(
          trail.append({
            type: "AGENT_ACTION",
            timestamp: new Date().toISOString(),
            sessionId: "sess_cross_err",
            metadata: { orgId, actor: "a@b.test", detail: "must fail closed" },
          })
        )
      ).rejects.toThrow(/simulated console audit DB read timeout/i);

      const checkRes = await fetch(
        `${vault.addr}/v1/secret/data/clawql/orgs/${encodeURIComponent(orgId)}/audit-key`,
        { headers: { "X-Vault-Token": vault.token } }
      );
      expect(checkRes.status).toBe(404);
    } finally {
      await vault.close();
    }
  });
});
