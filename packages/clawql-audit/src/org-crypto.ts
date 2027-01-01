/**
 * Per-company AES-256-GCM encryption for `worm_entries` and remote S3/R2 WORM
 * objects (T35-5). Uses the exact same HashiCorp Vault KV v2 key path
 * (`secret/data/clawql/orgs/<orgId>/audit-key`), `cas: 0` lazy creation,
 * fail-closed deletion-record guard (destroyed keys never come back),
 * fail-closed existing-encrypted-entries guard + critical alert (lost keys are
 * never silently replaced), hosted-production fail-closed guard, and 10-minute
 * RAM outage cache so destroying an organization's Vault audit key
 * crypto-shreds sensitive WORM metadata while preserving CBOR/SHA-256 chain
 * verification.
 *
 * Kept self-contained (node:crypto + node:fs + node:module + effect only) so
 * `clawql-audit` preserves its standalone package dependency boundary (`check:standalone`).
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";

import type { WORMEntry } from "./entry.js";
import { AuditError } from "./errors.js";
import { surviveLostConnection, type PgClientEvents } from "./storage/lost-connection.js";

export const WORM_CRYPTO_VERSION = "v1" as const;
export const WORM_AUDIT_KEY_OUTAGE_CACHE_MAX_MS = 10 * 60_000;

/**
 * Structural non-PII metadata keys that remain readable on encrypted WORM rows.
 * Every other key (names, emails, filenames, queries, URLs, details, reasons,
 * summaries, free text, etc.) is encrypted into `metadata.encryptedDetails`.
 */
export const WORM_SAFE_METADATA_KEYS: ReadonlySet<string> = new Set([
  "source",
  "appendedVia",
  "orgId",
  "pathId",
  "correlationId",
  "toolName",
  "operationId",
  "ok",
  "modelId",
  "provider",
  "tier",
  "category",
  "decision",
  "latencyMs",
  "cacheHit",
  "inputTokens",
  "outputTokens",
  "messageCount",
  "assessedMismatchedIndices",
  "assessedAt",
  "repairedBy",
]);

export type WormEncryptedDetailsEnvelope = {
  readonly alg: "aes-256-gcm";
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
};

export type WormCryptoCriticalAlertEvent =
  | "audit_key_missing_with_existing_encrypted_entries"
  | "vault_key_destroyed_without_deletion_record";

export type WormCryptoCriticalAlert = {
  readonly level: "critical";
  readonly event: WormCryptoCriticalAlertEvent;
  readonly orgId: string;
  readonly secretKind: "audit-key";
  readonly detail: string;
  readonly timestamp: string;
};

export type WormCryptoAlertHook = (alert: WormCryptoCriticalAlert) => void;

const wormAlertHooks = new Set<WormCryptoAlertHook>();

export function registerWormCryptoAlertHook(hook: WormCryptoAlertHook): () => void {
  wormAlertHooks.add(hook);
  return () => {
    wormAlertHooks.delete(hook);
  };
}

export function emitWormCryptoCriticalAlert(input: {
  readonly event: WormCryptoCriticalAlertEvent;
  readonly orgId: string;
  readonly detail: string;
}): WormCryptoCriticalAlert {
  const alert: WormCryptoCriticalAlert = {
    level: "critical",
    event: input.event,
    orgId: input.orgId,
    secretKind: "audit-key",
    detail: input.detail,
    timestamp: new Date(clockNowMs()).toISOString(),
  };
  console.error(JSON.stringify(alert));
  for (const hook of wormAlertHooks) {
    try {
      hook(alert);
    } catch {
      // Never let an alert listener weaken fail-closed security logic.
    }
  }
  return alert;
}

export type WormOrgCryptoConfig = {
  /** Force enable/disable; defaults to enabled automatically when VAULT_ADDR is set and orgId is present. */
  readonly enabled?: boolean;
  /** Optional default orgId when metadata.orgId is omitted. */
  readonly defaultOrgId?: string;
  /** Environment variables (VAULT_ADDR, VAULT_TOKEN, VAULT_KUBERNETES_ROLE, ...). */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional custom org-deletion check (in addition to tombstone/job checks). */
  readonly isOrgDeleted?: (orgId: string) => Promise<boolean> | boolean;
  /**
   * Use a key again without asking Vault for this long (default 0: ask for every entry).
   * After a company is deleted, entries can still be encrypted with its old key for this
   * long; nobody can read them.
   */
  readonly reuseKeyMs?: number;
  /** Optional custom check for pre-existing encrypted WORM entries for an org. */
  readonly hasExistingEncryptedEntries?: (orgId: string) => Promise<boolean> | boolean;
};

