/**
 * Per-company crypto-shredded append-only audit log primitives (T35-5).
 *
 * Key model:
 *   - One random 256-bit AES-GCM key per organization stored in HashiCorp Vault
 *     KV v2 at `secret/data/clawql/orgs/<orgId>/audit-key` (never shared across
 *     organizations, never written to Postgres, disk, logs, exports, or backups).
 *   - Lazy creation before the first entry uses Vault KV v2 check-and-set
 *     (`cas: 0`). When two servers race on first write, the loser receives
 *     Vault's CAS conflict (HTTP 400/409) and reads the winner's key so both
 *     servers use one single key.
 *   - Destroyed keys NEVER come back: before creating a new key (`cas: 0`),
 *     verifies the org has NO company deletion record (`clawql_erasure_tombstones`,
 *     out-of-band tombstones store, or `Auth/account-deletion-jobs.json`).
 *   - Missing key with existing encrypted entries NEVER creates a new key:
 *     emits a structured critical alert and fails closed rather than silently
 *     orphaning prior entries.
 *   - Server RAM cache keeps `{ key, cachedAtMs }` to tolerate brief Vault
 *     outages for up to 10 minutes (`AUDIT_KEY_OUTAGE_CACHE_MAX_MS`). After 10
 *     minutes without Vault reachability (or with no cached key), audit writes
 *     FAIL CLOSED — never falling back to plaintext.
 *   - Distinguishes temporary Vault outage (`vault_unavailable`) from permanent
 *     key destruction (`key_destroyed`).
 *   - Company deletion destroys EVERY version and metadata via
 *     `DELETE /v1/secret/metadata/clawql/orgs/<orgId>/audit-key`, confirms
 *     metadata is gone (HTTP 404), and clears the key from server RAM.
 *   - Emits a structured critical alert if key metadata is destroyed or missing
 *     without a matching company deletion record.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Context, Data, Effect, Layer } from "effect";
import pg from "pg";
import { surviveLostPgConnection } from "./pg-pool-errors.js";

import { sealHashChainRecord, type HashChainLink } from "../hash-chain/index.js";
import { readJsonObjectFile } from "./atomic-json-file.js";
import {
  appendPostgresAuditChainRecordEffect,
  listPostgresErasureTombstonesEffect,
  loadPostgresAuditChainRecordsEffect,
  resolveStateHome,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
} from "./postgres-json-state.js";

/** Maximum Vault outage window during which a RAM-cached key may still be used (10 minutes). */
export const AUDIT_KEY_OUTAGE_CACHE_MAX_MS = 10 * 60_000;

export const AUDIT_CRYPTO_VERSION = "v1" as const;

export const AUDIT_SEVERITIES = ["ok", "warn", "danger"] as const;
export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number];

/**
 * Closed allowlist of fixed static audit action names.
 * No dynamic suffixes, emails, thread IDs, filenames, URLs, or free text may
 * ever appear in `action`.
 */
export const AUDIT_ACTION_NAMES = [
  // Organization lifecycle, billing, settings, policy
  "org.delete",
  "org.delete_complete",
  "org.export",
  "org.audit_export",
  "settings.update",
  "data_policy.update",
  "billing.limits",
  // Team, sessions, passkeys, support impersonation
  "team.invite",
  "team.invite.revoke",
  "team.invite.accept",
  "team.member.role",
  "team.member.remove",
  "session.idle",
  "session.max",
  "session.end",
  "session.end_others",
  "session.end_all",
  "passkey.enroll",
  "passkey.revoke",
  "passkey.recovery.request",
  "passkey.recovery.cancel",
  "passkey.recovery.complete",
  "support.impersonation.start",
  "support.impersonation.stop",
  // Connections, secrets manager, keys, inference, runners
  "connection.add",
  "connection.add_account",
  "connection.rotate",
  "connection.remove_account",
  "secrets_manager.configure",
  "secrets_manager.disconnect",
  "secrets_manager.import",
  "api_key.ai_provider",
  "key.issue",
  "key.revoke",
  "local_inference.remove",
  "local_inference.step",
  "runner.issue",
  "runner.pair",
  "runner.revoke",
  "runner.rename",
  // Documents & memory
  "document.upload",
  "document.erase",
  "memory.upload",
  "memory.upload_local_only",
  "memory.erase",
  "memory.visibility.change",
  "memory.private.delete",
  // Agent Chat
  "agent_chat.turn",
  "agent_chat.turn_failed",
  "agent_chat.turn_stopped",
  "agent_chat.cloud_turn",
  "agent_chat.cloud_turn_failed",
  "agent_chat.local_turn",
  "agent_chat.local_turn_failed",
  "agent_chat.unavailable",
  "agent_chat.thought",
  "agent_chat.tool",
  "agent_chat.checkpoint",
  "agent_chat.console_restart",
  "agent_chat.permission_parked",
  "agent_chat.permission_decided",
  "agent_chat.permission_not_delivered",
  "agent_chat.open_pr_parked",
  "agent_chat.open_pr",
  "agent_chat.revert_turn",
  "agent_chat.setup",
  "agent_chat.check",
  "agent_chat.shell",
  "agent_chat.dev_server.start",
  "agent_chat.dev_server_decision",
  "agent_chat.preview.start",
  "agent_chat.preview_decision",
  "agent_chat.terminal",
  "agent_chat.terminal_decision",
  "agent_chat.save_to_memory",
  "agent_chat.rename_session",
  "agent_chat.set_memory_enabled",
  "agent_chat.archive_session",
  "agent_chat.delete_session",
  "agent_chat.fork_session",
  "agent_chat.delegate_session",
  "agent_chat.create_guest_link",
  "agent_chat.revoke_guest_link",
  "agent_chat.acp_agent.register",
  "agent_chat.automation_create",
  "agent_chat.automation_trigger",
  "agent_chat.repository.add",
  "agent_chat.repository.remove",
  "agent_chat.repository.commands",
  "agent_chat.repository.include_paths",
  "agent_chat.repository.mcp",
  "agent_chat.repository.evict_base",
  // Review & gateway policy
  "review.change_approve",
  "review.change_decline",
  "review.change_decline_block",
  "review.change_unblock",
  "review.change_mark_applied",
  "review.change_mark_not_applied",
  "review.change_retry_with_key",
  "review.source_approve",
  "review.source_decline",
  "policy.deny",
  // Agent tool calls through the gateway
  "tool.call",
  "tool.refused",
  "tool.held",
  "tool.result",
  // Generic append action for chain tests
  "audit.append",
] as const;

export type AuditActionName = (typeof AUDIT_ACTION_NAMES)[number];

export const AUDIT_ACTION_NAME_SET: ReadonlySet<string> = new Set<string>(AUDIT_ACTION_NAMES);

export function isAuditActionName(value: unknown): value is AuditActionName {
  return typeof value === "string" && AUDIT_ACTION_NAME_SET.has(value);
}

export class AuditCryptoError extends Data.TaggedError("AuditCryptoError")<{
  readonly code:
    | "invalid_action"
    | "invalid_org_id"
    | "org_deleted"
    | "deletion_check_failed"
    | "existing_entries_check_failed"
    | "key_missing_for_existing_entries"
    | "vault_not_configured"
    | "vault_key_unavailable"
    | "vault_destroy_failed"
    | "invalid_key"
    | "encrypt_failed"
    | "decrypt_failed";
  readonly reason: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.reason;
  }
}

export type AuditCryptoCriticalAlertEvent =
  | "audit_key_missing_with_existing_encrypted_entries"
  | "vault_key_destroyed_without_deletion_record"
  | "audit_entry_decryption_failed";

export type AuditCryptoCriticalAlert = {
  readonly level: "critical";
  readonly event: AuditCryptoCriticalAlertEvent;
  readonly orgId: string;
  readonly secretKind?: "audit-key" | "connection-secrets";
  readonly detail: string;
  readonly timestamp: string;
};

export type AuditCryptoAlertHook = (alert: AuditCryptoCriticalAlert) => void;

const alertHooks = new Set<AuditCryptoAlertHook>();

