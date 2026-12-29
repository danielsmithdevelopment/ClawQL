/**
 * T35-5 Per-Company Crypto-Shredded Append-Only Audit Log Test Suite.
 *
 * Covers:
 * - Static + runtime enforcement of closed `AUDIT_ACTION_NAMES` allowlist
 * - Document `noteId` resolution & `"Deleted document"` after note erasure
 * - Legacy plain entry coexistence with `v1` encrypted entries
 * - Local audit `.jsonl` encryption (audit-chain, impersonation, passkey, funnel)
 * - Optional `auditLogRetentionDays` setting (no default, no automatic deletion)
 * - ALL 7 REQUIRED TESTS (1..7) from Daniel's Dec 26 Approved Audit Log Decision
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadPendingExecution, parkMandateExecute } from "clawql-api";
import {
  AUDIT_ACTION_NAMES,
  AUDIT_ACTION_NAME_SET,
  AUDIT_KEY_OUTAGE_CACHE_MAX_MS,
  HASH_CHAIN_GENESIS,
  applyBackupErasureTombstonesEffect,
  decryptAuditDetails,
  getOrCreateOrgAuditKeyEffect,
  readOrgAuditKeyEffect,
  resetOrgAuditKeyCacheForTests,
  sealHashChainRecord,
  setAuditKeyClockForTests,
  type AuditActionName,
} from "clawql-core";
import { IdentityStoreService, identityStoreLiveLayer } from "clawql-auth";
import {
  AccountDeletionService,
  ProvisionOrgService,
  accountDeletionJobStoreLiveLayer,
  accountDeletionLiveLayer,
  createOrg,
  issuedApiKeyStoreLiveLayer,
  orgCreditsLiveLayer,
} from "clawql-payments";
import { PaymentAuditService, StripeBillingService, runPaymentsEffect } from "clawql-payments/plugin";
import { SupabaseAuthService } from "clawql-supabase";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  readAuditLogText,
  rewriteAuditLog,
  stateRowsContaining,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import { recordPasskeyEnrollmentEffect } from "@/lib/managed/approve-webauthn";
import {
  clearAgentPermissionWaitersForTests,
  permissionArgumentDigest,
} from "@/lib/managed/live/agent-chat-permissions";
import {
  decideAgentChatPermissionEffect,
  stopAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-turn";
import { resetMissedAgentChatAuditFlushForTests } from "@/lib/managed/live/agent-chat-turn/save";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { listManagedAuditEffect } from "@/lib/managed/live/audit";
import {
  CRYPTO_SHREDDED_ACTOR_PLACEHOLDER,
  CRYPTO_SHREDDED_OUTCOME_PLACEHOLDER,
  DECRYPTION_FAILED_ACTOR_PLACEHOLDER,
  DECRYPTION_FAILED_OUTCOME_PLACEHOLDER,
  VAULT_UNAVAILABLE_ACTOR_PLACEHOLDER,
  VAULT_UNAVAILABLE_OUTCOME_PLACEHOLDER,
  appendManagedAuditChainEntryEffect,
  isEncryptedAuditChainRecord,
  loadManagedAuditChainRecordsEffect,
  loadRawManagedAuditChainRecordsEffect,
  registerAuditCryptoAlertHook,
  resetManagedAuditChainAppendGatesForTests,
  resolveManagedAuditChainPathEffect,
  verifyManagedAuditChainEffect,
  type AuditCryptoCriticalAlert,
} from "@/lib/managed/live/audit-chain";
import { DELETED_DOCUMENT_LABEL } from "@/lib/managed/live/audit-document-resolve";
import { AuditExportError, buildOrgAuditExportEffect } from "@/lib/managed/live/audit-export";
import {
  resetImpersonationForTestsEffect,
} from "@/lib/managed/live/impersonation";
import { recordLocalInferenceFunnelEventEffect } from "@/lib/managed/live/local-inference-telemetry";
import { eraseManagedMemorySubjectEffect } from "@/lib/managed/live/memory";
import { uploadManagedMemoryFileEffect } from "@/lib/managed/live/memory-upload";
import { decideManagedReviewEffect } from "@/lib/managed/live/review";
import { getManagedSettingsEffect } from "@/lib/managed/live/settings";
import { loadStoredSettingsEffect, saveManagedSettingsEffect } from "@/lib/managed/live/settings-save";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

type VaultRecord = { version: number; data: Record<string, unknown> };

async function startVaultKv2Stub() {
  const token = "t35-5-vault-token";
  let down = false;
  let casConflicts = 0;
  const createCounts = new Map<string, number>();
  const secrets = new Map<string, VaultRecord>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (down) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: ["vault unreachable"] }));
      return;
    }
    if (req.headers["x-vault-token"] !== token) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: ["forbidden"] }));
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

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no vault port");
  return {
    addr: `http://127.0.0.1:${address.port}`,
    token,
    setDown: (v: boolean) => {
      down = v;
    },
    getCasConflicts: () => casConflicts,
    getCreateCount: (k: string) => createCounts.get(k) ?? 0,
    snapshot: () =>
      new Map([...secrets.entries()].map(([k, v]) => [k, { version: v.version, data: { ...v.data } }])),
    deleteKey: (k: string) => secrets.delete(k),
    hasKey: (k: string) => secrets.has(k),
    restore: (snap: Map<string, VaultRecord>) => {
      secrets.clear();
      for (const [k, v] of snap.entries()) {
        secrets.set(k, { version: v.version, data: { ...v.data } });
      }
    },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close((e) => (e ? rejectClose(e) : resolveClose()))
      ),
  };
}

async function listAllFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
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
        if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "dist") {
          continue;
        }
        await walk(abs);
      } else if (entry.isFile()) {
        out.push(abs);
      }
    }
  };
  await walk(root);
  return out;
}

async function findReadableNeedlesOnDisk(root: string, needles: readonly string[]): Promise<string[]> {
  const files = await listAllFilesRecursive(root);
  const hits: string[] = [];
  for (const file of files) {
    const raw = await readFile(file, "utf8").catch(() => "");
    for (const needle of needles) {
      if (raw.includes(needle)) {
        hits.push(`${file} -> ${needle}`);
      }
    }
  }
  return hits;
}

function makeFreshJwt(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, auth_time: Math.floor(Date.now() / 1000) })
  ).toString("base64url");
  return `hdr.${payload}.sig`;
}

function makeSession(orgId: string, userId: string, email: string, name: string): ManagedSession {
  return {
    userId,
    email,
    displayName: name,
    role: "Billing admin",
    orgId,
    orgName: "Crypto Test Co",
    accessToken: makeFreshJwt(userId),
    mode: "supabase",
  };
}

describe("T35-5 Per-Company Crypto-Shredded Append-Only Audit Log", () => {
  afterEach(async () => {
    resetOrgAuditKeyCacheForTests();
    resetManagedAuditChainAppendGatesForTests();
    resetMissedAgentChatAuditFlushForTests();
    clearAgentPermissionWaitersForTests();
    await Effect.runPromise(resetImpersonationForTestsEffect());
  });

  it("STATIC + RUNTIME ENFORCEMENT: every audit caller in production source uses a fixed AUDIT_ACTION_NAMES literal", async () => {
    const repoRoot = resolve(process.cwd(), "..", "..");
    const scanDirs = [join(repoRoot, "apps/dashboard/src"), join(repoRoot, "src")];
    const violations: string[] = [];

    const callRe =
      /(?:appendManagedAuditChainEntryEffect|appendManagedAuditRuntimeEffect|appendManagedAuditRuntimeStrictEffect|sealSecretsManagerAudit)\s*\([\s\S]{0,600}?action\s*:\s*([^,\n}]+)/g;

    for (const dir of scanDirs) {
      const files = await listAllFilesRecursive(dir);
      for (const file of files) {
        if (!/\.(ts|tsx)$/.test(file)) continue;
        if (/\.test\.(ts|tsx)$/.test(file)) continue;
        const text = await readFile(file, "utf8");
        let match: RegExpExecArray | null;
        while ((match = callRe.exec(text)) !== null) {
          const expr = match[1]!.trim();
          // Reject any template literal with interpolation (embedded details in action!).
          if (expr.startsWith("`") && expr.includes("${")) {
            violations.push(`${file}: dynamic template literal in action: ${expr}`);
            continue;
          }
          const literal = /^["'`]([^"'`]+)["'`]$/.exec(expr);
          if (literal) {
            const name = literal[1]!;
            if (!AUDIT_ACTION_NAME_SET.has(name)) {
              violations.push(`${file}: unlisted audit action literal "${name}"`);
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
    expect(AUDIT_ACTION_NAMES.includes("org.delete_complete")).toBe(true);
    expect(AUDIT_ACTION_NAMES.includes("agent_chat.open_pr")).toBe(true);

    // Runtime rejection of unlisted action names:
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-action-reject-"));
    const env = { CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    await expect(
      Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_bad",
            orgId: "org_action_reject",
            time: "10:00:00",
            actor: "a@b.test",
            action: "agent_chat.open_pr:sess_1:https://github.com/org/repo/pull/99" as unknown as AuditActionName,
            outcome: "bad",
            tone: "ok",
          },
        })
      )
    ).rejects.toThrow(/Unlisted audit action name rejected/i);
  });

  it("Document noteId resolution: raw audit log omits filename; display shows title then 'Deleted document' after erase", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-doc-noteid-"));
    const tombstonesPath = join(
      await mkdtemp(join(tmpdir(), "clawql-t35-5-doc-tomb-")),
      "tombstones.json"
    );
    const orgId = "org_doc_noteid";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_ERASURE_TOMBSTONES_PATH: tombstonesPath,
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      await createOrg(
        {
          orgId,
          billingAdminTenantId: "usr_doc_admin",
          billingAdminEmail: "maya@acme.test",
          planId: "internal",
        },
        { ...env, CLAWQL_CREDITS_ENABLED: "1" }
      );
      const session = makeSession(orgId, "usr_doc_admin", "maya@acme.test", "Maya Lin");
      const filename = "Q4-Acquisition-Secret-Memo.txt";

      const uploaded = await Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename,
          contentType: "text/plain",
          bytes: Buffer.from("Confidential acquisition memo body\n", "utf8"),
          env,
        })
      );

      // Raw durable audit chain record must NOT contain the filename anywhere!
      const rawRecords = await Effect.runPromise(loadRawManagedAuditChainRecordsEffect({ orgId, env }));
      expect(rawRecords.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(rawRecords)).not.toContain(filename);
      // Even the decrypted outcome stores noteId rather than raw filename!
      const decRecords = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
      const uploadRec = decRecords.find((r) => r.action === "memory.upload");
      expect(uploadRec?.noteId).toBeTruthy();
      expect(uploadRec?.outcome).not.toContain(filename);

      // Console display resolves noteId to current filename!
      const beforeErase = await Effect.runPromise(
        listManagedAuditEffect({ orgId, requesterUserId: session.userId, env })
      );
      const displayUpload = beforeErase.entries.find((e) => e.action === "memory.upload");
      expect(displayUpload?.outcome).toContain(filename);
      expect(displayUpload?.documentTitle).toBe(filename);

      // Erase the single note -> displayed log & export immediately show "Deleted document"!
      await Effect.runPromise(
        eraseManagedMemorySubjectEffect({
          orgId,
          subject: uploaded.notePath,
          actor: session.email,
          session,
          acceptIrreversible: true,
          acceptAuditKept: true,
          env,
        })
      );

      const afterErase = await Effect.runPromise(
        listManagedAuditEffect({ orgId, requesterUserId: session.userId, env })
      );
      const afterUpload = afterErase.entries.find((e) => e.action === "memory.upload");
      expect(afterUpload?.outcome).not.toContain(filename);
      expect(afterUpload?.outcome).toContain(DELETED_DOCUMENT_LABEL);
      expect(afterUpload?.documentTitle).toBe(DELETED_DOCUMENT_LABEL);

      const exported = await Effect.runPromise(buildOrgAuditExportEffect({ session, env }));
      const expUpload = exported.payload.entries.find((e) => e.action === "memory.upload");
      expect(expUpload?.outcome).not.toContain(filename);
      expect(expUpload?.outcome).toContain(DELETED_DOCUMENT_LABEL);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("Legacy plain entries coexist cleanly alongside new v1 encrypted entries", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-legacy-"));
    const orgId = "org_legacy_mix";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      const chainPath = await Effect.runPromise(resolveManagedAuditChainPathEffect({ orgId, env }));
      const legacy = sealHashChainRecord(
        {
          id: "aud_legacy_1",
          orgId,
          time: "09:00:00",
          actor: "legacy@example.test",
          action: "settings.update",
          outcome: "Legacy plain row",
          tone: "ok" as const,
          writtenAt: "2026-01-01T09:00:00.000Z",
        },
        1,
        HASH_CHAIN_GENESIS
      );
      await rewriteAuditLog({ path: chainPath, orgId, env }, `${JSON.stringify(legacy)}\n`);

      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_v1_2",
            orgId,
            time: "09:05:00",
            actor: "new@example.test",
            action: "settings.update",
            outcome: "Encrypted v1 row",
            tone: "ok",
          },
        })
      );

      const listed = await Effect.runPromise(listManagedAuditEffect({ orgId, env }));
      expect(listed.chain.status).toBe("verified");
      expect(listed.chain.entries).toBe(2);
      expect(listed.entries.map((e) => e.outcome)).toContain("Legacy plain row");
      expect(listed.entries.map((e) => e.outcome)).toContain("Encrypted v1 row");
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("Encrypts local .jsonl files (impersonation, passkey-enrollments, local-inference-funnel) with per-org Vault key", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-jsonl-"));
    const orgId = "org_jsonl_crypto";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_SURFACE: "managed",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      await Effect.runPromise(
        recordPasskeyEnrollmentEffect(
          {
            at: new Date().toISOString(),
            userId: "usr_p1",
            email: "secret.enrollee@company.test",
            orgId,
            credentialId: "cred_xyz_999",
            label: "Alice Personal YubiKey",
            firstKey: true,
          },
          env
        )
      );
      const passkeyRaw = await readFile(
        join(home, "orgs", orgId, "Dashboard", "passkey-enrollments.jsonl"),
        "utf8"
      );
      expect(passkeyRaw).toContain('"cryptoVersion":"v1"');
      expect(passkeyRaw).not.toContain("secret.enrollee@company.test");
      expect(passkeyRaw).not.toContain("Alice Personal YubiKey");

      await Effect.runPromise(
        recordLocalInferenceFunnelEventEffect({ orgId, step: "pair", env })
      );
      const funnelRaw = await readFile(
        join(home, "orgs", orgId, "Dashboard", "local-inference-funnel.jsonl"),
        "utf8"
      );
      expect(funnelRaw).toContain('"cryptoVersion":"v1"');
      expect(funnelRaw).not.toContain('"step":"pair"');
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("Optional auditLogRetentionDays has NO default (undefined) and persists/clears without deleting anything", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-retention-"));
    const orgId = "org_retention_opt";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CONSOLE_ORIGIN: "https://console.example.test",
    };
    try {
      const initial = await Effect.runPromise(getManagedSettingsEffect({ orgId, env }));
      expect(initial.auditLogRetentionDays).toBeUndefined();

      const session = makeSession(orgId, "usr_ret", "ret@acme.test", "Ret Admin");
      const saved = await Effect.runPromise(
        saveManagedSettingsEffect({ session, patch: { auditLogRetentionDays: 365 }, env })
      );
      expect(saved.auditLogRetentionDays).toBe(365);

      const loaded = await Effect.runPromise(loadStoredSettingsEffect({ orgId, env }));
      expect(loaded?.auditLogRetentionDays).toBe(365);

      const cleared = await Effect.runPromise(
        saveManagedSettingsEffect({ session, patch: { auditLogRetentionDays: null }, env })
      );
      expect(cleared.auditLogRetentionDays).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("REQUIRED TESTS 1, 2, 3, & 6: org deletion leaves ZERO readable PII on disk/backups, hash chain still verifies after key destruction, tamper breaks verify, and restore replay re-destroys key", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-req1236-"));
    const backupDir = await mkdtemp(join(tmpdir(), "clawql-t35-5-backup-"));
    const tombstonesPath = join(
      await mkdtemp(join(tmpdir(), "clawql-t35-5-oob-")),
      "tombstones.json"
    );
    const orgId = "org_full_delete_crypto";
    const personName = "Zara Montgomery";
    const personEmail = "zara.montgomery@deletedco.example";
    const uploadedFilename = "TopSecret-Merger-Deck-2026.txt";

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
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
            subject: "sub_zara_1",
            email: personEmail,
            displayName: personName,
          });
          const prov = yield* ProvisionOrgService;
          yield* prov.provisionOrg({
            orgName: "Zara Delete Co",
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
      const session = makeSession(orgId, user.userId, personEmail, personName);

      // Upload a document + record an audit entry with name, email, and filename.
      await Effect.runPromise(
        uploadManagedMemoryFileEffect({
          session,
          filename: uploadedFilename,
          contentType: "text/plain",
          bytes: Buffer.from(`Prepared by ${personName} (${personEmail})\n`, "utf8"),
          env,
        })
      );
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_zara_action",
            orgId,
            time: "14:00:00",
            actor: `${personName} <${personEmail}>`,
            action: "agent_chat.open_pr",
            outcome: `Opened PR for ${uploadedFilename} by ${personName}`,
            tone: "ok",
          },
        })
      );

      // Take a pre-deletion backup of disk + Vault (for Required Test 6!).
      const vaultPreDeleteBackup = vault.snapshot();
      await cp(home, join(backupDir, "home-backup"), { recursive: true });
      const chainPath = await Effect.runPromise(resolveManagedAuditChainPathEffect({ orgId, env }));
      const backedUpChainText = await readAuditLogText({ path: chainPath, orgId, env });

      // Delete the organization via AccountDeletionService (exact deletion order!).
      const deleted = await runPaymentsEffect(
        Effect.gen(function* () {
          const svc = yield* AccountDeletionService;
          return yield* svc.deleteOrg({ clawqlUserId: user.userId, orgId, env });
        }),
        env
      );
      expect(deleted.status).toBe("completed");
      expect(deleted.wormWritten).toBe(true);

      // Confirm Vault key is gone!
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, env))).toBeNull();

      // REQUIRED TEST 1: Search the ENTIRE org disk tree & home (excluding unrelated Auth/identities for org-scoped delete) for name, email, filename!
      // For full erasure check, delete user's remaining identity or check org files + Payments audit + audit chain:
      const orgDirHits = await findReadableNeedlesOnDisk(join(home, "orgs", orgId), [
        personName,
        personEmail,
        uploadedFilename,
      ]);
      expect(orgDirHits).toEqual([]);
      const paymentsHits = await findReadableNeedlesOnDisk(join(home, "Payments"), [
        personName,
        personEmail,
        uploadedFilename,
      ]);
      expect(paymentsHits).toEqual([]);
      for (const needle of [personName, personEmail, uploadedFilename]) {
        const rows = await stateRowsContaining(needle, env);
        expect(rows.filter((path) => /^(orgs|Payments)\//.test(path))).toEqual([]);
      }

      // Confirm final entry is `org.delete_complete` and decrypted view shows cryptoShredded!
      const rawAfterDelete = await Effect.runPromise(
        loadRawManagedAuditChainRecordsEffect({ orgId, env })
      );
      expect(rawAfterDelete.at(-1)?.action).toBe("org.delete_complete");
      expect(isEncryptedAuditChainRecord(rawAfterDelete.at(-1))).toBe(true);

      const loadedAfterDelete = await Effect.runPromise(
        loadManagedAuditChainRecordsEffect({ orgId, env })
      );
      expect(loadedAfterDelete.every((r) => r.cryptoShredded === true)).toBe(true);
      expect(loadedAfterDelete[0]?.actor).toBe(CRYPTO_SHREDDED_ACTOR_PLACEHOLDER);
      expect(loadedAfterDelete[0]?.outcome).toBe(CRYPTO_SHREDDED_OUTCOME_PLACEHOLDER);

      // REQUIRED TEST 2: Hash chain STILL checks out AFTER Vault key is destroyed!
      const verified = await Effect.runPromise(verifyManagedAuditChainEffect({ orgId, env }));
      expect(verified.status).toBe("verified");
      expect(verified.entries).toBe(rawAfterDelete.length);

      // REQUIRED TEST 3: Tampering with ANY encrypted entry breaks verification!
      const originalChainText = await readAuditLogText({ path: chainPath, orgId, env });
      const lines = originalChainText.trim().split("\n");
      const firstObj = JSON.parse(lines[0]!) as Record<string, unknown>;
      firstObj.encryptedDetails = {
        ...(firstObj.encryptedDetails as Record<string, unknown>),
        ciphertext: "dGFtcGVyZWRfY2lwaGVydGV4dA==",
      };
      await rewriteAuditLog(
        { path: chainPath, orgId, env },
        `${[JSON.stringify(firstObj), ...lines.slice(1)].join("\n")}\n`
      );
      const tamperResult = await Effect.runPromise(verifyManagedAuditChainEffect({ orgId, env }));
      expect(tamperResult.status).toBe("failed");
      // Restore valid chain file for Test 6.
      await rewriteAuditLog({ path: chainPath, orgId, env }, originalChainText);

      // REQUIRED TEST 6: Restore old backup (disk + Vault snapshot) containing the deleted company
      // -> applyBackupErasureTombstonesEffect re-destroys Vault key on restore
      // -> audit log stays permanently unreadable while hash chain still verifies!
      const restoredHome = await mkdtemp(join(tmpdir(), "clawql-t35-5-restored-"));
      await cp(join(backupDir, "home-backup"), restoredHome, { recursive: true });
      vault.restore(vaultPreDeleteBackup);
      const restoredEnv: NodeJS.ProcessEnv = { ...env, CLAWQL_HOME: restoredHome };

      // Before replay, restored Vault had the key back.
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, restoredEnv))).not.toBeNull();

      // Replay tombstones on restore!
      const replayReport = await Effect.runPromise(
        applyBackupErasureTombstonesEffect({
          tombstonesPath,
          targetHome: restoredHome,
          env: restoredEnv,
        })
      );
      expect(replayReport.erasedOrgsApplied).toContain(orgId);
      expect(replayReport.vaultAuditKeysDestroyed).toContain(orgId);
      expect(await Effect.runPromise(readOrgAuditKeyEffect(orgId, restoredEnv))).toBeNull();

      // Copy the preserved audit chain back to verify that even with the old backup's audit chain,
      // it is permanently unreadable AND its hash chain still verifies!
      const restoredChainPath = await Effect.runPromise(
        resolveManagedAuditChainPathEffect({ orgId, env: restoredEnv })
      );
      await rewriteAuditLog(
        { path: restoredChainPath, orgId, env: restoredEnv },
        backedUpChainText
      );
      const restoredVerify = await Effect.runPromise(
        verifyManagedAuditChainEffect({ orgId, env: restoredEnv })
      );
      expect(restoredVerify.status).toBe("verified");
      const restoredRows = await Effect.runPromise(
        loadManagedAuditChainRecordsEffect({ orgId, env: restoredEnv })
      );
      expect(restoredRows.every((r) => r.cryptoShredded === true)).toBe(true);
      expect(JSON.stringify(restoredRows)).not.toContain(personName);
      expect(JSON.stringify(restoredRows)).not.toContain(personEmail);
      expect(JSON.stringify(restoredRows)).not.toContain(uploadedFilename);

      await rm(restoredHome, { recursive: true, force: true });
    } finally {
      await vault.close();
      await rm(home, { recursive: true, force: true });
      await rm(backupDir, { recursive: true, force: true });
    }
  });

  it("REQUIRED TEST 4: Company A's key CANNOT decrypt Company B's entries (AAD + distinct key)", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-req4-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_a1",
            orgId: "org_alpha",
            time: "10:00:00",
            actor: "alice@alpha.test",
            action: "settings.update",
            outcome: "Alpha secret",
            tone: "ok",
          },
        })
      );
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_b1",
            orgId: "org_beta",
            time: "10:00:00",
            actor: "bob@beta.test",
            action: "settings.update",
            outcome: "Beta secret",
            tone: "ok",
          },
        })
      );

      const keyA = await Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_alpha", env));
      const keyB = await Effect.runPromise(getOrCreateOrgAuditKeyEffect("org_beta", env));
      expect(keyA.equals(keyB)).toBe(false);

      const rawB = (await Effect.runPromise(loadRawManagedAuditChainRecordsEffect({ orgId: "org_beta", env })))[0]!;
      expect(isEncryptedAuditChainRecord(rawB)).toBe(true);
      if (!isEncryptedAuditChainRecord(rawB)) throw new Error("expected encrypted record");

      // Company A's key cannot decrypt Company B's entry.
      expect(() =>
        decryptAuditDetails(rawB.encryptedDetails, keyA, {
          entryId: rawB.entryId,
          orgId: "org_beta",
          seq: rawB.seq,
          action: rawB.action,
        })
      ).toThrow();

      // Even with Company B's key, Company A's orgId in AAD fails.
      expect(() =>
        decryptAuditDetails(rawB.encryptedDetails, keyB, {
          entryId: rawB.entryId,
          orgId: "org_alpha",
          seq: rawB.seq,
          action: rawB.action,
        })
      ).toThrow();
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("REQUIRED TEST 5: Vault down > 10 minutes fails audit write -> T45 approvals refused while reject and stop still work", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-req5-"));
    const orgId = "org_t45_vault_down";
    let now = 1_750_000_000_000;
    setAuditKeyClockForTests(() => now);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_E2E_HARNESS: "1",
      CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: "1",
      CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS: "2000",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };

    try {
      // Prime the RAM cache with one successful audit write while Vault is up.
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_prime",
            orgId,
            time: "11:00:00",
            actor: "dana@example.test",
            action: "settings.update",
            outcome: "Primed key cache",
            tone: "ok",
          },
        })
      );

      // Take Vault down. Within 10 minutes, RAM cache still allows writes.
      vault.setDown(true);
      now += 5 * 60_000;
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_within_10m",
            orgId,
            time: "11:05:00",
            actor: "dana@example.test",
            action: "settings.update",
            outcome: "Still within 10-min cache",
            tone: "ok",
          },
        })
      );

      // Advance clock past 10 minutes without Vault reachability -> MUST FAIL CLOSED!
      now += AUDIT_KEY_OUTAGE_CACHE_MAX_MS;

      const park = async (sessionId: string, permissionId: string) => {
        const args = { path: "README.md" };
        await Effect.runPromise(
          mutateAgentChatJournalEffect({
            orgId,
            env,
            mutate: (sessions) => {
              const created = createAgentChatSession({
                title: "T45 Vault outage",
                codingAgent: "Cursor",
                providerId: "cursor",
                providerLabel: "Cursor",
                modelId: "Agent default",
              });
              const next = {
                ...created,
                id: sessionId,
                status: "waiting_approval" as const,
                pendingPermission: {
                  id: permissionId,
                  prompt: "Run build",
                  createdAt: new Date().toISOString(),
                  argumentDigest: permissionArgumentDigest(args),
                  wormEntryId: null,
                  argumentsJson: JSON.stringify(args),
                  decision: null,
                  decidedBy: null,
                  decidedAt: null,
                },
              };
              return { sessions: replaceAgentChatSession(sessions, next), result: true };
            },
          })
        );
      };

      // 1) Agent Chat approval MUST be refused!
      await park("acs_vault_allow", "perm_vault_allow");
      await expect(
        Effect.runPromise(
          decideAgentChatPermissionEffect({
            permissionId: "perm_vault_allow",
            decision: "allow-once",
            orgId,
            actor: "dana@example.test",
            env,
          })
        )
      ).rejects.toThrow("We could not record this approval, so nothing was run. Try again.");
      const stillPending = await Effect.runPromise(
        getAgentChatSessionEffect({ id: "acs_vault_allow", orgId, env })
      );
      expect(stillPending?.pendingPermission?.decision ?? null).toBeNull();

      // 2) Review approval MUST also be refused!
      const orgHome = await Effect.runPromise(resolveDashboardManagedHomeEffect({ orgId, env }));
      const parkedReview = await parkMandateExecute({
        operationId: "patchItem",
        args: { id: "t35-5-review" },
        risk: { level: "HIGH", policy: "mandate", source: "spec-default", reason: "t45" },
        home: orgHome,
      });
      const reviewExit = await Effect.runPromiseExit(
        decideManagedReviewEffect({
          id: parkedReview.executionId,
          kind: "change",
          decision: "approve",
          operatorId: "user_dana",
          orgId,
          env,
        })
      );
      expect(reviewExit._tag).toBe("Failure");
      if (reviewExit._tag === "Failure") {
        expect(effectExitFailureMessage(reviewExit, "")).toContain(
          "We could not record this approval, so nothing was run. Try again."
        );
      }
      expect((await loadPendingExecution(parkedReview.executionId, orgHome))?.status).toBe("pending");

      // 3) Reject MUST still work!
      await park("acs_vault_reject", "perm_vault_reject");
      const rejected = await Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId: "perm_vault_reject",
          decision: "reject-once",
          orgId,
          actor: "dana@example.test",
          env,
        })
      );
      expect(rejected.lastPermissionDecision?.decision).toBe("reject-once");

      // 4) Stop MUST still work!
      await park("acs_vault_stop", "perm_vault_stop");
      const stopped = await Effect.runPromise(
        stopAgentChatTurnEffect({
          sessionId: "acs_vault_stop",
          orgId,
          actor: "dana@example.test",
          env,
        })
      );
      expect(stopped.messages.some((m) => m.text === "Stop requested.")).toBe(true);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("REQUIRED TEST 7: Two servers write the first audit entry concurrently -> one key (cas:0 race resolved) and one valid hash chain", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-req7-"));
    const orgId = "org_two_servers_first_write";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      // Simulate two servers starting with empty caches and racing on the very first write.
      resetOrgAuditKeyCacheForTests();
      const [keyA, keyB] = await Promise.all([
        Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env)),
        Effect.runPromise(getOrCreateOrgAuditKeyEffect(orgId, env)),
      ]);
      expect(keyA.equals(keyB)).toBe(true);
      expect(vault.getCreateCount(`clawql/orgs/${orgId}/audit-key`)).toBe(1);
      expect(vault.getCasConflicts()).toBeGreaterThanOrEqual(1);

      const [r1, r2] = await Promise.all([
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_srv_a",
              orgId,
              time: "15:00:00",
              actor: "server-a@acme.test",
              action: "settings.update",
              outcome: "Write from server A",
              tone: "ok",
            },
          })
        ),
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_srv_b",
              orgId,
              time: "15:00:01",
              actor: "server-b@acme.test",
              action: "settings.update",
              outcome: "Write from server B",
              tone: "ok",
            },
          })
        ),
      ]);

      expect(new Set([r1.seq, r2.seq])).toEqual(new Set([1, 2]));
      const verified = await Effect.runPromise(verifyManagedAuditChainEffect({ orgId, env }));
      expect(verified.status).toBe("verified");
      expect(verified.entries).toBe(2);

      const decrypted = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
      expect(decrypted.map((r) => r.actor).sort()).toEqual([
        "server-a@acme.test",
        "server-b@acme.test",
      ]);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("REVIEW ITEM 2: Late audit write from a second server AFTER org deletion FAILS and Vault STILL has NO key (404)", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-item2-"));
    const tombstonesPath = join(
      await mkdtemp(join(tmpdir(), "clawql-t35-5-item2-oob-")),
      "tombstones.json"
    );
    const orgId = "org_late_write_after_delete";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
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
            subject: "sub_late_write",
            email: "late@deleted.test",
            displayName: "Late Writer",
          });
          const prov = yield* ProvisionOrgService;
          yield* prov.provisionOrg({
            orgName: "Late Write Co",
            orgId,
            ownerEmail: "late@deleted.test",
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

      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_before_del",
            orgId,
            time: "10:00:00",
            actor: "late@deleted.test",
            action: "settings.update",
            outcome: "Before delete",
            tone: "ok",
          },
        })
      );

      await runPaymentsEffect(
        Effect.gen(function* () {
          const svc = yield* AccountDeletionService;
          return yield* svc.deleteOrg({ clawqlUserId: user.userId, orgId, env });
        }),
        env
      );

      // Simulate second server with cold RAM cache attempting a late audit write after deletion.
      resetOrgAuditKeyCacheForTests();
      await expect(
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_late_second_server",
              orgId,
              time: "10:05:00",
              actor: "late@deleted.test",
              action: "settings.update",
              outcome: "Late write after deletion",
              tone: "ok",
            },
          })
        )
      ).rejects.toThrow(/deleted organization/i);

      // Vault MUST STILL have NO key (404)!
      expect(vault.hasKey(`clawql/orgs/${orgId}/audit-key`)).toBe(false);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("REVIEW ITEM 3: Missing Vault key when org already has encrypted entries NEVER creates a replacement key and emits critical alert", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-item3-"));
    const orgId = "org_existing_encrypted_missing_key";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    const alerts: AuditCryptoCriticalAlert[] = [];
    const unregister = registerAuditCryptoAlertHook((a) => alerts.push(a));
    try {
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_first_v1",
            orgId,
            time: "11:00:00",
            actor: "admin@existing.test",
            action: "settings.update",
            outcome: "First encrypted entry",
            tone: "ok",
          },
        })
      );
      expect(vault.getCreateCount(`clawql/orgs/${orgId}/audit-key`)).toBe(1);

      // Simulate accidental/unauthorized Vault key removal with NO deletion record.
      vault.deleteKey(`clawql/orgs/${orgId}/audit-key`);
      resetOrgAuditKeyCacheForTests();

      await expect(
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_second_must_fail",
              orgId,
              time: "11:01:00",
              actor: "admin@existing.test",
              action: "settings.update",
              outcome: "Must fail rather than orphan first entry",
              tone: "ok",
            },
          })
        )
      ).rejects.toThrow(/already has encrypted audit entries/i);

      expect(vault.getCreateCount(`clawql/orgs/${orgId}/audit-key`)).toBe(1);
      expect(vault.hasKey(`clawql/orgs/${orgId}/audit-key`)).toBe(false);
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
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("REVIEW ITEM 4: Vault temporarily down displays 'Temporarily unavailable' (NOT 'key destroyed') and audit export returns 503", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-item4-"));
    const orgId = "org_vault_temp_down";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    try {
      await createOrg(
        {
          orgId,
          billingAdminTenantId: "usr_item4_admin",
          billingAdminEmail: "admin@tempdown.test",
          planId: "internal",
        },
        { ...env, CLAWQL_CREDITS_ENABLED: "1" }
      );
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_temp_down_1",
            orgId,
            time: "12:00:00",
            actor: "admin@tempdown.test",
            action: "settings.update",
            outcome: "Saved settings",
            tone: "ok",
          },
        })
      );

      // Simulate Vault unreachable with cold RAM cache (or outage > 10 min) on a non-deleted org.
      resetOrgAuditKeyCacheForTests();
      vault.setDown(true);

      const listed = await Effect.runPromise(listManagedAuditEffect({ orgId, env }));
      expect(listed.entries.length).toBeGreaterThanOrEqual(1);
      expect(listed.entries[0]?.actor).toBe(VAULT_UNAVAILABLE_ACTOR_PLACEHOLDER);
      expect(listed.entries[0]?.outcome).toBe(VAULT_UNAVAILABLE_OUTCOME_PLACEHOLDER);
      expect(listed.entries[0]?.outcome).not.toMatch(/destroyed|permanently unreadable/i);

      const session = makeSession(orgId, "usr_item4_admin", "admin@tempdown.test", "Temp Admin");
      const exportErr = await Effect.runPromise(
        buildOrgAuditExportEffect({ session, env }).pipe(Effect.flip)
      );
      expect(exportErr).toBeInstanceOf(AuditExportError);
      expect(exportErr.status).toBe(503);
      expect(exportErr.code).toBe("vault_unavailable");
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("REVIEW ITEM 4b: Key EXISTS for live org + corrupt ciphertext displays 'Could not be decrypted' (NOT 'Key destroyed'), alerts, and reports in export", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-item4b-"));
    const orgId = "org_live_corrupt_entry";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      VAULT_ADDR: vault.addr,
      VAULT_TOKEN: vault.token,
    };
    const alerts: AuditCryptoCriticalAlert[] = [];
    const unregister = registerAuditCryptoAlertHook((a) => alerts.push(a));
    try {
      await createOrg(
        {
          orgId,
          billingAdminTenantId: "usr_item4b_admin",
          billingAdminEmail: "admin@corrupt.test",
          planId: "internal",
        },
        { ...env, CLAWQL_CREDITS_ENABLED: "1" }
      );
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_good_1",
            orgId,
            time: "12:00:00",
            actor: "admin@corrupt.test",
            action: "settings.update",
            outcome: "Healthy entry",
            tone: "ok",
          },
        })
      );
      await Effect.runPromise(
        appendManagedAuditChainEntryEffect({
          env,
          entry: {
            id: "aud_bad_2",
            orgId,
            time: "12:01:00",
            actor: "admin@corrupt.test",
            action: "settings.update",
            outcome: "Entry whose ciphertext will be corrupted",
            tone: "ok",
          },
        })
      );

      // Corrupt the second entry's ciphertext while the org's Vault key STILL EXISTS!
      const chainPath = await Effect.runPromise(resolveManagedAuditChainPathEffect({ orgId, env }));
      const lines = (await readAuditLogText({ path: chainPath, orgId, env })).trim().split("\n");
      const secondObj = JSON.parse(lines[1]!) as Record<string, unknown>;
      secondObj.encryptedDetails = {
        ...(secondObj.encryptedDetails as Record<string, unknown>),
        ciphertext: "Y29ycnVwdGVkX2NpcGhlcnRleHQ=",
      };
      await rewriteAuditLog(
        { path: chainPath, orgId, env },
        `${lines[0]}\n${JSON.stringify(secondObj)}\n`
      );

      const listed = await Effect.runPromise(listManagedAuditEffect({ orgId, env }));
      const badRow = listed.entries.find((e) => e.id === "aud_bad_2");
      expect(badRow?.actor).toBe(DECRYPTION_FAILED_ACTOR_PLACEHOLDER);
      expect(badRow?.outcome).toBe(DECRYPTION_FAILED_OUTCOME_PLACEHOLDER);
      expect(badRow?.decryptionFailed).toBe(true);
      expect(badRow?.outcome).not.toMatch(/key destroyed|permanently unreadable/i);

      expect(
        alerts.some(
          (a) =>
            a.level === "critical" &&
            a.event === "audit_entry_decryption_failed" &&
            a.orgId === orgId
        )
      ).toBe(true);

      const session = makeSession(orgId, "usr_item4b_admin", "admin@corrupt.test", "Admin");
      const exported = await Effect.runPromise(buildOrgAuditExportEffect({ session, env }));
      expect(exported.payload.manifest.decryptionFailureCount).toBe(1);
      const expBad = exported.payload.entries.find((e) => e.id === "aud_bad_2");
      expect(expBad?.decryptionFailed).toBe(true);
      expect(expBad?.cryptoShredded).toBeUndefined();
      expect(expBad?.outcome).toBe(DECRYPTION_FAILED_OUTCOME_PLACEHOLDER);
    } finally {
      unregister();
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("REVIEW ITEM 5: Crash immediately AFTER writing deletion record & destroying key (before completing job) refuses late writes, keeps Vault 404, and resumes cleanly", async () => {
    const vault = await startVaultKv2Stub();
    const home = await mkdtemp(join(tmpdir(), "clawql-t35-5-item5-crash-"));
    const tombstonesPath = join(
      await mkdtemp(join(tmpdir(), "clawql-t35-5-item5-oob-")),
      "tombstones.json"
    );
    const orgId = "org_crash_after_key_destroy";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CREDITS_ENABLED: "1",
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
            subject: "sub_crash_test",
            email: "crash@deleted.test",
            displayName: "Crash Tester",
          });
          const prov = yield* ProvisionOrgService;
          yield* prov.provisionOrg({
            orgName: "Crash Co",
            orgId,
            ownerEmail: "crash@deleted.test",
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
            id: "aud_pre_crash",
            orgId,
            time: "13:00:00",
            actor: "crash@deleted.test",
            action: "settings.update",
            outcome: "Before crash-test deletion",
            tone: "ok",
          },
        })
      );

      // Inject a crash RIGHT AFTER destroyOrgAuditKeyEffect (when PaymentAuditService.appendEntry runs)!
      let failOnce = true;
      let capturedJobId = "";
      const crashingAuditLayer = Layer.succeed(
        PaymentAuditService,
        PaymentAuditService.of({
          appendEntry: () => {
            if (failOnce) {
              failOnce = false;
              return Effect.fail(new Error("simulated crash right after key destroy") as never);
            }
            return Effect.succeed({
              ts: new Date().toISOString(),
              category: "payment",
              action: "ACCOUNT_DELETED",
              summary: "ok",
              payload: { provider: "billing", tenant_id: "t" },
              seq: 1,
              prev_hash: "0".repeat(64),
              hash: "1".repeat(64),
            });
          },
          list: () => Effect.succeed([]),
          listRecords: () => Effect.succeed([]),
          verify: () =>
            Effect.succeed({ ok: true, records: 0, head_hash: "0".repeat(64), issues: [] }),
        })
      );
      const supabaseStub = Layer.succeed(
        SupabaseAuthService,
        SupabaseAuthService.of({
          verifyAccessToken: () => Effect.die("unused"),
          deleteAuthUser: () => Effect.void,
        })
      );
      const stripeLayer = Layer.succeed(
        StripeBillingService,
        StripeBillingService.of({
          setup: () => Effect.die("unused"),
          createCustomer: () => Effect.die("unused"),
          createSubscription: () => Effect.die("unused"),
          createInvoice: () => Effect.die("unused"),
          createPortalSession: () => Effect.die("unused"),
          createCheckoutSession: () => Effect.die("unused"),
          createCheckoutSessionWithVerifiedUser: () => Effect.die("unused"),
          deleteCustomer: () => Effect.void,
        })
      );
      const deps = Layer.mergeAll(
        identityStoreLiveLayer(env),
        orgCreditsLiveLayer(env),
        issuedApiKeyStoreLiveLayer(env),
        crashingAuditLayer,
        stripeLayer,
        supabaseStub,
        accountDeletionJobStoreLiveLayer(env)
      );
      const deletionLayer = Layer.mergeAll(
        accountDeletionLiveLayer().pipe(Layer.provide(deps)),
        deps
      );

      // Attempt 1 crashes right after writing deletion record + destroying Vault key!
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            const svc = yield* AccountDeletionService;
            return yield* svc.deleteOrg({ clawqlUserId: user.userId, orgId, env });
          }).pipe(Effect.provide(deletionLayer))
        )
      ).rejects.toThrow(/simulated crash right after key destroy/);

      // Even though job is NOT marked completed yet, Vault key is gone AND deletion record IS already written!
      expect(vault.hasKey(`clawql/orgs/${orgId}/audit-key`)).toBe(false);

      // Simulate a late audit write from a second server/gateway right during the crash window!
      resetOrgAuditKeyCacheForTests();
      await expect(
        Effect.runPromise(
          appendManagedAuditChainEntryEffect({
            env,
            entry: {
              id: "aud_late_during_crash_window",
              orgId,
              time: "13:01:00",
              actor: "late@deleted.test",
              action: "settings.update",
              outcome: "Must be refused during crash window",
              tone: "ok",
            },
          })
        )
      ).rejects.toThrow(/deleted organization/i);
      expect(vault.hasKey(`clawql/orgs/${orgId}/audit-key`)).toBe(false);

      // Re-running deletion resumes idempotently and finishes cleanly!
      const resumed = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* AccountDeletionService;
          const res = yield* svc.deleteOrg({ clawqlUserId: user.userId, orgId, env });
          capturedJobId = res.jobId;
          return res;
        }).pipe(Effect.provide(deletionLayer))
      );
      expect(capturedJobId).toBeTruthy();
      expect(resumed.status).toBe("completed");
      expect(resumed.wormWritten).toBe(true);
      expect(vault.hasKey(`clawql/orgs/${orgId}/audit-key`)).toBe(false);
    } finally {
      await new Promise((r) => setTimeout(r, 100));
      await vault.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