type CachedKey = {
  readonly key: Buffer;
  readonly cachedAtMs: number;
};

const DEFAULT_K8S_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const DEFAULT_VAULT_TIMEOUT_MS = 5_000;
const TOMBSTONE_ENVELOPE_FORMAT = "clawql-tombstones-enc-v1" as const;
const TOMBSTONE_ENVELOPE_AAD = Buffer.from(TOMBSTONE_ENVELOPE_FORMAT, "utf8");
const TOMBSTONE_SCRYPT_PARAMS = { N: 16_384, r: 8, p: 1 } as const;

const ramCache = new Map<string, CachedKey>();
/** When Vault was last asked for a key, whether or not it answered. */
const lastAskedAtMs = new Map<string, number>();
let cachedK8sToken:
  | {
      readonly base: string;
      readonly role: string;
      readonly token: string;
      readonly expiresAtMs: number;
    }
  | undefined;
let clockNowMs: () => number = () => Date.now();

export function setWormOrgCryptoClockForTests(fn: (() => number) | null): void {
  clockNowMs = fn ?? (() => Date.now());
}

export function resetWormOrgCryptoCacheForTests(): void {
  ramCache.clear();
  lastAskedAtMs.clear();
  cachedK8sToken = undefined;
  clockNowMs = () => Date.now();
}

function envTruthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isEnoentError(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";
}

function isPgUndefinedTableError(cause: unknown): boolean {
  return (cause as { code?: unknown } | null | undefined)?.code === "42P01";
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

export function isWormVaultConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.VAULT_ADDR?.trim()) return false;
  if (env.VAULT_KUBERNETES_ROLE?.trim() && kubernetesJwt(env)) return true;
  return Boolean(env.VAULT_TOKEN?.trim());
}

/**
 * True whenever running in hosted multi-tenant mode (`CLAWQL_MANAGED_MULTI_TENANT=1`).
 * In hosted mode, WORM trails MUST wire `orgCrypto.hasExistingEncryptedEntries` to
 * inspect the console audit store before creating a Vault audit key.
 */
export function isHostedMultiTenantWormMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT);
}

/**
 * True when running in hosted multi-tenant mode where plaintext sensitive WORM
 * metadata MUST NOT be written without Vault org-key encryption.
 */
export function isHostedProductionWormVaultRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  if (envTruthy(env.CLAWQL_E2E_HARNESS)) return false;
  if (!envTruthy(env.CLAWQL_MANAGED_MULTI_TENANT)) return false;
  const node = (env.NODE_ENV ?? "").trim().toLowerCase();
  const claw = (env.CLAWQL_ENV ?? "").trim().toLowerCase();
  return node === "production" || claw === "production" || claw === "prod";
}

/** True when metadata carries any non-undefined field outside WORM_SAFE_METADATA_KEYS. */
export function hasSensitiveWormMetadata(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false;
  for (const [k, v] of Object.entries(metadata)) {
    if (v === undefined) continue;
    if (!WORM_SAFE_METADATA_KEYS.has(k)) return true;
  }
  return false;
}

function vaultBase(env: NodeJS.ProcessEnv): string {
  return env.VAULT_ADDR!.trim().replace(/\/$/, "");
}

function vaultDataPath(orgId: string): string {
  return `secret/data/clawql/orgs/${encodeURIComponent(orgId)}/audit-key`;
}

function cacheKey(orgId: string, env: NodeJS.ProcessEnv): string {
  return `${env.VAULT_ADDR?.trim().replace(/\/$/, "") ?? "none"}|${orgId}`;
}

function isCasConflict(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 409) return false;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("check-and-set") || lower.includes("cas") || lower.includes("version mismatch")
  );
}