export type CrossStoreEncryptedEntriesChecker = (
  orgId: string,
  env: NodeJS.ProcessEnv
) => Promise<boolean> | boolean;

const crossStoreCheckers = new Set<CrossStoreEncryptedEntriesChecker>();

/**
 * Register an additional cross-store checker (for example, an in-process WORM
 * trail backend) consulted by `getOrCreateOrgAuditKeyEffect` before creating a
 * Vault audit key. Any thrown error fails closed and refuses key creation.
 */
export function registerCrossStoreEncryptedEntriesChecker(
  checker: CrossStoreEncryptedEntriesChecker
): () => void {
  crossStoreCheckers.add(checker);
  return () => {
    crossStoreCheckers.delete(checker);
  };
}

/** Register an operator alert hook for critical audit-crypto security alerts. */
export function registerAuditCryptoAlertHook(hook: AuditCryptoAlertHook): () => void {
  alertHooks.add(hook);
  return () => {
    alertHooks.delete(hook);
  };
}

export function emitAuditCryptoCriticalAlert(input: {
  readonly event: AuditCryptoCriticalAlertEvent;
  readonly orgId: string;
  readonly secretKind?: "audit-key" | "connection-secrets";
  readonly detail: string;
}): AuditCryptoCriticalAlert {
  const alert: AuditCryptoCriticalAlert = {
    level: "critical",
    event: input.event,
    orgId: input.orgId,
    ...(input.secretKind ? { secretKind: input.secretKind } : {}),
    detail: input.detail,
    timestamp: new Date(clockNowMs()).toISOString(),
  };
  console.error(JSON.stringify(alert));
  for (const hook of alertHooks) {
    try {
      hook(alert);
    } catch {
      // Never let an alert listener break fail-closed security logic.
    }
  }
  return alert;
}

export function assertAuditActionName(action: string): AuditActionName {
  if (!isAuditActionName(action)) {
    throw new AuditCryptoError({
      code: "invalid_action",
      reason: `Unlisted audit action name rejected: ${JSON.stringify(action)}`,
    });
  }
  return action;
}

export function assertAuditActionNameEffect(
  action: string
): Effect.Effect<AuditActionName, AuditCryptoError> {
  return Effect.try({
    try: () => assertAuditActionName(action),
    catch: (cause) =>
      cause instanceof AuditCryptoError
        ? cause
        : new AuditCryptoError({
            code: "invalid_action",
            reason: String(cause),
            cause,
          }),
  });
}

export function normalizeAuditSeverity(
  tone: "ok" | "warn" | "danger" | "neutral" | string | undefined
): AuditSeverity {
  if (tone === "warn" || tone === "danger") return tone;
  return "ok";
}

export type EncryptedAuditDetailsEnvelope = {
  readonly alg: "aes-256-gcm";
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
};

export type AuditDetailsAad = {
  readonly entryId: string;
  readonly orgId: string;
  readonly seq?: number;
  readonly action?: string;
};

export type AuditEncryptedPayload = {
  readonly actor: string;
  readonly outcome: string;
  readonly noteId?: string;
  readonly target?: string;
  readonly privateOwnerUserId?: string;
  readonly privateItem?: boolean;
  readonly details?: Record<string, unknown>;
};

export type SealedEncryptedAuditRecord = HashChainLink & {
  readonly id: string;
  readonly entryId: string;
  readonly orgId: string;
  readonly timestamp: string;
  readonly writtenAt: string;
  readonly time: string;
  readonly action: AuditActionName;
  readonly result: AuditSeverity;
  readonly severity: AuditSeverity;
  readonly tone: AuditSeverity;
  readonly cryptoVersion: typeof AUDIT_CRYPTO_VERSION;
  readonly encryptedDetails: EncryptedAuditDetailsEnvelope;
  readonly prevHash: string;
};

export type AuditKeyCacheEntry = {
  readonly key: Buffer;
  readonly cachedAtMs: number;
  readonly version: number;
};

export type OrgAuditKeyReadResult =
  | { readonly status: "available"; readonly key: Buffer }
  | { readonly status: "key_destroyed" }
  | { readonly status: "key_missing_unexpected" }
  | { readonly status: "vault_unavailable"; readonly reason: string };

export type GetOrCreateOrgAuditKeyOptions = {
  /**
   * Internal-only override used by `AccountDeletionService.finalize` when
   * writing the final zero-PII `org.delete_complete` marker right before
   * destroying the org's Vault audit key (for orgs with zero prior entries).
   */
  readonly allowCreateForDeleteComplete?: boolean;
  /** Optional caller-supplied check for pre-existing `v1` encrypted entries. */
  readonly hasExistingEncryptedEntries?: () => Promise<boolean> | boolean;
  /**
   * Use a key read from Vault this recently without asking again. For callers that write
   * many entries. Default 0. After a company is deleted, another process can still seal an
   * entry with the destroyed key for this long; nobody can read it.
   */
  readonly reuseKeyMs?: number;
};

const DEFAULT_K8S_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const DEFAULT_VAULT_REQUEST_TIMEOUT_MS = 5_000;
const TOMBSTONE_ENVELOPE_FORMAT = "clawql-tombstones-enc-v1" as const;
const TOMBSTONE_ENVELOPE_AAD = Buffer.from(TOMBSTONE_ENVELOPE_FORMAT, "utf8");
const TOMBSTONE_SCRYPT_PARAMS = { N: 16_384, r: 8, p: 1 } as const;

type CachedVaultToken = {
  readonly vaultBase: string;
  readonly role: string;
  readonly token: string;
  readonly expiresAtMs: number;
};

let cachedK8sToken: CachedVaultToken | undefined;
const ramAuditKeyCache = new Map<string, AuditKeyCacheEntry>();
const devEphemeralAuditKeys = new Map<string, Buffer>();
const devDestroyedOrgs = new Set<string>();
let devFallbackSeed: Buffer | null = null;
let clockNowMs: () => number = () => Date.now();

/** Test helper: override the clock used for the 10-minute RAM cache TTL. */
export function setAuditKeyClockForTests(fn: (() => number) | null): void {
  clockNowMs = fn ?? (() => Date.now());
}

/** Test helper: clear in-memory audit key caches and dev destroyed markers. */
export function resetOrgAuditKeyCacheForTests(): void {
  ramAuditKeyCache.clear();
  devEphemeralAuditKeys.clear();
  devDestroyedOrgs.clear();
  cachedK8sToken = undefined;
  devFallbackSeed = null;
  clockNowMs = () => Date.now();
}

/** Inspect cache entry for an org (tests/diagnostics — never returns raw key). */
export function getOrgAuditKeyCacheMetaForTests(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): { readonly cachedAtMs: number; readonly version: number } | null {
  const key = cacheKey(orgId, env);
  const hit = ramAuditKeyCache.get(key);
  return hit ? { cachedAtMs: hit.cachedAtMs, version: hit.version } : null;
}

function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function kubernetesJwt(env: NodeJS.ProcessEnv): string | undefined {
  const inline = env.VAULT_KUBERNETES_JWT?.trim();
  if (inline) return inline;
  const path = env.VAULT_KUBERNETES_TOKEN_PATH?.trim() || DEFAULT_K8S_TOKEN_PATH;
  try {
    const jwt = readFileSync(path, "utf8").trim();
    return jwt || undefined;
  } catch {
    return undefined;
  }
}

export function hashicorpAuditVaultConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.VAULT_ADDR?.trim()) return false;
  if (env.VAULT_KUBERNETES_ROLE?.trim() && kubernetesJwt(env)) return true;
  return Boolean(env.VAULT_TOKEN?.trim());
}

export function isVaultAddressConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VAULT_ADDR?.trim());
}

export function isHostedProductionAuditVaultRequired(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (envTruthy(env.CLAWQL_E2E_HARNESS)) return false;
  const node = (env.NODE_ENV ?? "").trim().toLowerCase();
  const claw = (env.CLAWQL_ENV ?? "").trim().toLowerCase();
  const prod = node === "production" || claw === "production" || claw === "prod";
  return prod && envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT);
}

function normalizeOrgId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed.startsWith(".") ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new AuditCryptoError({
      code: "invalid_org_id",
      reason: `Invalid orgId for audit crypto: ${JSON.stringify(raw)}`,
    });
  }
  return trimmed;
}

function vaultBaseUrl(env: NodeJS.ProcessEnv): string {
  return env.VAULT_ADDR!.trim().replace(/\/$/, "");
}

function cacheKey(orgId: string, env: NodeJS.ProcessEnv): string {
  const base = env.VAULT_ADDR?.trim().replace(/\/$/, "") ?? "dev";
  return `${base}|${orgId}`;
}

export function orgAuditKeyVaultDataPath(orgId: string): string {
  return `secret/data/clawql/orgs/${encodeURIComponent(orgId)}/audit-key`;
}

export function orgAuditKeyVaultMetadataPath(orgId: string): string {
  return `secret/metadata/clawql/orgs/${encodeURIComponent(orgId)}/audit-key`;
}

export function orgConnectionSecretsVaultMetadataPath(orgId: string): string {
  return `secret/metadata/clawql/orgs/${encodeURIComponent(orgId)}/connection-secrets`;
}

function isVaultCasConflict(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 409) return false;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("check-and-set") || lower.includes("cas") || lower.includes("version mismatch")
  );
}

function vaultTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.CLAWQL_AUDIT_VAULT_TIMEOUT_MS?.trim();
  if (raw && Number.isFinite(Number(raw)) && Number(raw) > 0) {
    return Math.floor(Number(raw));
  }
  return DEFAULT_VAULT_REQUEST_TIMEOUT_MS;
}

function isEnoentError(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";
}