function resolveStateHomeLocal(env: NodeJS.ProcessEnv): string {
  const raw = env.CLAWQL_HOME?.trim();
  if (raw) return resolve(raw);
  return resolve(homedir(), ".ClawQL");
}

function decodeTombstoneStoreFile(rawText: string, env: NodeJS.ProcessEnv): unknown {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch (cause) {
    throw new AuditError({
      reason: "Erasure tombstones file contains corrupt JSON; refusing to create WORM audit key",
      cause,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuditError({
      reason: "Erasure tombstones file has invalid schema; refusing to create WORM audit key",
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
      throw new AuditError({
        reason:
          "Encrypted erasure tombstones envelope is malformed; refusing to create WORM audit key",
      });
    }
    const keyMaterial =
      env.CLAWQL_ERASURE_TOMBSTONES_KEY?.trim() || env.CLAWQL_BACKUP_ENCRYPTION_KEY?.trim();
    if (!keyMaterial) {
      throw new AuditError({
        reason:
          "Erasure tombstones file is encrypted but CLAWQL_ERASURE_TOMBSTONES_KEY / CLAWQL_BACKUP_ENCRYPTION_KEY is missing; refusing to create WORM audit key",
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
      throw new AuditError({
        reason:
          "Failed to decrypt erasure tombstones file (wrong key or tampered ciphertext); refusing to create WORM audit key",
        cause,
      });
    }
  }
  if (!Array.isArray(parsed.entries)) {
    throw new AuditError({
      reason: "Erasure tombstones file missing entries array; refusing to create WORM audit key",
    });
  }
  return parsed;
}

/**
 * Check whether an organization has a company deletion record so a late write
 * after org deletion NEVER creates a brand-new Vault audit key.
 *
 * FAIL-CLOSED: ONLY `ENOENT` (missing file) or Postgres SQLSTATE `42P01`
 * (table not yet initialized) means "no". Any other DB, FS, parse, or
 * decryption error throws `AuditError` so key creation is REFUSED.
 */
async function hasOrgDeletionRecordRaw(
  orgId: string,
  env: NodeJS.ProcessEnv,
  customCheck?: (orgId: string) => Promise<boolean> | boolean
): Promise<boolean> {
  const targetLower = orgId.trim().toLowerCase();
  if (!targetLower) return false;
  if (customCheck) {
    try {
      if (await customCheck(orgId)) return true;
    } catch (cause) {
      throw new AuditError({
        reason: `Org deletion check failed for ${orgId}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      });
    }
  }

  // 1. Out-of-band erasure tombstones file (ONLY ENOENT means no)
  const configuredPath = env.CLAWQL_ERASURE_TOMBSTONES_PATH?.trim();
  const tombstonesPath = configuredPath
    ? resolve(configuredPath)
    : join(resolveStateHomeLocal(env), ".clawql", "backup-erasure-tombstones.json");
  let tombstoneRaw: string | null = null;
  try {
    tombstoneRaw = await readFile(tombstonesPath, "utf8");
  } catch (cause) {
    if (!isEnoentError(cause)) {
      throw new AuditError({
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

  // 2. Local Auth/account-deletion-jobs.json (ONLY ENOENT means no)
  const jobsPath = join(resolveStateHomeLocal(env), "Auth", "account-deletion-jobs.json");
  let jobsRaw: string | null = null;
  try {
    jobsRaw = await readFile(jobsPath, "utf8");
  } catch (cause) {
    if (!isEnoentError(cause)) {
      throw new AuditError({
        reason: `Failed to read account-deletion-jobs file (${jobsPath}): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
  }
  if (jobsRaw !== null) {
    let doc: { jobs?: unknown };
    try {
      doc = JSON.parse(jobsRaw) as { jobs?: unknown };
    } catch (cause) {
      throw new AuditError({
        reason: `Corrupt JSON in account-deletion-jobs file (${jobsPath}); refusing to create WORM audit key`,
        cause,
      });
    }
    if (!doc || typeof doc !== "object" || (doc.jobs !== undefined && !Array.isArray(doc.jobs))) {
      throw new AuditError({
        reason: `Invalid schema in account-deletion-jobs file (${jobsPath}); refusing to create WORM audit key`,
      });
    }
    const jobs = Array.isArray(doc.jobs) ? doc.jobs : [];
    for (const item of jobs) {
      if (!item || typeof item !== "object") continue;
      const job = item as {
        orgIds?: unknown;
        status?: unknown;
        wormWritten?: unknown;
        steps?: { vault?: { status?: unknown } };
      };
      const orgIds = Array.isArray(job.orgIds) ? job.orgIds : [];
      if (!orgIds.some((id) => typeof id === "string" && id.trim().toLowerCase() === targetLower)) {
        continue;
      }
      if (
        job.status === "completed" ||
        job.wormWritten === true ||
        job.steps?.vault?.status === "completed"
      ) {
        return true;
      }
    }
  }

  // 3. Postgres clawql_erasure_tombstones (fail closed on any DB error other than 42P01)
  const pgUrl =
    env.CLAWQL_STATE_SYSTEM_DATABASE_URL?.trim() || env.CLAWQL_STATE_DATABASE_ADMIN_URL?.trim();
  if (pgUrl) {
    const req = createRequire(import.meta.url);
    const pg = req("pg") as {
      Client: new (cfg: { connectionString: string; connectionTimeoutMillis?: number }) => {
        connect: () => Promise<void>;
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
        end: () => Promise<void>;
      } & PgClientEvents;
    };
    const client = surviveLostConnection(
      new pg.Client({ connectionString: pgUrl, connectionTimeoutMillis: 2_000 }),
      "state"
    );
    try {
      await client.connect();
      try {
        const res = await client.query(
          `SELECT 1 FROM clawql_erasure_tombstones WHERE kind = 'org' AND lower(org_id) = $1 LIMIT 1`,
          [targetLower]
        );
        if (res.rows.length > 0) return true;
      } finally {
        await client.end().catch(() => undefined);
      }
    } catch (cause) {
      if (!isPgUndefinedTableError(cause)) {
        throw new AuditError({
          reason: `Failed to query clawql_erasure_tombstones for org ${orgId}: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          cause,
        });
      }
    }
  }

  return false;
}

/**
 * Check whether the organization already has encrypted (`v1`) WORM entries.
 * FAIL-CLOSED: any storage/DB error throws `AuditError` so key creation is REFUSED.
 */
async function hasExistingEncryptedWormEntriesRaw(
  orgId: string,
  env: NodeJS.ProcessEnv,
  customCheck?: (orgId: string) => Promise<boolean> | boolean
): Promise<boolean> {
  if (customCheck) {
    try {
      if (await customCheck(orgId)) return true;
    } catch (cause) {
      throw new AuditError({
        reason: `Failed to check existing encrypted WORM entries for org ${orgId}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
  }

  const wormPgUrl = env.CLAWQL_WORM_POSTGRES_URL?.trim();
  if (wormPgUrl) {
    const req = createRequire(import.meta.url);
    const pg = req("pg") as {
      Client: new (cfg: { connectionString: string; connectionTimeoutMillis?: number }) => {
        connect: () => Promise<void>;
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
        end: () => Promise<void>;
      } & PgClientEvents;
    };
    const client = surviveLostConnection(
      new pg.Client({ connectionString: wormPgUrl, connectionTimeoutMillis: 2_000 }),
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
          [orgId, WORM_CRYPTO_VERSION]
        );
        if (res.rows.length > 0) return true;
      } finally {
        await client.end().catch(() => undefined);
      }
    } catch (cause) {
      if (!isPgUndefinedTableError(cause)) {
        throw new AuditError({
          reason: `Failed to query worm_entries for existing encrypted rows (org ${orgId}): ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          cause,
        });
      }
    }
  }

  return false;
}

async function resolveVaultToken(env: NodeJS.ProcessEnv): Promise<string> {
  const base = vaultBase(env);
  const role = env.VAULT_KUBERNETES_ROLE?.trim();
  if (role) {
    const now = clockNowMs();
    if (
      cachedK8sToken &&
      cachedK8sToken.base === base &&
      cachedK8sToken.role === role &&
      cachedK8sToken.expiresAtMs > now + 30_000
    ) {
      return cachedK8sToken.token;
    }
    const jwt = kubernetesJwt(env);
    if (!jwt) throw new Error("Vault Kubernetes auth token is missing");
    const mount = env.VAULT_KUBERNETES_AUTH_MOUNT?.trim() || "kubernetes";
    const res = await fetch(`${base}/v1/auth/${encodeURIComponent(mount)}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role, jwt }),
      signal: AbortSignal.timeout(DEFAULT_VAULT_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Vault Kubernetes login failed HTTP ${res.status}`);
    const body = (await res.json()) as {
      auth?: { client_token?: string; lease_duration?: number };
    };
    const token = body.auth?.client_token?.trim();
    if (!token) throw new Error("Vault Kubernetes login returned no client token");
    const leaseSec = typeof body.auth?.lease_duration === "number" ? body.auth.lease_duration : 600;
    cachedK8sToken = { base, role, token, expiresAtMs: now + Math.max(60, leaseSec) * 1000 };
    return token;
  }
  const token = env.VAULT_TOKEN?.trim();
  if (!token) throw new Error("Vault token is not configured");
  return token;
}

async function vaultFetch(
  env: NodeJS.ProcessEnv,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const token = await resolveVaultToken(env);
  return fetch(`${vaultBase(env)}/v1/${path}`, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(DEFAULT_VAULT_TIMEOUT_MS),
    headers: {
      "X-Vault-Token": token,
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

function decodeKey(body: unknown, orgId: string): Buffer {
  const parsed = body as {
    data?: {
      data?: { key?: unknown };
      metadata?: { destroyed?: unknown };
    };
  };
  if (parsed?.data?.metadata?.destroyed === true) {
    throw new Error(`Audit key for org ${orgId} has been destroyed`);
  }
  const raw = parsed?.data?.data?.key;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Vault audit key for org ${orgId} is missing key material`);
  }
  const buf = Buffer.from(raw.trim(), "base64");
  if (buf.length !== 32) {
    throw new Error(`Vault audit key for org ${orgId} must be 32 bytes`);
  }
  return buf;
}

function cachedWithinOutageWindow(orgId: string, env: NodeJS.ProcessEnv): Buffer | null {
  const hit = ramCache.get(cacheKey(orgId, env));
  if (!hit) return null;
  const age = clockNowMs() - hit.cachedAtMs;
  return age >= 0 && age <= WORM_AUDIT_KEY_OUTAGE_CACHE_MAX_MS ? hit.key : null;
}

/** A key that needs no new request. An unanswered request counts too, so an outage is not waited out per entry. */
function reusableKey(orgId: string, env: NodeJS.ProcessEnv, reuseKeyMs: number): Buffer | null {
  const askedAt = lastAskedAtMs.get(cacheKey(orgId, env));
  if (askedAt === undefined || clockNowMs() - askedAt >= reuseKeyMs) return null;
  return cachedWithinOutageWindow(orgId, env);
}

async function readVaultKey(orgId: string, env: NodeJS.ProcessEnv): Promise<Buffer | null> {
  lastAskedAtMs.set(cacheKey(orgId, env), clockNowMs());
  const res = await vaultFetch(env, vaultDataPath(orgId), { method: "GET" });
  if (res.status === 404) {
    ramCache.delete(cacheKey(orgId, env));
    return null;
  }
  if (!res.ok) {
    throw new Error(`Vault audit key read failed HTTP ${res.status}`);
  }
  const key = decodeKey(await res.json(), orgId);
  ramCache.set(cacheKey(orgId, env), { key, cachedAtMs: clockNowMs() });
  return key;
}

export function getOrCreateWormOrgAuditKeyEffect(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly isOrgDeleted?: (orgId: string) => Promise<boolean> | boolean;
    readonly hasExistingEncryptedEntries?: (orgId: string) => Promise<boolean> | boolean;
    readonly reuseKeyMs?: number;
  }
): Effect.Effect<Buffer, AuditError> {
  return Effect.tryPromise({
    try: async () => {
      if (!env.VAULT_ADDR?.trim()) {
        throw new Error("VAULT_ADDR is required for WORM org encryption");
      }
      const reusable = reusableKey(orgId, env, options?.reuseKeyMs ?? 0);
      if (reusable) return reusable;
      try {
        const existing = await readVaultKey(orgId, env);
        if (existing) return existing;

        // Guard #1: Destroyed keys MUST NEVER come back (fail closed on any non-ENOENT check error).
        if (await hasOrgDeletionRecordRaw(orgId, env, options?.isOrgDeleted)) {
          throw new AuditError({
            reason: `Refusing to create Vault audit key for deleted organization ${orgId}`,
          });
        }

        // Guard #2: In hosted mode, refuse key creation if cross-store check is not wired.
        if (
          isHostedMultiTenantWormMode(env) &&
          typeof options?.hasExistingEncryptedEntries !== "function"
        ) {
          throw new AuditError({
            reason:
              "Hosted multi-tenant mode (CLAWQL_MANAGED_MULTI_TENANT=1) refuses to create Vault audit key without hasExistingEncryptedEntries cross-store guard wired",
          });
        }

        // Guard #3: Missing key when org ALREADY has encrypted entries (WORM OR console) MUST NOT create a new key!
        if (
          await hasExistingEncryptedWormEntriesRaw(orgId, env, options?.hasExistingEncryptedEntries)
        ) {
          // Re-check Vault once in case a concurrent first writer created the key right after our GET.
          const recheck = await readVaultKey(orgId, env);
          if (recheck) return recheck;

          emitWormCryptoCriticalAlert({
            event: "audit_key_missing_with_existing_encrypted_entries",
            orgId,
            detail: `Vault returned 404 for org ${orgId} audit-key even though encrypted WORM entries already exist; refusing to create a replacement key`,
          });
          emitWormCryptoCriticalAlert({
            event: "vault_key_destroyed_without_deletion_record",
            orgId,
            detail: `Org ${orgId} audit-key is missing from Vault while encrypted WORM entries exist without a company deletion record`,
          });
          throw new AuditError({
            reason: `Vault audit key is missing for org ${orgId} which already has encrypted WORM entries; refusing to create a new key`,
          });
        }

        const fresh = randomBytes(32);
        const createRes = await vaultFetch(env, vaultDataPath(orgId), {
          method: "POST",
          body: JSON.stringify({
            options: { cas: 0 },
            data: {
              version: 1,
              alg: "aes-256-gcm",
              key: fresh.toString("base64"),
              createdAt: new Date(clockNowMs()).toISOString(),
            },
          }),
        });
        if (createRes.ok) {
          ramCache.set(cacheKey(orgId, env), { key: fresh, cachedAtMs: clockNowMs() });
          return fresh;
        }
        const detail = await createRes.text().catch(() => "");
        if (isCasConflict(createRes.status, detail)) {
          const winner = await readVaultKey(orgId, env);
          if (winner) return winner;
        }
        throw new Error(
          detail
            ? `Vault audit key create failed HTTP ${createRes.status}: ${detail}`
            : `Vault audit key create failed HTTP ${createRes.status}`
        );
      } catch (cause) {
        if (cause instanceof AuditError) {
          throw cause;
        }
        const cached = cachedWithinOutageWindow(orgId, env);
        if (cached) return cached;
        throw cause;
      }
    },
    catch: (cause) =>
      cause instanceof AuditError
        ? cause
        : new AuditError({
            reason: `WORM org audit key unavailable for ${orgId}: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
  });
}

function wormAadBytes(entryId: string, orgId: string, type: string): Buffer {
  return Buffer.from(JSON.stringify({ entryId, orgId, type, v: WORM_CRYPTO_VERSION }), "utf8");
}

type OrgKeyOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly isOrgDeleted?: (orgId: string) => Promise<boolean> | boolean;
  readonly hasExistingEncryptedEntries?: (orgId: string) => Promise<boolean> | boolean;
  readonly reuseKeyMs?: number;
};

/** gRPC has no session of its own, so its session id is `grpc:` and the id of the person. */
export function isPersonalSessionId(
  sessionId: string,
  metadata: Readonly<Record<string, unknown>>
): boolean {
  if (/(^|::)grpc:./.test(sessionId)) return true;
  const { sub } = metadata;
  return typeof sub === "string" && sub !== "" && sessionId.includes(sub);
}

/**
 * The session id of an entry stays readable, so one that names a person is replaced. The same
 * session keeps the same id. Only the company's key can link it to the person: without the key,
 * a plain hash could be found by trying user ids.
 */
export function pseudonymousSessionIdEffect(
  input: { readonly orgId: string; readonly sessionId: string } & OrgKeyOptions
): Effect.Effect<string, AuditError> {
  return getOrCreateWormOrgAuditKeyEffect(input.orgId, input.env ?? process.env, input).pipe(
    Effect.map((key) => {
      const hash = createHmac("sha256", key).update(`worm-session-id:v1:${input.sessionId}`);
      return `session-hmac:${hash.digest("hex").slice(0, 32)}`;
    })
  );
}

export function encryptWormMetadataForOrgEffect(input: {
  readonly entryId: string;
  readonly orgId: string;
  readonly type: string;
  readonly metadata: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
  readonly isOrgDeleted?: (orgId: string) => Promise<boolean> | boolean;
  readonly hasExistingEncryptedEntries?: (orgId: string) => Promise<boolean> | boolean;
  readonly reuseKeyMs?: number;
}): Effect.Effect<Record<string, unknown>, AuditError> {
  return Effect.gen(function* () {
    const safeMeta: Record<string, unknown> = {};
    const sensitive: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input.metadata)) {
      if (v === undefined) continue;
      if (WORM_SAFE_METADATA_KEYS.has(k)) {
        safeMeta[k] = v;
      } else {
        sensitive[k] = v;
      }
    }
    if (Object.keys(sensitive).length === 0) {
      return {
        ...safeMeta,
        orgId: input.orgId,
        cryptoVersion: WORM_CRYPTO_VERSION,
      };
    }
    const key = yield* getOrCreateWormOrgAuditKeyEffect(input.orgId, input.env ?? process.env, {
      isOrgDeleted: input.isOrgDeleted,
      reuseKeyMs: input.reuseKeyMs,
      hasExistingEncryptedEntries: input.hasExistingEncryptedEntries,
    });
    const envelope = yield* Effect.try({
      try: (): WormEncryptedDetailsEnvelope => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(wormAadBytes(input.entryId, input.orgId, input.type));
        const ct = Buffer.concat([
          cipher.update(JSON.stringify(sensitive), "utf8"),
          cipher.final(),
        ]);
        const tag = cipher.getAuthTag();
        return {
          alg: "aes-256-gcm",
          iv: iv.toString("base64"),
          tag: tag.toString("base64"),
          ciphertext: ct.toString("base64"),
        };
      },
      catch: (cause) => new AuditError({ reason: "Failed to encrypt WORM metadata", cause }),
    });
    return {
      ...safeMeta,
      orgId: input.orgId,
      cryptoVersion: WORM_CRYPTO_VERSION,
      encryptedDetails: envelope,
    };
  });
}

export function isWormEntryEncrypted(entry: WORMEntry): boolean {
  const meta = entry.metadata;
  if (!meta || typeof meta !== "object") return false;
  return meta.cryptoVersion === WORM_CRYPTO_VERSION;
}

export function decryptWormEntryDetailsEffect(
  entry: WORMEntry,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<Record<string, unknown> | null, AuditError> {
  return Effect.tryPromise({
    try: async () => {
      const meta = entry.metadata;
      if (!meta || meta.cryptoVersion !== WORM_CRYPTO_VERSION) return null;
      const orgId = typeof meta.orgId === "string" ? meta.orgId.trim() : "";
      const envObj = meta.encryptedDetails as WormEncryptedDetailsEnvelope | undefined;
      if (!orgId || !envObj || envObj.alg !== "aes-256-gcm") return null;
      if (!env.VAULT_ADDR?.trim()) return null;

      let key: Buffer | null;
      try {
        key = await readVaultKey(orgId, env);
      } catch {
        key = cachedWithinOutageWindow(orgId, env);
      }
      if (!key) return null;

      const iv = Buffer.from(envObj.iv, "base64");
      const tag = Buffer.from(envObj.tag, "base64");
      const ct = Buffer.from(envObj.ciphertext, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(wormAadBytes(entry.id, orgId, entry.type));
      decipher.setAuthTag(tag);
      const text = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      return JSON.parse(text) as Record<string, unknown>;
    },
    catch: (cause) => new AuditError({ reason: "Failed to decrypt WORM entry details", cause }),
  });
}