function decodeTombstoneStoreFile(rawText: string, env: NodeJS.ProcessEnv): unknown {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch (cause) {
    throw new AuditCryptoError({
      code: "deletion_check_failed",
      reason: "Erasure tombstones file contains corrupt JSON; refusing to treat org as non-deleted",
      cause,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuditCryptoError({
      code: "deletion_check_failed",
      reason: "Erasure tombstones file has invalid schema; refusing to treat org as non-deleted",
    });
  }
  if (parsed.format === TOMBSTONE_ENVELOPE_FORMAT) {
    if (
      parsed.alg !== "aes-256-gcm" ||
      typeof parsed.salt !== "string" ||
      typeof parsed.iv !== "string" ||
      typeof parsed.tag !== "string" ||
      typeof parsed.ciphertext !== "string"
    ) {
      throw new AuditCryptoError({
        code: "deletion_check_failed",
        reason: "Encrypted erasure tombstones envelope is malformed",
      });
    }
    const keyMaterial =
      env.CLAWQL_ERASURE_TOMBSTONES_KEY?.trim() || env.CLAWQL_BACKUP_ENCRYPTION_KEY?.trim();
    if (!keyMaterial) {
      throw new AuditCryptoError({
        code: "deletion_check_failed",
        reason:
          "Erasure tombstones file is encrypted but CLAWQL_ERASURE_TOMBSTONES_KEY / CLAWQL_BACKUP_ENCRYPTION_KEY is missing; refusing to create audit key",
      });
    }
    try {
      const salt = Buffer.from(parsed.salt, "base64");
      const iv = Buffer.from(parsed.iv, "base64");
      const tag = Buffer.from(parsed.tag, "base64");
      const ct = Buffer.from(parsed.ciphertext, "base64");
      const key = scryptSync(keyMaterial, salt, 32, TOMBSTONE_SCRYPT_PARAMS);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(TOMBSTONE_ENVELOPE_AAD);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      const decoded = JSON.parse(plain) as unknown;
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
        throw new Error("Decrypted tombstones payload is not an object");
      }
      return decoded;
    } catch (cause) {
      throw new AuditCryptoError({
        code: "deletion_check_failed",
        reason:
          "Failed to decrypt erasure tombstones file (wrong key or tampered ciphertext); refusing to create audit key",
        cause,
      });
    }
  }
  if (!Array.isArray(parsed.entries)) {
    throw new AuditCryptoError({
      code: "deletion_check_failed",
      reason: "Erasure tombstones file missing entries array; refusing to treat org as non-deleted",
    });
  }
  return parsed;
}

/**
 * Check whether an organization has an authoritative deletion record in:
 *   1. Postgres `clawql_erasure_tombstones` (when Postgres state is active)
 *   2. Out-of-band erasure tombstones file (`CLAWQL_ERASURE_TOMBSTONES_PATH` or default)
 *   3. `Auth/account-deletion-jobs.json` (completed / vault-wiped deletion job)
 *   4. In-process dev destroyed marker (non-Vault local dev)
 *
 * FAIL-CLOSED: ONLY `ENOENT` (missing file) means "no". Any DB error, unreadable
 * file, corrupt JSON, or missing/wrong tombstone decryption key throws
 * `AuditCryptoError("deletion_check_failed")` so key creation is REFUSED.
 */
async function hasCompanyDeletionRecordRaw(
  orgId: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  const targetLower = orgId.trim().toLowerCase();
  if (!targetLower) return false;
  if (!isVaultAddressConfigured(env) && devDestroyedOrgs.has(orgId)) {
    return true;
  }

  // 1. Postgres clawql_erasure_tombstones (fail closed on any DB error)
  if (stateDatabaseUrl(env) && stateSystemDatabaseUrl(env)) {
    let rows;
    try {
      rows = await Effect.runPromise(listPostgresErasureTombstonesEffect(env));
    } catch (cause) {
      throw new AuditCryptoError({
        code: "deletion_check_failed",
        reason: `Failed to query clawql_erasure_tombstones for org ${orgId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
    if (
      rows.some(
        (row) => row.kind === "org" && (row.orgId ?? "").trim().toLowerCase() === targetLower
      )
    ) {
      return true;
    }
  }

  // 2. Out-of-band erasure tombstones file (ONLY ENOENT means no)
  const configuredPath = env.CLAWQL_ERASURE_TOMBSTONES_PATH?.trim();
  const tombstonesPath = configuredPath
    ? resolve(configuredPath)
    : join(resolveStateHome(env), ".clawql", "backup-erasure-tombstones.json");
  let tombstoneRaw: string | null = null;
  try {
    tombstoneRaw = await readFile(tombstonesPath, "utf8");
  } catch (cause) {
    if (!isEnoentError(cause)) {
      throw new AuditCryptoError({
        code: "deletion_check_failed",
        reason: `Failed to read erasure tombstones file (${tombstonesPath}): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
  }
  if (tombstoneRaw !== null) {
    const store = decodeTombstoneStoreFile(tombstoneRaw, env) as { entries?: unknown };
    if (Array.isArray(store.entries)) {
      for (const item of store.entries) {
        if (!item || typeof item !== "object") continue;
        const rec = item as { kind?: unknown; orgId?: unknown };
        if (
          rec.kind === "org" &&
          typeof rec.orgId === "string" &&
          rec.orgId.trim().toLowerCase() === targetLower
        ) {
          return true;
        }
      }
    }
  }

  // 3. Auth/account-deletion-jobs.json (Postgres or disk; ONLY ENOENT/null means no)
  const jobsPath = join(resolveStateHome(env), "Auth", "account-deletion-jobs.json");
  let jobsDoc: Record<string, unknown> | null = null;
  try {
    jobsDoc = await readJsonObjectFile(jobsPath, env);
  } catch (cause) {
    if (!isEnoentError(cause)) {
      throw new AuditCryptoError({
        code: "deletion_check_failed",
        reason: `Failed to read account-deletion-jobs store (${jobsPath}): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
  }
  if (jobsDoc !== null) {
    if (jobsDoc.jobs !== undefined && !Array.isArray(jobsDoc.jobs)) {
      throw new AuditCryptoError({
        code: "deletion_check_failed",
        reason: `Corrupt account-deletion-jobs store (${jobsPath}): expected jobs array`,
      });
    }
    const jobsList = Array.isArray(jobsDoc.jobs) ? jobsDoc.jobs : [];
    for (const item of jobsList) {
      if (!item || typeof item !== "object") continue;
      const job = item as {
        orgIds?: unknown;
        status?: unknown;
        wormWritten?: unknown;
        steps?: { vault?: { status?: unknown } };
      };
      const orgIds = Array.isArray(job.orgIds) ? job.orgIds : [];
      const matchesOrg = orgIds.some(
        (id) => typeof id === "string" && id.trim().toLowerCase() === targetLower
      );
      if (!matchesOrg) continue;
      if (
        job.status === "completed" ||
        job.wormWritten === true ||
        job.steps?.vault?.status === "completed"
      ) {
        return true;
      }
    }
  }

  return false;
}

export function hasCompanyDeletionRecordEffect(
  orgIdRaw: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean, AuditCryptoError> {
  return Effect.tryPromise({
    try: () => hasCompanyDeletionRecordRaw(orgIdRaw.trim(), env),
    catch: (cause) =>
      cause instanceof AuditCryptoError
        ? cause
        : new AuditCryptoError({
            code: "deletion_check_failed",
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });
}

function isPgUndefinedTableOrDenied(cause: unknown): boolean {
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  return code === "42P01" || code === "42501";
}

function isPgUndefinedTable(cause: unknown): boolean {
  return (cause as { code?: unknown } | null | undefined)?.code === "42P01";
}

/**
 * Check whether the organization already has at least one `cryptoVersion: "v1"`
 * encrypted console audit record in Postgres `clawql_audit_chain` or local JSONL
 * (`Dashboard/audit-chain.jsonl`, `support-impersonation-audit.jsonl`,
 * `Dashboard/passkey-enrollments.jsonl`, `Dashboard/local-inference-funnel.jsonl`).
 *
 * FAIL-CLOSED: ONLY `ENOENT` (missing file) means "no". Any DB error, FS read
 * error, or corrupt JSON line throws `AuditCryptoError("existing_entries_check_failed")`.
 */
async function hasExistingEncryptedConsoleAuditEntriesRaw(
  orgId: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  if (stateDatabaseUrl(env)) {
    let rows;
    try {
      rows = await Effect.runPromise(loadPostgresAuditChainRecordsEffect({ orgId, env }));
    } catch (cause) {
      throw new AuditCryptoError({
        code: "existing_entries_check_failed",
        reason: `Failed to check existing encrypted audit entries in Postgres for org ${orgId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
    if (rows.some((row) => isEncryptedAuditChainRecord(row))) {
      return true;
    }
  }
  const home = resolveStateHome(env);
  const candidates = [
    join(home, "orgs", orgId, "Dashboard", "audit-chain.jsonl"),
    join(home, "Dashboard", "audit-chain.jsonl"),
    join(home, "orgs", orgId, "support-impersonation-audit.jsonl"),
    join(home, "support-impersonation-audit.jsonl"),
    join(home, "orgs", orgId, "Dashboard", "passkey-enrollments.jsonl"),
    join(home, "Dashboard", "passkey-enrollments.jsonl"),
    join(home, "orgs", orgId, "Dashboard", "local-inference-funnel.jsonl"),
    join(home, "Dashboard", "local-inference-funnel.jsonl"),
  ];
  for (const filePath of candidates) {
    let info;
    try {
      info = await stat(filePath);
    } catch (cause) {
      if (isEnoentError(cause)) continue;
      throw new AuditCryptoError({
        code: "existing_entries_check_failed",
        reason: `Failed to stat local audit file (${filePath}) to check existing encrypted entries: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
    if (info.isFIFO()) continue;
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (cause) {
      if (isEnoentError(cause)) continue;
      throw new AuditCryptoError({
        code: "existing_entries_check_failed",
        reason: `Failed to read local audit file (${filePath}) to check existing encrypted entries: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (cause) {
        throw new AuditCryptoError({
          code: "existing_entries_check_failed",
          reason: `Corrupt JSON in local audit file (${filePath}); refusing to create replacement audit key`,
          cause,
        });
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).cryptoVersion === AUDIT_CRYPTO_VERSION &&
        (parsed as Record<string, unknown>).orgId === orgId
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Check whether the organization already has at least one encrypted (`v1`) WORM
 * entry in Postgres `worm_entries`, local SQLite WORM (`clawql-worm.sqlite`),
 * or any registered in-process cross-store checker.
 *
 * FAIL-CLOSED: ONLY `ENOENT` / missing `worm_entries` table (`42P01`) means "no".
 * Any DB error, corrupt SQLite file, or checker failure throws
 * `AuditCryptoError("existing_entries_check_failed")`.
 */
async function hasExistingEncryptedWormEntriesForCoreRaw(
  orgId: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  // 1. Registered in-process cross-store checkers (e.g. memory/custom WORM trails)
  for (const checker of crossStoreCheckers) {
    try {
      if (await checker(orgId, env)) return true;
    } catch (cause) {
      throw new AuditCryptoError({
        code: "existing_entries_check_failed",
        reason: `Cross-store encrypted entries check failed for org ${orgId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
  }

  // 2. Postgres worm_entries (explicit CLAWQL_WORM_POSTGRES_URL fails closed on every non-42P01 error)
  const explicitWormPgUrl = env.CLAWQL_WORM_POSTGRES_URL?.trim();
  const fallbackPgUrl = explicitWormPgUrl ? null : stateDatabaseUrl(env);
  const pgUrl = explicitWormPgUrl || fallbackPgUrl;
  if (pgUrl) {
    const client = surviveLostPgConnection(
      new pg.Client({ connectionString: pgUrl, connectionTimeoutMillis: 2_000 }),
      "WORM"
    );
    try {
      await client.connect();
      try {
        const res = await client.query(
          `SELECT 1 FROM worm_entries
           WHERE entry_json->'metadata'->>'orgId' = $1
             AND entry_json->'metadata'->>'cryptoVersion' = $2
           LIMIT 1`,
          [orgId, AUDIT_CRYPTO_VERSION]
        );
        if (res.rows.length > 0) return true;
      } finally {
        await client.end().catch(() => undefined);
      }
    } catch (cause) {
      const allowedMissing = explicitWormPgUrl
        ? isPgUndefinedTable(cause)
        : isPgUndefinedTableOrDenied(cause);
      if (!allowedMissing) {
        throw new AuditCryptoError({
          code: "existing_entries_check_failed",
          reason: `Failed to check existing encrypted WORM entries in Postgres for org ${orgId}: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          cause,
        });
      }
    }
  }

  // 3. Local SQLite WORM (ONLY ENOENT or missing worm_entries table means no)
  const sqlitePath =
    env.CLAWQL_WORM_SQLITE_PATH?.trim() ||
    join(resolveStateHome(env), "worm", "clawql-worm.sqlite");
  let sqliteExists = false;
  try {
    const info = await stat(sqlitePath);
    sqliteExists = info.isFile();
    if (!info.isFile()) {
      throw new AuditCryptoError({
        code: "existing_entries_check_failed",
        reason: `WORM SQLite path is not a regular file (${sqlitePath}); refusing to create replacement audit key`,
      });
    }
  } catch (cause) {
    if (cause instanceof AuditCryptoError) throw cause;
    if (!isEnoentError(cause)) {
      throw new AuditCryptoError({
        code: "existing_entries_check_failed",
        reason: `Failed to stat WORM SQLite store (${sqlitePath}): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
  }
  if (sqliteExists) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        const table = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worm_entries'")
          .get();
        if (table) {
          const rows = db.prepare("SELECT entry_json FROM worm_entries").all() as Array<{
            entry_json?: unknown;
          }>;
          for (const row of rows) {
            if (typeof row.entry_json !== "string") continue;
            const parsed = JSON.parse(row.entry_json) as {
              metadata?: { orgId?: unknown; cryptoVersion?: unknown };
            };
            if (
              parsed?.metadata?.orgId === orgId &&
              parsed?.metadata?.cryptoVersion === AUDIT_CRYPTO_VERSION
            ) {
              return true;
            }
          }
        }
      } finally {
        db.close();
      }
    } catch (cause) {
      throw new AuditCryptoError({
        code: "existing_entries_check_failed",
        reason: `Failed to inspect WORM SQLite store (${sqlitePath}) for org ${orgId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
  }

  return false;
}

/** Check console audit stores (Postgres clawql_audit_chain + local JSONL) for existing v1 encrypted entries. */
export function hasExistingEncryptedConsoleAuditEntriesEffect(
  orgIdRaw: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean, AuditCryptoError> {
  return Effect.tryPromise({
    try: () => hasExistingEncryptedConsoleAuditEntriesRaw(normalizeOrgId(orgIdRaw), env),
    catch: (cause) =>
      cause instanceof AuditCryptoError
        ? cause
        : new AuditCryptoError({
            code: "existing_entries_check_failed",
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });
}

/**
 * Convenience callback to wire into `clawql-audit`'s `orgCrypto.hasExistingEncryptedEntries`
 * so WORM trails check console audit stores before creating a Vault key (without adding any
 * ClawQL dependency to standalone `clawql-audit`).
 */
export function createConsoleAuditEncryptedEntriesChecker(
  env: NodeJS.ProcessEnv = process.env
): (orgId: string) => Promise<boolean> {
  return (orgId: string) =>
    Effect.runPromise(hasExistingEncryptedConsoleAuditEntriesEffect(orgId, env));
}

async function hasExistingEncryptedAuditEntriesRaw(
  orgId: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  if (await hasExistingEncryptedConsoleAuditEntriesRaw(orgId, env)) {
    return true;
  }
  return hasExistingEncryptedWormEntriesForCoreRaw(orgId, env);
}

async function resolveVaultToken(env: NodeJS.ProcessEnv): Promise<string> {
  const base = vaultBaseUrl(env);
  const role = env.VAULT_KUBERNETES_ROLE?.trim();
  if (role) {
    const now = clockNowMs();
    if (
      cachedK8sToken &&
      cachedK8sToken.vaultBase === base &&
      cachedK8sToken.role === role &&
      cachedK8sToken.expiresAtMs > now + 30_000
    ) {
      return cachedK8sToken.token;
    }
    const jwt = kubernetesJwt(env);
    if (!jwt) {
      throw new AuditCryptoError({
        code: "vault_key_unavailable",
        reason: "Vault Kubernetes auth token is missing",
      });
    }
    const mount = env.VAULT_KUBERNETES_AUTH_MOUNT?.trim() || "kubernetes";
    const res = await fetch(`${base}/v1/auth/${encodeURIComponent(mount)}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role, jwt }),
      signal: AbortSignal.timeout(vaultTimeoutMs(env)),
    });
    if (!res.ok) {
      throw new AuditCryptoError({
        code: "vault_key_unavailable",
        reason: `Vault Kubernetes login failed HTTP ${res.status}`,
      });
    }
    const body = (await res.json()) as {
      auth?: { client_token?: string; lease_duration?: number };
    };
    const token = body.auth?.client_token?.trim();
    if (!token) {
      throw new AuditCryptoError({
        code: "vault_key_unavailable",
        reason: "Vault Kubernetes login returned no client token",
      });
    }
    const leaseSec = typeof body.auth?.lease_duration === "number" ? body.auth.lease_duration : 600;
    cachedK8sToken = {
      vaultBase: base,
      role,
      token,
      expiresAtMs: now + Math.max(60, leaseSec) * 1000,
    };
    return token;
  }
  const token = env.VAULT_TOKEN?.trim();
  if (!token) {
    throw new AuditCryptoError({
      code: "vault_not_configured",
      reason:
        "VAULT_ADDR is set but Vault credentials (VAULT_TOKEN / VAULT_KUBERNETES_ROLE) are missing",
    });
  }
  return token;
}

async function vaultFetch(
  env: NodeJS.ProcessEnv,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const token = await resolveVaultToken(env);
  return fetch(`${vaultBaseUrl(env)}/v1/${path}`, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(vaultTimeoutMs(env)),
    headers: {
      "X-Vault-Token": token,
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

function decodeVaultAuditKey(body: unknown, orgId: string): { key: Buffer; version: number } {
  const parsed = body as {
    data?: {
      data?: { key?: unknown };
      metadata?: { version?: unknown; destroyed?: unknown; deletion_time?: unknown };
    };
  };
  if (parsed?.data?.metadata?.destroyed === true) {
    throw new AuditCryptoError({
      code: "vault_key_unavailable",
      reason: `Audit key for org ${orgId} has been destroyed`,
    });
  }
  const rawKey = parsed?.data?.data?.key;
  if (typeof rawKey !== "string" || !rawKey.trim()) {
    throw new AuditCryptoError({
      code: "invalid_key",
      reason: `Vault audit key for org ${orgId} is missing key material`,
    });
  }
  const buf = Buffer.from(rawKey.trim(), "base64");
  if (buf.length !== 32) {
    throw new AuditCryptoError({
      code: "invalid_key",
      reason: `Vault audit key for org ${orgId} must be 32 bytes (got ${buf.length})`,
    });
  }
  const version =
    typeof parsed?.data?.metadata?.version === "number" &&
    Number.isInteger(parsed.data.metadata.version)
      ? parsed.data.metadata.version
      : 1;
  return { key: buf, version };
}

function cachedKeyWithinOutageWindow(
  orgId: string,
  env: NodeJS.ProcessEnv,
  maxAgeMs: number = AUDIT_KEY_OUTAGE_CACHE_MAX_MS
): Buffer | null {
  const entry = ramAuditKeyCache.get(cacheKey(orgId, env));
  if (!entry) return null;
  const ageMs = clockNowMs() - entry.cachedAtMs;
  if (ageMs < 0 || ageMs > maxAgeMs) {
    return null;
  }
  return entry.key;
}

export function evictOrgAuditKeyFromCache(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const normalized = orgId.trim();
  if (!normalized) return;
  ramAuditKeyCache.delete(cacheKey(normalized, env));
  for (const k of [...ramAuditKeyCache.keys()]) {
    if (k.endsWith(`|${normalized}`)) {
      ramAuditKeyCache.delete(k);
    }
  }
}

function resolveDevKeyMaterial(
  orgId: string,
  env: NodeJS.ProcessEnv,
  create: boolean
): Buffer | null {
  if (devDestroyedOrgs.has(orgId)) {
    return null;
  }
  const explicitSeed = env.CLAWQL_DEV_AUDIT_KEY?.trim();
  if (explicitSeed) {
    return createHmac("sha256", explicitSeed)
      .update(`clawql-dev-audit-key-v1:${orgId}`, "utf8")
      .digest();
  }
  const existing = devEphemeralAuditKeys.get(orgId);
  if (existing) return existing;
  if (!create) return null;
  if (!devFallbackSeed) {
    devFallbackSeed = randomBytes(32);
  }
  const key = createHmac("sha256", devFallbackSeed)
    .update(`clawql-dev-audit-key-v1:${orgId}`, "utf8")
    .digest();
  devEphemeralAuditKeys.set(orgId, key);
  return key;
}

async function readVaultKeyRaw(
  orgId: string,
  env: NodeJS.ProcessEnv
): Promise<{ status: "found"; key: Buffer; version: number } | { status: "missing" }> {
  const res = await vaultFetch(env, orgAuditKeyVaultDataPath(orgId), { method: "GET" });
  if (res.status === 404) {
    evictOrgAuditKeyFromCache(orgId, env);
    return { status: "missing" };
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new AuditCryptoError({
      code: "vault_key_unavailable",
      reason: detail
        ? `Vault audit key read failed HTTP ${res.status}: ${detail}`
        : `Vault audit key read failed HTTP ${res.status}`,
    });
  }
  const body = (await res.json()) as unknown;
  const decoded = decodeVaultAuditKey(body, orgId);
  ramAuditKeyCache.set(cacheKey(orgId, env), {
    key: decoded.key,
    cachedAtMs: clockNowMs(),
    version: decoded.version,
  });
  return { status: "found", key: decoded.key, version: decoded.version };
}

/**
 * Resolve or lazily create the per-company 256-bit AES-GCM audit key in Vault KV v2
 * using `cas: 0`.
 * - Refuses key creation if the org has a company deletion record (destroyed key never comes back).
 * - Refuses key creation and emits a critical alert if the org already has encrypted `v1` audit
 *   entries while Vault returns `404` (never silently orphans prior entries).
 * - Tolerates Vault outage for up to 10 minutes using RAM cache; fails closed after 10 minutes.
 */
export function getOrCreateOrgAuditKeyEffect(
  orgIdRaw: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: GetOrCreateOrgAuditKeyOptions
): Effect.Effect<Buffer, AuditCryptoError> {
  return Effect.tryPromise({
    try: async () => {
      const orgId = normalizeOrgId(orgIdRaw);
      if (options?.reuseKeyMs) {
        const recent = cachedKeyWithinOutageWindow(orgId, env, options.reuseKeyMs);
        if (recent) return recent;
      }
      if (!isVaultAddressConfigured(env)) {
        if (isHostedProductionAuditVaultRequired(env)) {
          throw new AuditCryptoError({
            code: "vault_not_configured",
            reason:
              "VAULT_ADDR is required for per-company audit log encryption in hosted production; refusing plaintext fallback",
          });
        }
        if (
          !options?.allowCreateForDeleteComplete &&
          (await hasCompanyDeletionRecordRaw(orgId, env))
        ) {
          throw new AuditCryptoError({
            code: "org_deleted",
            reason: `Refusing to create or use audit key for deleted organization ${orgId}`,
          });
        }
        const devKey = resolveDevKeyMaterial(orgId, env, true);
        if (!devKey) {
          throw new AuditCryptoError({
            code: "vault_key_unavailable",
            reason: `Audit key for org ${orgId} has been destroyed`,
          });
        }
        return devKey;
      }

      try {
        const readResult = await readVaultKeyRaw(orgId, env);
        if (readResult.status === "found") {
          return readResult.key;
        }

        // Guard #1: Never recreate a key after company deletion.
        if (
          !options?.allowCreateForDeleteComplete &&
          (await hasCompanyDeletionRecordRaw(orgId, env))
        ) {
          throw new AuditCryptoError({
            code: "org_deleted",
            reason: `Refusing to create Vault audit key for deleted organization ${orgId}`,
          });
        }

        // Guard #2: Never create a new key when encrypted v1 entries already exist in EITHER store!
        let hasPriorEncrypted: boolean;
        try {
          const fromCaller = options?.hasExistingEncryptedEntries
            ? await options.hasExistingEncryptedEntries()
            : await hasExistingEncryptedConsoleAuditEntriesRaw(orgId, env);
          hasPriorEncrypted =
            fromCaller || (await hasExistingEncryptedWormEntriesForCoreRaw(orgId, env));
        } catch (cause) {
          if (cause instanceof AuditCryptoError) throw cause;
          throw new AuditCryptoError({
            code: "existing_entries_check_failed",
            reason: `Failed to check existing encrypted audit entries for org ${orgId}: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
            cause,
          });
        }
        if (hasPriorEncrypted) {
          // Re-check Vault once in case a concurrent first writer created the key
          // and wrote the first encrypted row right after our initial GET returned 404.
          const recheck = await readVaultKeyRaw(orgId, env);
          if (recheck.status === "found") {
            return recheck.key;
          }
          emitAuditCryptoCriticalAlert({
            event: "audit_key_missing_with_existing_encrypted_entries",
            orgId,
            secretKind: "audit-key",
            detail: `Vault returned 404 for org ${orgId} audit-key even though encrypted v1 audit entries already exist; refusing to create a replacement key`,
          });
          emitAuditCryptoCriticalAlert({
            event: "vault_key_destroyed_without_deletion_record",
            orgId,
            secretKind: "audit-key",
            detail: `Org ${orgId} audit-key is missing from Vault without a company deletion record`,
          });
          throw new AuditCryptoError({
            code: "key_missing_for_existing_entries",
            reason: `Vault audit key is missing for org ${orgId} which already has encrypted audit entries; refusing to create a new key`,
          });
        }

        // Lazy create with check-and-set (cas: 0) so concurrent first writers converge on one key.
        const freshKey = randomBytes(32);
        const createRes = await vaultFetch(env, orgAuditKeyVaultDataPath(orgId), {
          method: "POST",
          body: JSON.stringify({
            options: { cas: 0 },
            data: {
              version: 1,
              alg: "aes-256-gcm",
              key: freshKey.toString("base64"),
              createdAt: new Date(clockNowMs()).toISOString(),
            },
          }),
        });
        if (createRes.ok) {
          const body = (await createRes.json().catch(() => ({}))) as {
            data?: { version?: number };
          };
          const version =
            typeof body?.data?.version === "number" && Number.isInteger(body.data.version)
              ? body.data.version
              : 1;
          ramAuditKeyCache.set(cacheKey(orgId, env), {
            key: freshKey,
            cachedAtMs: clockNowMs(),
            version,
          });
          return freshKey;
        }

        const detail = await createRes.text().catch(() => "");
        if (isVaultCasConflict(createRes.status, detail)) {
          // Another server won the cas: 0 race — read the winner's key.
          const winner = await readVaultKeyRaw(orgId, env);
          if (winner.status === "found") {
            return winner.key;
          }
          throw new AuditCryptoError({
            code: "vault_key_unavailable",
            reason: `Vault cas:0 conflict for org ${orgId}, but winner key was not readable`,
          });
        }

        throw new AuditCryptoError({
          code: "vault_key_unavailable",
          reason: detail
            ? `Vault audit key create failed HTTP ${createRes.status}: ${detail}`
            : `Vault audit key create failed HTTP ${createRes.status}`,
        });
      } catch (cause) {
        if (
          cause instanceof AuditCryptoError &&
          (cause.code === "invalid_key" ||
            cause.code === "org_deleted" ||
            cause.code === "deletion_check_failed" ||
            cause.code === "existing_entries_check_failed" ||
            cause.code === "key_missing_for_existing_entries")
        ) {
          throw cause;
        }
        // Vault outage tolerance: serve RAM cache for at most 10 minutes, never plaintext.
        const cached = cachedKeyWithinOutageWindow(orgId, env);
        if (cached) {
          return cached;
        }
        if (cause instanceof AuditCryptoError) {
          throw cause;
        }
        throw new AuditCryptoError({
          code: "vault_key_unavailable",
          reason: `Vault audit key unavailable for org ${orgId} (no valid RAM cache within 10 minutes): ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          cause,
        });
      }
    },
    catch: (cause) =>
      cause instanceof AuditCryptoError
        ? cause
        : new AuditCryptoError({
            code: "vault_key_unavailable",
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });
}

/**
 * Read an existing per-company audit key for decryption, explicitly
 * distinguishing:
 *   - `available`: key fetched (or within 10-minute RAM outage cache)
 *   - `key_destroyed`: key is gone (`404`) AND company has a deletion record
 *   - `key_missing_unexpected`: key is gone (`404`) WITHOUT a deletion record
 *   - `vault_unavailable`: Vault is unreachable / timed out / 5xx (temporary)
 */
export function readOrgAuditKeyStatusEffect(
  orgIdRaw: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<OrgAuditKeyReadResult> {
  return Effect.tryPromise({
    try: async (): Promise<OrgAuditKeyReadResult> => {
      const orgId = normalizeOrgId(orgIdRaw);
      if (!isVaultAddressConfigured(env)) {
        if (isHostedProductionAuditVaultRequired(env)) {
          return {
            status: "vault_unavailable",
            reason: "VAULT_ADDR is not configured in hosted production",
          };
        }
        if (devDestroyedOrgs.has(orgId) || (await hasCompanyDeletionRecordRaw(orgId, env))) {
          return { status: "key_destroyed" };
        }
        const devKey = resolveDevKeyMaterial(orgId, env, false);
        return devKey ? { status: "available", key: devKey } : { status: "key_missing_unexpected" };
      }
      try {
        const readResult = await readVaultKeyRaw(orgId, env);
        if (readResult.status === "found") {
          return { status: "available", key: readResult.key };
        }
        const deleted = await hasCompanyDeletionRecordRaw(orgId, env);
        if (deleted) {
          return { status: "key_destroyed" };
        }
        if (await hasExistingEncryptedAuditEntriesRaw(orgId, env)) {
          emitAuditCryptoCriticalAlert({
            event: "vault_key_destroyed_without_deletion_record",
            orgId,
            secretKind: "audit-key",
            detail: `Vault returned 404 for org ${orgId} audit-key while reading existing encrypted audit entries without a company deletion record`,
          });
        }
        return { status: "key_missing_unexpected" };
      } catch (cause) {
        const cached = cachedKeyWithinOutageWindow(orgId, env);
        if (cached) {
          return { status: "available", key: cached };
        }
        return {
          status: "vault_unavailable",
          reason: cause instanceof Error ? cause.message : String(cause),
        };
      }
    },
    catch: (cause) => ({
      status: "vault_unavailable" as const,
      reason: cause instanceof Error ? cause.message : String(cause),
    }),
  }).pipe(Effect.catch((err) => Effect.succeed(err)));
}

/**
 * Read an existing per-company audit key for decryption. Never creates a key.
 * Returns `null` when the key does not exist, was destroyed, or Vault is unreachable.
 */
export function readOrgAuditKeyEffect(
  orgIdRaw: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<Buffer | null, AuditCryptoError> {
  return readOrgAuditKeyStatusEffect(orgIdRaw, env).pipe(
    Effect.map((res) => (res.status === "available" ? res.key : null))
  );
}

/**
 * Destroy EVERY version and metadata of an organization's Vault audit key
 * (`DELETE /v1/secret/metadata/clawql/orgs/<orgId>/audit-key`), confirm Vault
 * reports the metadata is gone (HTTP 404), and evict the key from server RAM.
 * Emits a structured critical alert if called WITHOUT a company deletion record.
 * 100% idempotent: HTTP 404 on DELETE counts as confirmed gone.
 */
export function destroyOrgAuditKeyEffect(
  orgIdRaw: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<{ readonly confirmedGone: true }, AuditCryptoError> {
  return Effect.tryPromise({
    try: async () => {
      const orgId = normalizeOrgId(orgIdRaw);
      let hasDeletionRecord: boolean;
      try {
        hasDeletionRecord = await hasCompanyDeletionRecordRaw(orgId, env);
      } catch {
        hasDeletionRecord = false;
      }
      if (!hasDeletionRecord) {
        emitAuditCryptoCriticalAlert({
          event: "vault_key_destroyed_without_deletion_record",
          orgId,
          secretKind: "audit-key",
          detail: `destroyOrgAuditKeyEffect invoked for org ${orgId} without a matching company deletion record`,
        });
      }

      evictOrgAuditKeyFromCache(orgId, env);
      devEphemeralAuditKeys.delete(orgId);
      devDestroyedOrgs.add(orgId);

      if (!isVaultAddressConfigured(env)) {
        if (isHostedProductionAuditVaultRequired(env)) {
          throw new AuditCryptoError({
            code: "vault_destroy_failed",
            reason: "VAULT_ADDR is required to destroy org audit key in hosted production",
          });
        }
        return { confirmedGone: true as const };
      }

      const metaPath = orgAuditKeyVaultMetadataPath(orgId);
      const delRes = await vaultFetch(env, metaPath, { method: "DELETE" });
      if (delRes.status !== 200 && delRes.status !== 204 && delRes.status !== 404) {
        const detail = await delRes.text().catch(() => "");
        throw new AuditCryptoError({
          code: "vault_destroy_failed",
          reason: detail
            ? `Vault audit key metadata destroy failed HTTP ${delRes.status}: ${detail}`
            : `Vault audit key metadata destroy failed HTTP ${delRes.status}`,
        });
      }

      if (delRes.status !== 404) {
        const confirmRes = await vaultFetch(env, metaPath, { method: "GET" });
        if (confirmRes.status !== 404) {
          throw new AuditCryptoError({
            code: "vault_destroy_failed",
            reason: `Vault did not confirm audit key metadata gone for org ${orgId} (GET metadata returned HTTP ${confirmRes.status})`,
          });
        }
      }

      evictOrgAuditKeyFromCache(orgId, env);
      return { confirmedGone: true as const };
    },
    catch: (cause) =>
      cause instanceof AuditCryptoError
        ? cause
        : new AuditCryptoError({
            code: "vault_destroy_failed",
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });
}

/**
 * Destroy EVERY version and metadata of an organization's Vault connection secrets
 * (`DELETE /v1/secret/metadata/clawql/orgs/<orgId>/connection-secrets`).
 * Emits a structured critical alert if called WITHOUT a company deletion record.
 * Supports both `VAULT_KUBERNETES_ROLE` and `VAULT_TOKEN`. Idempotent on 404.
 */
export function destroyOrgConnectionSecretsMetadataEffect(
  orgIdRaw: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<{ readonly confirmedGone: true }, AuditCryptoError> {
  return Effect.tryPromise({
    try: async () => {
      const orgId = normalizeOrgId(orgIdRaw);
      let hasDeletionRecord: boolean;
      try {
        hasDeletionRecord = await hasCompanyDeletionRecordRaw(orgId, env);
      } catch {
        hasDeletionRecord = false;
      }
      if (!hasDeletionRecord) {
        emitAuditCryptoCriticalAlert({
          event: "vault_key_destroyed_without_deletion_record",
          orgId,
          secretKind: "connection-secrets",
          detail: `destroyOrgConnectionSecretsMetadataEffect invoked for org ${orgId} without a matching company deletion record`,
        });
      }
      if (!isVaultAddressConfigured(env)) {
        return { confirmedGone: true as const };
      }
      const metaPath = orgConnectionSecretsVaultMetadataPath(orgId);
      const delRes = await vaultFetch(env, metaPath, { method: "DELETE" });
      if (delRes.status !== 200 && delRes.status !== 204 && delRes.status !== 404) {
        const detail = await delRes.text().catch(() => "");
        throw new AuditCryptoError({
          code: "vault_destroy_failed",
          reason: detail
            ? `Vault connection-secrets metadata destroy failed HTTP ${delRes.status}: ${detail}`
            : `Vault connection-secrets metadata destroy failed HTTP ${delRes.status}`,
        });
      }
      return { confirmedGone: true as const };
    },
    catch: (cause) =>
      cause instanceof AuditCryptoError
        ? cause
        : new AuditCryptoError({
            code: "vault_destroy_failed",
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });
}

export function buildAuditDetailsAadBytes(aad: AuditDetailsAad): Buffer {
  const entryId = aad.entryId.trim();
  const orgId = aad.orgId.trim();
  if (!entryId || !orgId) {
    throw new AuditCryptoError({
      code: "encrypt_failed",
      reason: "Audit AES-GCM AAD requires non-empty entryId and orgId",
    });
  }
  const canonical: Record<string, unknown> = {
    entryId,
    orgId,
    v: AUDIT_CRYPTO_VERSION,
  };
  if (aad.action !== undefined) canonical.action = aad.action;
  if (aad.seq !== undefined) canonical.seq = aad.seq;
  return Buffer.from(JSON.stringify(canonical), "utf8");
}

export function encryptAuditDetails<T extends Record<string, unknown>>(
  payload: T,
  key: Buffer,
  aad: AuditDetailsAad
): EncryptedAuditDetailsEnvelope {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new AuditCryptoError({
      code: "invalid_key",
      reason: "AES-256-GCM audit encryption requires a 32-byte key",
    });
  }
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(buildAuditDetailsAadBytes(aad));
    const plaintext = JSON.stringify(payload);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  } catch (cause) {
    if (cause instanceof AuditCryptoError) throw cause;
    throw new AuditCryptoError({
      code: "encrypt_failed",
      reason: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
  }
}

export function isEncryptedAuditDetailsEnvelope(
  value: unknown
): value is EncryptedAuditDetailsEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.alg === "aes-256-gcm" &&
    typeof rec.iv === "string" &&
    typeof rec.tag === "string" &&
    typeof rec.ciphertext === "string"
  );
}

export function decryptAuditDetails<T extends Record<string, unknown> = AuditEncryptedPayload>(
  envelope: EncryptedAuditDetailsEnvelope,
  key: Buffer,
  aad: AuditDetailsAad
): T {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new AuditCryptoError({
      code: "invalid_key",
      reason: "AES-256-GCM audit decryption requires a 32-byte key",
    });
  }
  try {
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error("Invalid AES-256-GCM IV or auth tag length");
    }
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(buildAuditDetailsAadBytes(aad));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf8"
    );
    const parsed = JSON.parse(plaintext) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Decrypted audit payload is not a JSON object");
    }
    return parsed as T;
  } catch (cause) {
    if (cause instanceof AuditCryptoError) throw cause;
    throw new AuditCryptoError({
      code: "decrypt_failed",
      reason:
        "Failed to decrypt audit entry (wrong key, wrong org/entry AAD, or tampered ciphertext)",
      cause,
    });
  }
}

export function isEncryptedAuditChainRecord(value: unknown): value is SealedEncryptedAuditRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.cryptoVersion === AUDIT_CRYPTO_VERSION &&
    typeof rec.seq === "number" &&
    typeof rec.prev_hash === "string" &&
    typeof rec.hash === "string" &&
    typeof rec.orgId === "string" &&
    typeof rec.action === "string" &&
    isEncryptedAuditDetailsEnvelope(rec.encryptedDetails)
  );
}

/**
 * Seal one `v1` encrypted audit chain record with AES-256-GCM encryption
 * (AAD bound to `(entryId, orgId, seq, action)`) and SHA-256 hash chain over
 * the ENCRYPTED entry.
 */
export function sealEncryptedAuditChainRecord(input: {
  readonly id: string;
  readonly orgId: string;
  readonly time: string;
  readonly action: AuditActionName;
  readonly tone?: "ok" | "warn" | "danger" | "neutral";
  readonly actor: string;
  readonly outcome: string;
  readonly noteId?: string;
  readonly target?: string;
  readonly privateOwnerUserId?: string;
  readonly privateItem?: boolean;
  readonly details?: Record<string, unknown>;
  readonly writtenAt?: string;
  readonly seq: number;
  readonly prevHash: string;
  readonly key: Buffer;
}): SealedEncryptedAuditRecord {
  const action = assertAuditActionName(input.action);
  const orgId = normalizeOrgId(input.orgId);
  const entryId = input.id.trim();
  if (!entryId) {
    throw new AuditCryptoError({
      code: "encrypt_failed",
      reason: "Audit entryId is required",
    });
  }
  const severity = normalizeAuditSeverity(input.tone);
  const writtenAt = input.writtenAt ?? new Date().toISOString();
  const payload: AuditEncryptedPayload = {
    actor: input.actor,
    outcome: input.outcome,
    ...(input.noteId ? { noteId: input.noteId } : {}),
    ...(input.target ? { target: input.target } : {}),
    ...(input.privateOwnerUserId ? { privateOwnerUserId: input.privateOwnerUserId } : {}),
    ...(input.privateItem ? { privateItem: true } : {}),
    ...(input.details && Object.keys(input.details).length > 0 ? { details: input.details } : {}),
  };
  const encryptedDetails = encryptAuditDetails(payload, input.key, {
    entryId,
    orgId,
    seq: input.seq,
    action,
  });
  return sealHashChainRecord(
    {
      id: entryId,
      entryId,
      orgId,
      timestamp: writtenAt,
      writtenAt,
      time: input.time,
      action,
      result: severity,
      severity,
      tone: severity,
      cryptoVersion: AUDIT_CRYPTO_VERSION,
      encryptedDetails,
      prevHash: input.prevHash,
    },
    input.seq,
    input.prevHash
  ) as SealedEncryptedAuditRecord;
}

/**
 * Append the final zero-PII `"org.delete_complete"` encrypted audit entry to
 * Postgres `clawql_audit_chain` (when Postgres state is active) BEFORE the
 * org's Vault audit key is destroyed. Idempotent on `recordId` (`retry: true`):
 * if the record already exists (e.g., resuming after a crash between audit
 * write and key destroy), returns the existing record without requiring the key.
 */
export function appendOrgDeleteCompleteAuditPostgresEffect(input: {
  readonly orgId: string;
  readonly recordId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SealedEncryptedAuditRecord | null, AuditCryptoError> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!stateDatabaseUrl(env)) return null;
    const orgId = yield* Effect.try({
      try: () => normalizeOrgId(input.orgId),
      catch: (cause) =>
        cause instanceof AuditCryptoError
          ? cause
          : new AuditCryptoError({ code: "invalid_org_id", reason: String(cause), cause }),
    });

    // Crash-safe idempotency check: if already written before a crash, do not need the key again.
    const existing = yield* loadPostgresAuditChainRecordsEffect({ orgId, env }).pipe(
      Effect.map(
        (rows) =>
          rows.find(
            (r) =>
              (r.id === input.recordId || r.entryId === input.recordId) &&
              r.action === "org.delete_complete"
          ) ?? null
      ),
      Effect.mapError(
        (cause) =>
          new AuditCryptoError({
            code: "encrypt_failed",
            reason: `Failed to check existing org.delete_complete audit row: ${cause.reason}`,
            cause,
          })
      )
    );
    if (existing && isEncryptedAuditChainRecord(existing)) {
      return existing;
    }

    const key = yield* getOrCreateOrgAuditKeyEffect(orgId, env, {
      allowCreateForDeleteComplete: true,
    });
    const now = new Date();
    const writtenAt = now.toISOString();
    const time = writtenAt.slice(11, 19);

    return yield* appendPostgresAuditChainRecordEffect<SealedEncryptedAuditRecord>({
      orgId,
      recordId: input.recordId,
      retry: true,
      env,
      seal: (prev) =>
        sealEncryptedAuditChainRecord({
          id: input.recordId,
          orgId,
          time,
          action: "org.delete_complete",
          tone: "danger",
          // ZERO personal details: no actor name/email/userId, empty outcome/details.
          actor: "",
          outcome: "",
          writtenAt,
          seq: prev.seq + 1,
          prevHash: prev.hash,
          key,
        }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AuditCryptoError({
            code: "encrypt_failed",
            reason: `Failed to append org.delete_complete audit row: ${cause.reason}`,
            cause,
          })
      )
    );
  });
}

export class AuditCryptoService extends Context.Service<
  AuditCryptoService,
  {
    readonly getOrCreateKey: typeof getOrCreateOrgAuditKeyEffect;
    readonly readKey: typeof readOrgAuditKeyEffect;
    readonly readKeyStatus: typeof readOrgAuditKeyStatusEffect;
    readonly hasDeletionRecord: typeof hasCompanyDeletionRecordEffect;
    readonly destroyKey: typeof destroyOrgAuditKeyEffect;
    readonly destroyConnectionSecretsMetadata: typeof destroyOrgConnectionSecretsMetadataEffect;
    readonly assertActionName: typeof assertAuditActionNameEffect;
    readonly appendOrgDeleteCompletePostgres: typeof appendOrgDeleteCompleteAuditPostgresEffect;
  }
>()("clawql/AuditCryptoService") {}

export const AuditCryptoLive = Layer.succeed(AuditCryptoService, {
  getOrCreateKey: getOrCreateOrgAuditKeyEffect,
  readKey: readOrgAuditKeyEffect,
  readKeyStatus: readOrgAuditKeyStatusEffect,
  hasDeletionRecord: hasCompanyDeletionRecordEffect,
  destroyKey: destroyOrgAuditKeyEffect,
  destroyConnectionSecretsMetadata: destroyOrgConnectionSecretsMetadataEffect,
  assertActionName: assertAuditActionNameEffect,
  appendOrgDeleteCompletePostgres: appendOrgDeleteCompleteAuditPostgresEffect,
});
