/**
 * Durable out-of-band erasure tombstones store & post-restore replay (T32 step 4).
 *
 * "Deleted customers must stay deleted."
 *
 * Durability model:
 *   - When Postgres state is enabled (`CLAWQL_STATE_DATABASE_URL` +
 *     `CLAWQL_STATE_SYSTEM_DATABASE_URL`), every erasure tombstone is upserted
 *     into the shared `clawql_erasure_tombstones` Postgres table (so multiple
 *     servers with separate disks share one view) AND mirrored to the
 *     out-of-band backup file (`CLAWQL_ERASURE_TOMBSTONES_PATH`, optionally
 *     encrypted at rest with AES-256-GCM via `CLAWQL_ERASURE_TOMBSTONES_KEY` or
 *     `CLAWQL_BACKUP_ENCRYPTION_KEY`) so a full Postgres + `$CLAWQL_HOME`
 *     restore cannot roll back post-backup erasures.
 *   - Replay is timestamp-scoped: passing `backupCreatedAt` applies ONLY
 *     tombstones where `erasedAt > backupCreatedAt` so a note that was erased
 *     and later recreated before a newer backup survives restoring that newer
 *     backup.
 *   - Preserves the append-only `clawql_audit_chain` invariant (UPDATE/DELETE
 *     blocked by DB triggers; retained per T35 90-day / compliance retention).
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Context, Data, Effect, Layer } from "effect";

import {
  resolveContainedOrgHomeEffect,
  resolveContainedOrgSubpathEffect,
  sanitizeOrgIdEffect,
} from "../org/sanitize-org-id.js";
import { readJsonObjectFile, updateJsonObject } from "./atomic-json-file.js";
import {
  deleteBackupObjectEffect,
  deleteSyncBucketOrgPrefixEffect,
  getBackupObjectEffect,
  isBackupBucketConfigured,
  listBackupObjectsEffect,
  putBackupObjectEffect,
} from "./backup-object-store.js";
import { destroyOrgAuditKeyEffect } from "./audit-crypto.js";
import {
  deletePendingExecutionsForOrgEffect,
  deletePostgresDocumentJobsAndStagingForNoteEffect,
  deletePostgresOrgStateRowsEffect,
  isPathInsideHome,
  listPostgresErasureTombstonesEffect,
  prunePostgresErasureTombstonesEffect,
  resolveStateHome,
  scrubPostgresSystemStateForErasedOrgEffect,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
  upsertPostgresErasureTombstoneEffect,
  verifyPostgresAuditChainAppendOnlyInvariantsEffect,
  type PostgresErasureTombstoneRow,
} from "./postgres-json-state.js";
import { withWxFileLock } from "./wx-file-lock.js";

const TOMBSTONE_STORE_VERSION = 1 as const;
const ENCRYPTED_ENVELOPE_FORMAT = "clawql-tombstones-enc-v1" as const;
const ENVELOPE_AAD = Buffer.from(ENCRYPTED_ENVELOPE_FORMAT, "utf8");
const SCRYPT_KEY_LEN = 32;
const SCRYPT_PARAMS = { N: 16_384, r: 8, p: 1 } as const;

export const AUDIT_CHAIN_RETENTION_NOTE =
  "clawql_audit_chain is append-only (UPDATE/DELETE blocked by database triggers) and holds no document text; retained per T35 90-day and compliance retention policy.";

export class BackupErasureTombstoneError extends Data.TaggedError("BackupErasureTombstoneError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.reason;
  }
}

export type ErasedOrgTombstone = {
  readonly kind: "org";
  readonly orgId: string;
  readonly erasedAt: string;
  readonly deletionRef?: string;
  readonly reason?: string;
};

export type ErasedNoteTombstone = {
  readonly kind: "note";
  readonly orgId: string | null;
  readonly notePath: string;
  /** Optional original document path (e.g. `Documents/<sha256>.pdf`) to remove when unreferenced. */
  readonly originalRelPath?: string;
  /** Optional 64-hex SHA-256 of the original document (for `Documents/pages/<sha256>/` cleanup). */
  readonly originalSha256?: string;
  readonly pathId?: string;
  readonly contentHash?: string;
  readonly erasedAt: string;
  readonly reason?: string;
};

export type BackupErasureTombstoneEntry = ErasedOrgTombstone | ErasedNoteTombstone;

export type BackupErasureTombstoneStoreFile = {
  readonly version: 1;
  readonly updatedAt: string;
  readonly entries: readonly BackupErasureTombstoneEntry[];
};

type EncryptedTombstoneEnvelope = {
  readonly format: typeof ENCRYPTED_ENVELOPE_FORMAT;
  readonly alg: "aes-256-gcm";
  readonly kdf: "scrypt";
  readonly salt: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
};

export type BackupTombstoneReplayReport = {
  readonly tombstonesPath: string;
  readonly targetHome: string;
  readonly backupCreatedAt: string | null;
  readonly tombstonesRead: number;
  readonly skippedPriorToBackupCount: number;
  readonly erasedOrgsApplied: readonly string[];
  readonly erasedNotesApplied: readonly {
    readonly orgId: string | null;
    readonly notePath: string;
    readonly originalRelPath?: string;
  }[];
  readonly originalsRemoved: readonly string[];
  readonly pageDirsRemoved: readonly string[];
  readonly postgresEnabled: boolean;
  readonly postgresOrgRowsDeleted: number;
  readonly postgresDocumentJobsDeleted: number;
  readonly postgresDocumentStagingDeleted: number;
  readonly postgresSystemRowsDeleted: number;
  readonly postgresSystemRowsScrubbed: number;
  readonly pendingExecutionsDeleted: number;
  readonly syncBucketKeysDeleted: readonly string[];
  readonly vaultEnabled: boolean;
  readonly vaultSecretsDestroyed: readonly string[];
  readonly diskPathsRemoved: readonly string[];
  readonly vaultAuditKeysDestroyed: readonly string[];
  readonly vaultConnectionSecretsDestroyed: readonly string[];
  readonly auditChainPreserved: boolean;
  readonly auditChainRetentionNote: string;
};

export const DEFAULT_TOMBSTONE_MAX_BACKUP_RETENTION_DAYS = 35;
export const DEFAULT_TOMBSTONE_GRACE_DAYS = 7;

export type PruneExpiredTombstonesReport = {
  readonly tombstonesPath: string;
  readonly cutoffIso: string;
  readonly maxBackupRetentionDays: number;
  readonly graceDays: number;
  readonly totalRetentionDays: number;
  readonly localPruned: number;
  readonly localKept: number;
  readonly bucketObjectsPruned: number;
  readonly bucketObjectsKept: number;
  readonly postgresPruned: number;
};

function wrapError(reason: string, cause?: unknown): BackupErasureTombstoneError {
  return new BackupErasureTombstoneError({ reason, cause });
}

export function resolveBackupErasureTombstonesPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CLAWQL_ERASURE_TOMBSTONES_PATH?.trim();
  if (configured) return resolve(configured);
  return join(resolveStateHome(env), ".clawql", "backup-erasure-tombstones.json");
}

/**
 * Hosted / Cloud startup guard: `CLAWQL_ERASURE_TOMBSTONES_PATH` must be set
 * and must resolve OUTSIDE `CLAWQL_HOME` so restoring `$CLAWQL_HOME` does not
 * wipe the very tombstones store required to keep erased customers deleted.
 */
export function assertOutOfBandErasureTombstonesPathEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<string, BackupErasureTombstoneError> {
  return Effect.try({
    try: () => {
      const raw = env.CLAWQL_ERASURE_TOMBSTONES_PATH?.trim();
      if (!raw) {
        throw wrapError(
          "CLAWQL_ERASURE_TOMBSTONES_PATH is required in hosted mode and must live outside CLAWQL_HOME. Refusing to start."
        );
      }
      const resolvedTombstones = resolve(raw);
      const resolvedHome = resolveStateHome(env);
      if (isPathInsideHome(resolvedTombstones, resolvedHome)) {
        throw wrapError(
          `CLAWQL_ERASURE_TOMBSTONES_PATH (${resolvedTombstones}) must not be inside CLAWQL_HOME (${resolvedHome}); restoring CLAWQL_HOME would wipe it. Refusing to start.`
        );
      }
      return resolvedTombstones;
    },
    catch: (cause) =>
      cause instanceof BackupErasureTombstoneError
        ? cause
        : wrapError("invalid CLAWQL_ERASURE_TOMBSTONES_PATH", cause),
  });
}

export function assertOutOfBandErasureTombstonesPath(env: NodeJS.ProcessEnv = process.env): string {
  return Effect.runSync(
    assertOutOfBandErasureTombstonesPathEffect(env).pipe(
      Effect.catchTag("BackupErasureTombstoneError", (err) => Effect.die(new Error(err.reason)))
    )
  );
}

function resolveTombstoneEncryptionKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const dedicated = env.CLAWQL_ERASURE_TOMBSTONES_KEY?.trim();
  if (dedicated) return dedicated;
  const shared = env.CLAWQL_BACKUP_ENCRYPTION_KEY?.trim();
  return shared || null;
}

function hasPostgresTombstoneStore(env: NodeJS.ProcessEnv): boolean {
  return Boolean(stateDatabaseUrl(env) && stateSystemDatabaseUrl(env));
}

function tombstoneKeyForEntry(entry: BackupErasureTombstoneEntry): string {
  if (entry.kind === "org") {
    return `org:${entry.orgId.toLowerCase()}`;
  }
  const orgScope = entry.orgId ? entry.orgId.toLowerCase() : "_host_";
  return `note:${orgScope}:${entry.notePath}`;
}

function toPostgresRow(entry: BackupErasureTombstoneEntry): PostgresErasureTombstoneRow {
  if (entry.kind === "org") {
    return {
      tombstoneKey: tombstoneKeyForEntry(entry),
      kind: "org",
      orgId: entry.orgId,
      notePath: null,
      originalRelPath: null,
      pathId: null,
      contentHash: null,
      deletionRef: entry.deletionRef ?? null,
      reason: entry.reason ?? null,
      erasedAt: entry.erasedAt,
    };
  }
  return {
    tombstoneKey: tombstoneKeyForEntry(entry),
    kind: "note",
    orgId: entry.orgId,
    notePath: entry.notePath,
    originalRelPath: entry.originalRelPath ?? null,
    pathId: entry.pathId ?? null,
    contentHash: entry.contentHash ?? null,
    deletionRef: null,
    reason: entry.reason ?? null,
    erasedAt: entry.erasedAt,
  };
}

function fromPostgresRow(row: PostgresErasureTombstoneRow): BackupErasureTombstoneEntry | null {
  if (row.kind === "org" && row.orgId) {
    return {
      kind: "org",
      orgId: row.orgId,
      erasedAt: row.erasedAt,
      deletionRef: row.deletionRef ?? undefined,
      reason: row.reason ?? undefined,
    };
  }
  if (row.kind === "note" && row.notePath) {
    return {
      kind: "note",
      orgId: row.orgId,
      notePath: row.notePath,
      originalRelPath: row.originalRelPath ?? undefined,
      pathId: row.pathId ?? undefined,
      contentHash: row.contentHash ?? undefined,
      erasedAt: row.erasedAt,
      reason: row.reason ?? undefined,
    };
  }
  return null;
}

function mergeTombstoneEntry(
  existing: BackupErasureTombstoneEntry,
  incoming: BackupErasureTombstoneEntry
): BackupErasureTombstoneEntry {
  const existingMs = Date.parse(existing.erasedAt);
  const incomingMs = Date.parse(incoming.erasedAt);
  const latestErasedAt =
    Number.isFinite(incomingMs) && (!Number.isFinite(existingMs) || incomingMs >= existingMs)
      ? incoming.erasedAt
      : existing.erasedAt;

  if (existing.kind === "org" && incoming.kind === "org") {
    return {
      kind: "org",
      orgId: incoming.orgId,
      erasedAt: latestErasedAt,
      deletionRef: incoming.deletionRef ?? existing.deletionRef,
      reason: incoming.reason ?? existing.reason,
    };
  }
  if (existing.kind === "note" && incoming.kind === "note") {
    return {
      kind: "note",
      orgId: incoming.orgId,
      notePath: incoming.notePath,
      originalRelPath: incoming.originalRelPath ?? existing.originalRelPath,
      originalSha256: incoming.originalSha256 ?? existing.originalSha256,
      pathId: incoming.pathId ?? existing.pathId,
      contentHash: incoming.contentHash ?? existing.contentHash,
      erasedAt: latestErasedAt,
      reason: incoming.reason ?? existing.reason,
    };
  }
  return incoming;
}

function mergeTombstoneLists(
  a: readonly BackupErasureTombstoneEntry[],
  b: readonly BackupErasureTombstoneEntry[]
): BackupErasureTombstoneEntry[] {
  const byKey = new Map<string, BackupErasureTombstoneEntry>();
  for (const entry of [...a, ...b]) {
    const key = tombstoneKeyForEntry(entry);
    const prev = byKey.get(key);
    byKey.set(key, prev ? mergeTombstoneEntry(prev, entry) : entry);
  }
  return Array.from(byKey.values());
}

function normalizeNoteRelPath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || isAbsolute(cleaned)) {
    throw wrapError(`invalid note path for tombstone: ${raw}`);
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === ".." || s.includes("\0"))) {
    throw wrapError(`note path must stay relative without traversal: ${raw}`);
  }
  return segments.join("/");
}

function resolveContainedSubpath(root: string, rel: string): string {
  const absRoot = resolve(root);
  const absTarget = resolve(absRoot, rel);
  const relBack = relative(absRoot, absTarget);
  if (!relBack || relBack.startsWith("..") || isAbsolute(relBack)) {
    throw wrapError(`path escapes root (${absRoot}): ${rel}`);
  }
  return absTarget;
}

function isEncryptedEnvelope(value: unknown): value is EncryptedTombstoneEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.format === ENCRYPTED_ENVELOPE_FORMAT &&
    rec.alg === "aes-256-gcm" &&
    rec.kdf === "scrypt" &&
    typeof rec.salt === "string" &&
    typeof rec.iv === "string" &&
    typeof rec.tag === "string" &&
    typeof rec.ciphertext === "string"
  );
}

function encryptStoreJson(plaintext: string, keyMaterial: string): EncryptedTombstoneEnvelope {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(keyMaterial, salt, SCRYPT_KEY_LEN, SCRYPT_PARAMS);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(ENVELOPE_AAD);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: ENCRYPTED_ENVELOPE_FORMAT,
    alg: "aes-256-gcm",
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

function decryptStoreJson(envelope: EncryptedTombstoneEnvelope, keyMaterial: string): string {
  try {
    const salt = Buffer.from(envelope.salt, "base64");
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    const key = scryptSync(keyMaterial, salt, SCRYPT_KEY_LEN, SCRYPT_PARAMS);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(ENVELOPE_AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (cause) {
    throw wrapError(
      "failed to decrypt erasure tombstones store (wrong key or tampered ciphertext)",
      cause
    );
  }
}

function parseStorePayload(raw: unknown, filePath: string): BackupErasureTombstoneStoreFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw wrapError(`corrupt erasure tombstones store (expected object): ${filePath}`);
  }
  const rec = raw as Record<string, unknown>;
  if (rec.version !== TOMBSTONE_STORE_VERSION || !Array.isArray(rec.entries)) {
    throw wrapError(`corrupt erasure tombstones store (invalid schema): ${filePath}`);
  }
  const entries: BackupErasureTombstoneEntry[] = [];
  for (const item of rec.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (
      entry.kind === "org" &&
      typeof entry.orgId === "string" &&
      entry.orgId.trim() &&
      typeof entry.erasedAt === "string"
    ) {
      entries.push({
        kind: "org",
        orgId: entry.orgId.trim(),
        erasedAt: entry.erasedAt,
        deletionRef: typeof entry.deletionRef === "string" ? entry.deletionRef : undefined,
        reason: typeof entry.reason === "string" ? entry.reason : undefined,
      });
    } else if (
      entry.kind === "note" &&
      typeof entry.notePath === "string" &&
      entry.notePath.trim() &&
      typeof entry.erasedAt === "string"
    ) {
      const orgId =
        typeof entry.orgId === "string" && entry.orgId.trim() ? entry.orgId.trim() : null;
      entries.push({
        kind: "note",
        orgId,
        notePath: entry.notePath.trim().replace(/\\/g, "/"),
        originalRelPath:
          typeof entry.originalRelPath === "string" && entry.originalRelPath.trim()
            ? entry.originalRelPath.trim().replace(/\\/g, "/")
            : undefined,
        originalSha256:
          typeof entry.originalSha256 === "string" &&
          /^[0-9a-f]{64}$/i.test(entry.originalSha256.trim())
            ? entry.originalSha256.trim().toLowerCase()
            : undefined,
        pathId: typeof entry.pathId === "string" ? entry.pathId : undefined,
        contentHash: typeof entry.contentHash === "string" ? entry.contentHash : undefined,
        erasedAt: entry.erasedAt,
        reason: typeof entry.reason === "string" ? entry.reason : undefined,
      });
    }
  }
  return {
    version: TOMBSTONE_STORE_VERSION,
    updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
    entries,
  };
}

async function readStoreRaw(
  filePath: string,
  keyMaterial: string | null
): Promise<BackupErasureTombstoneStoreFile> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (cause: unknown) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        version: TOMBSTONE_STORE_VERSION,
        updatedAt: new Date(0).toISOString(),
        entries: [],
      };
    }
    throw wrapError(`failed to read erasure tombstones store: ${filePath}`, cause);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw wrapError(`corrupt JSON in erasure tombstones store: ${filePath}`, cause);
  }
  if (isEncryptedEnvelope(parsed)) {
    if (!keyMaterial) {
      throw wrapError(
        `erasure tombstones store is encrypted (${filePath}); set CLAWQL_ERASURE_TOMBSTONES_KEY or CLAWQL_BACKUP_ENCRYPTION_KEY`
      );
    }
    const decryptedText = decryptStoreJson(parsed, keyMaterial);
    let decryptedParsed: unknown;
    try {
      decryptedParsed = JSON.parse(decryptedText);
    } catch (cause) {
      throw wrapError(`corrupt decrypted payload in erasure tombstones store: ${filePath}`, cause);
    }
    return parseStorePayload(decryptedParsed, filePath);
  }
  return parseStorePayload(parsed, filePath);
}

async function writeStoreAtomic(
  filePath: string,
  store: BackupErasureTombstoneStoreFile,
  keyMaterial: string | null
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const plaintext = `${JSON.stringify(store, null, 2)}\n`;
  const serialized = keyMaterial
    ? `${JSON.stringify(encryptStoreJson(plaintext, keyMaterial), null, 2)}\n`
    : plaintext;
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tmpPath, filePath);
  } catch (cause) {
    await unlink(tmpPath).catch(() => undefined);
    throw wrapError(`failed to replace erasure tombstones store: ${filePath}`, cause);
  }
}

async function mutateStore(
  filePath: string,
  keyMaterial: string | null,
  updater: (current: BackupErasureTombstoneStoreFile) => readonly BackupErasureTombstoneEntry[]
): Promise<BackupErasureTombstoneStoreFile> {
  await mkdir(dirname(filePath), { recursive: true });
  return withWxFileLock(`${filePath}.lock`, async () => {
    const current = await readStoreRaw(filePath, keyMaterial);
    const nextEntries = updater(current);
    const next: BackupErasureTombstoneStoreFile = {
      version: TOMBSTONE_STORE_VERSION,
      updatedAt: new Date().toISOString(),
      entries: nextEntries,
    };
    await writeStoreAtomic(filePath, next, keyMaterial);
    return next;
  });
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await stat(absPath);
    return true;
  } catch {
    return false;
  }
}

async function removeDiskPathIfExists(absPath: string, removed: string[]): Promise<boolean> {
  if (!(await pathExists(absPath))) return false;
  await rm(absPath, { recursive: true, force: true });
  removed.push(absPath);
  return true;
}

async function removeDiskOrgTaggedJsonDir(
  dirPath: string,
  label: string,
  orgId: string,
  removed?: string[]
): Promise<number> {
  const idLower = orgId.trim().toLowerCase();
  if (!idLower) return 0;
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    const detail = err instanceof Error ? err.message : String(err);
    throw new BackupErasureTombstoneError({
      reason: `failed to read ${label} directory ${dirPath}: ${detail}`,
      cause: err,
    });
  }
  let count = 0;
  const failures: Array<{ readonly path: string; readonly error: unknown }> = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const abs = join(dirPath, name);
    try {
      const raw = await readFile(abs, "utf8");
      const body = JSON.parse(raw) as Record<string, unknown>;
      const markerOrg = typeof body?.orgId === "string" ? body.orgId.trim().toLowerCase() : "";
      if (markerOrg === idLower) {
        await unlink(abs);
        removed?.push(abs);
        count += 1;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      failures.push({ path: abs, error: err });
    }
  }
  if (failures.length > 0) {
    const summary = failures
      .map((f) => `${f.path}: ${f.error instanceof Error ? f.error.message : String(f.error)}`)
      .join("; ");
    throw new BackupErasureTombstoneError({
      reason: `failed to clean ${failures.length} ${label} entr${failures.length === 1 ? "y" : "ies"} for org ${orgId}: ${summary}`,
      cause:
        failures.length === 1
          ? failures[0]!.error
          : new AggregateError(
              failures.map((f) => f.error),
              summary
            ),
    });
  }
  return count;
}

/**
 * Delete file-mode system-level terminal cleanup index markers under
 * `$CLAWQL_HOME/Dashboard/agent-chat-terminal-cleanup-index/*.json` whose JSON
 * `orgId` matches the erased organization.
 */
export async function removeDiskTerminalCleanupIndexForOrg(
  targetHome: string,
  orgId: string,
  removed?: string[]
): Promise<number> {
  return removeDiskOrgTaggedJsonDir(
    join(targetHome, "Dashboard", "agent-chat-terminal-cleanup-index"),
    "terminal cleanup index",
    orgId,
    removed
  );
}

/**
 * Delete file-mode system-level runner watch entries under
 * `$CLAWQL_HOME/Dashboard/runner-channel-watch/*.json` whose JSON
 * `orgId` matches the erased organization.
 */
export async function removeDiskRunnerChannelWatchForOrg(
  targetHome: string,
  orgId: string,
  removed?: string[]
): Promise<number> {
  return removeDiskOrgTaggedJsonDir(
    join(targetHome, "Dashboard", "runner-channel-watch"),
    "runner channel watch",
    orgId,
    removed
  );
}

export async function scrubDiskSystemJsonForErasedOrg(
  targetHome: string,
  orgId: string
): Promise<void> {
  const idLower = orgId.toLowerCase();

  // 1. Payments/org-credits.json
  const orgCreditsPath = join(targetHome, "Payments", "org-credits.json");
  if (await pathExists(orgCreditsPath)) {
    const raw = await readFile(orgCreditsPath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
    const orgs = body.orgs;
    if (orgs && typeof orgs === "object" && !Array.isArray(orgs)) {
      const map = { ...(orgs as Record<string, unknown>) };
      let changed = false;
      for (const key of Object.keys(map)) {
        if (key === orgId || key.toLowerCase() === idLower) {
          delete map[key];
          changed = true;
        }
      }
      if (changed) {
        await writeFile(orgCreditsPath, `${JSON.stringify({ ...body, orgs: map }, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    }
  }

  // 2. Auth/identities.json
  const identitiesPath = join(targetHome, "Auth", "identities.json");
  if (await pathExists(identitiesPath)) {
    const raw = await readFile(identitiesPath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
    if (Array.isArray(body.users)) {
      let changed = false;
      const now = new Date().toISOString();
      const users = body.users.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        const rec = entry as Record<string, unknown>;
        if (!Array.isArray(rec.orgIds)) return entry;
        const filtered = rec.orgIds.filter(
          (item) =>
            typeof item !== "string" || (item !== orgId && item.trim().toLowerCase() !== idLower)
        );
        if (filtered.length !== rec.orgIds.length) {
          changed = true;
          return { ...rec, orgIds: filtered, updatedAt: now };
        }
        return entry;
      });
      if (changed) {
        await writeFile(identitiesPath, `${JSON.stringify({ ...body, users }, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    }
  }

  // 3. Auth/issued-api-key-orgs.json
  const apiKeyIdxPath = join(targetHome, "Auth", "issued-api-key-orgs.json");
  if (await pathExists(apiKeyIdxPath)) {
    const raw = await readFile(apiKeyIdxPath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
    const keys = body.keys;
    if (keys && typeof keys === "object" && !Array.isArray(keys)) {
      const nextKeys: Record<string, unknown> = {};
      let changed = false;
      const prefix = `orgs/${orgId}/`;
      const prefixLower = `orgs/${idLower}/`;
      for (const [k, v] of Object.entries(keys as Record<string, unknown>)) {
        const rec =
          v && typeof v === "object" && !Array.isArray(v)
            ? (v as { orgId?: unknown; path?: unknown })
            : null;
        const recOrg = typeof rec?.orgId === "string" ? rec.orgId.trim() : "";
        const recPath = typeof rec?.path === "string" ? rec.path.trim() : "";
        if (
          recOrg === orgId ||
          recOrg.toLowerCase() === idLower ||
          recPath.startsWith(prefix) ||
          recPath.toLowerCase().startsWith(prefixLower)
        ) {
          changed = true;
        } else {
          nextKeys[k] = v;
        }
      }
      if (changed) {
        await writeFile(
          apiKeyIdxPath,
          `${JSON.stringify({ ...body, keys: nextKeys }, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 }
        );
      }
    }
  }

  // 4. Dashboard/agent-chat-automation-index.json
  const automationIdxPath = join(targetHome, "Dashboard", "agent-chat-automation-index.json");
  if (await pathExists(automationIdxPath)) {
    const raw = await readFile(automationIdxPath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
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
        await writeFile(
          automationIdxPath,
          `${JSON.stringify({ ...body, entries: nextEntries }, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 }
        );
      }
    }
  }

  // 5. Payments/org-team-invites.json
  const invitesPath = join(targetHome, "Payments", "org-team-invites.json");
  if (await pathExists(invitesPath)) {
    const raw = await readFile(invitesPath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
    const invites = body.invites;
    if (invites && typeof invites === "object" && !Array.isArray(invites)) {
      const nextInvites: Record<string, unknown> = {};
      let changed = false;
      for (const [k, v] of Object.entries(invites as Record<string, unknown>)) {
        const recOrg =
          v &&
          typeof v === "object" &&
          !Array.isArray(v) &&
          typeof (v as { orgId?: unknown }).orgId === "string"
            ? (v as { orgId: string }).orgId.trim().toLowerCase()
            : "";
        if (recOrg === idLower) {
          changed = true;
        } else {
          nextInvites[k] = v;
        }
      }
      if (changed) {
        await writeFile(
          invitesPath,
          `${JSON.stringify({ ...body, invites: nextInvites }, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 }
        );
      }
    }
  }

  // 6. Payments/usage.json
  const usagePath = join(targetHome, "Payments", "usage.json");
  if (await pathExists(usagePath)) {
    const raw = await readFile(usagePath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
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
        if (k === orgId || k.trim().toLowerCase() === idLower) {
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
      await writeFile(usagePath, `${JSON.stringify(nextBody, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
  }

  // 7. Payments/cancelled-org-reminder-claims.json
  const claimsPath = join(targetHome, "Payments", "cancelled-org-reminder-claims.json");
  if (await pathExists(claimsPath)) {
    const raw = await readFile(claimsPath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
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
        await writeFile(
          claimsPath,
          `${JSON.stringify({ ...body, claims: nextClaims }, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 }
        );
      }
    }
  }

  // 8. Auth/account-deletion-jobs.json — scrub PII and computer labels on completed jobs
  const deletionJobsPath = join(targetHome, "Auth", "account-deletion-jobs.json");
  if (await pathExists(deletionJobsPath)) {
    const raw = await readFile(deletionJobsPath, "utf8");
    const body = JSON.parse(raw) as Record<string, unknown>;
    if (Array.isArray(body.jobs)) {
      let changed = false;
      const stripLabels = (rawList: unknown): { list: unknown; stripped: boolean } => {
        if (!Array.isArray(rawList)) return { list: rawList, stripped: false };
        let stripped = false;
        const list = rawList.map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
          if (!("label" in entry)) return entry;
          stripped = true;
          const { label: _dropLabel, ...rest } = entry as Record<string, unknown>;
          return rest;
        });
        return { list, stripped };
      };
      const nextJobs = body.jobs.map((rawJob) => {
        if (!rawJob || typeof rawJob !== "object" || Array.isArray(rawJob)) return rawJob;
        const job = rawJob as Record<string, unknown>;
        if (job.status !== "completed") return rawJob;
        const orgIds = Array.isArray(job.orgIds)
          ? job.orgIds.filter((v): v is string => typeof v === "string")
          : [];
        const matchesOrg = orgIds.some((o) => o === orgId || o.trim().toLowerCase() === idLower);

        let jobChanged = false;
        const nextJob: Record<string, unknown> = { ...job };

        if (job.steps && typeof job.steps === "object" && !Array.isArray(job.steps)) {
          const steps = { ...(job.steps as Record<string, unknown>) };
          const runners = steps.runners;
          if (runners && typeof runners === "object" && !Array.isArray(runners)) {
            const runnersRec = runners as Record<string, unknown>;
            const { list, stripped } = stripLabels(runnersRec.scheduledComputers);
            if (stripped) {
              steps.runners = { ...runnersRec, scheduledComputers: list };
              nextJob.steps = steps;
              jobChanged = true;
            }
          }
        }
        if ("scheduledComputers" in job) {
          const { list, stripped } = stripLabels(job.scheduledComputers);
          if (stripped) {
            nextJob.scheduledComputers = list;
            jobChanged = true;
          }
        }

        if (matchesOrg) {
          const hasStripe =
            Array.isArray(job.stripeCustomerIds) && job.stripeCustomerIds.length > 0;
          const hasSub = Array.isArray(job.supabaseSubjects) && job.supabaseSubjects.length > 0;
          const hasEmail = "email" in job || "emails" in job || "userEmail" in job;
          if (hasStripe || hasSub || hasEmail) {
            delete nextJob.email;
            delete nextJob.emails;
            delete nextJob.userEmail;
            nextJob.stripeCustomerIds = [];
            nextJob.supabaseSubjects = [];
            jobChanged = true;
          }
        }
        if (!jobChanged) return rawJob;
        changed = true;
        return nextJob;
      });
      if (changed) {
        await writeFile(
          deletionJobsPath,
          `${JSON.stringify({ ...body, jobs: nextJobs }, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 }
        );
      }
    }
  }

  // 9. Dashboard/runner-pending-org-wipe/*.json — strip any legacy `label` from already-saved records
  const pendingWipeDir = join(targetHome, "Dashboard", "runner-pending-org-wipe");
  if (await pathExists(pendingWipeDir)) {
    const entries = await readdir(pendingWipeDir).catch(() => [] as string[]);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const abs = join(pendingWipeDir, name);
      try {
        const raw = await readFile(abs, "utf8");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        if (!("label" in parsed)) continue;
        const { label: _dropLabel, ...rest } = parsed;
        await writeFile(abs, `${JSON.stringify(rest, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      } catch {
        // Ignore unreadable/corrupt legacy file here; sweep/auth fail-closes on it.
      }
    }
  }
}

/**
 * Remove per-org system-level disk artifacts (`idp-archive/<orgId>`,
 * `Payments/credits-*`, `Dashboard/agent-chat-terminal-cleanup-index/*`,
 * `Dashboard/runner-channel-watch/*`) and scrub the erased org's entries from
 * shared root system JSON stores on disk. Used by BOTH live org deletion and
 * post-restore tombstone replay.
 */
export async function scrubDiskSystemStateForErasedOrg(
  targetHome: string,
  orgId: string,
  options?: { readonly scrubSharedJson?: boolean; readonly removed?: string[] }
): Promise<string[]> {
  const removed = options?.removed ?? [];
  const safeId = Effect.runSync(
    sanitizeOrgIdEffect(orgId).pipe(
      Effect.catchTag("OrgIdPathError", (err) =>
        Effect.die(new Error(err.detail ?? `invalid org id (${err.reason})`))
      )
    )
  );
  const idpArchiveOrgDir = resolveContainedSubpath(join(targetHome, "idp-archive"), safeId);
  await removeDiskPathIfExists(idpArchiveOrgDir, removed);
  await removeDiskPathIfExists(
    join(targetHome, "Payments", "credits-balances", `${safeId}.json`),
    removed
  );
  await removeDiskPathIfExists(
    join(targetHome, "Payments", "credits-transfers", `${safeId}.json`),
    removed
  );
  await removeDiskPathIfExists(join(targetHome, "Payments", "credits-history", safeId), removed);
  await removeDiskTerminalCleanupIndexForOrg(targetHome, safeId, removed);
  await removeDiskRunnerChannelWatchForOrg(targetHome, safeId, removed);
  if (options?.scrubSharedJson !== false) {
    await scrubDiskSystemJsonForErasedOrg(targetHome, safeId);
  }
  return removed;
}

export function scrubDiskSystemStateForErasedOrgEffect(input: {
  readonly targetHome: string;
  readonly orgId: string;
  readonly scrubSharedJson?: boolean;
}): Effect.Effect<readonly string[], BackupErasureTombstoneError> {
  return Effect.tryPromise({
    try: () =>
      scrubDiskSystemStateForErasedOrg(input.targetHome, input.orgId, {
        scrubSharedJson: input.scrubSharedJson,
      }),
    catch: (cause) =>
      cause instanceof BackupErasureTombstoneError
        ? cause
        : wrapError(`failed to scrub disk system state for org ${input.orgId}`, cause),
  });
}

const DEFAULT_K8S_SA_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";

async function readVaultKubernetesJwt(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const inline = env.VAULT_KUBERNETES_JWT?.trim();
  if (inline) return inline;
  const tokenPath = env.VAULT_KUBERNETES_TOKEN_PATH?.trim() || DEFAULT_K8S_SA_TOKEN_PATH;
  try {
    const raw = (await readFile(tokenPath, "utf8")).trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

export function isVaultConfiguredForErasure(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VAULT_ADDR?.trim());
}

async function resolveVaultAuthToken(env: NodeJS.ProcessEnv): Promise<string> {
  const base = env.VAULT_ADDR!.trim().replace(/\/+$/, "");
  const role = env.VAULT_KUBERNETES_ROLE?.trim();
  if (role) {
    const jwt = await readVaultKubernetesJwt(env);
    if (!jwt) {
      const fallbackToken = env.VAULT_TOKEN?.trim();
      if (fallbackToken) return fallbackToken;
      throw wrapError(
        "Vault is configured (VAULT_ADDR + VAULT_KUBERNETES_ROLE) but no Kubernetes service-account JWT or VAULT_TOKEN is available; refusing to skip Vault secret destruction"
      );
    }
    const mount = env.VAULT_KUBERNETES_AUTH_MOUNT?.trim() || "kubernetes";
    const res = await fetch(`${base}/v1/auth/${encodeURIComponent(mount)}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role, jwt }),
    });
    if (!res.ok) {
      throw wrapError(`Vault Kubernetes login failed HTTP ${res.status}`);
    }
    const body = (await res.json()) as { auth?: { client_token?: string } };
    const clientToken = body.auth?.client_token?.trim();
    if (!clientToken) throw wrapError("Vault Kubernetes login returned no client token");
    return clientToken;
  }
  const token = env.VAULT_TOKEN?.trim();
  if (!token) {
    throw wrapError(
      "Vault is configured (VAULT_ADDR is set) but VAULT_TOKEN is missing; refusing to skip Vault secret destruction"
    );
  }
  return token;
}

/**
 * Destroy HashiCorp Vault KV v2 metadata (and all versions) for an erased org's
 * `connection-secrets`. Fails closed whenever `VAULT_ADDR` is configured and
 * auth/token is missing or fails; treats HTTP 404 as already gone (T35 Decision 9).
 */
export function destroyVaultConnectionSecretsForErasedOrgEffect(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean, BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    if (!isVaultConfiguredForErasure(env)) return false;
    const safeOrgId = yield* sanitizeOrgIdEffect(orgId).pipe(
      Effect.mapError((err) => wrapError(err.detail ?? `invalid org id (${err.reason})`, err))
    );
    return yield* Effect.tryPromise({
      try: async () => {
        const base = env.VAULT_ADDR!.trim().replace(/\/+$/, "");
        const token = await resolveVaultAuthToken(env);
        const path = `secret/metadata/clawql/orgs/${encodeURIComponent(safeOrgId)}/connection-secrets`;
        const res = await fetch(`${base}/v1/${path}`, {
          method: "DELETE",
          headers: { "X-Vault-Token": token },
        });
        if (res.status === 200 || res.status === 204 || res.status === 404) {
          return true;
        }
        const detail = await res.text().catch(() => "");
        throw wrapError(
          `Vault post-restore destroy failed for org ${safeOrgId} (HTTP ${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`
        );
      },
      catch: (cause) =>
        cause instanceof BackupErasureTombstoneError
          ? cause
          : wrapError(`failed to destroy Vault connection-secrets for org ${safeOrgId}`, cause),
    });
  });
}

async function scrubMarkdownCatalogLines(filePath: string, notePath: string): Promise<void> {
  if (!(await pathExists(filePath))) return;
  const raw = await readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const filtered = lines.filter((line) => !line.includes(notePath));
  if (filtered.length !== lines.length) {
    await writeFile(filePath, filtered.join("\n"), "utf8");
  }
}

function extractOriginalSha256(originalRelPath?: string, explicitSha?: string): string | null {
  if (explicitSha && /^[0-9a-f]{64}$/i.test(explicitSha.trim())) {
    return explicitSha.trim().toLowerCase();
  }
  if (originalRelPath) {
    const m = originalRelPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .match(/^Documents\/([0-9a-f]{64})(?:\.[^/]+)?$/i);
    if (m?.[1]) return m[1].toLowerCase();
  }
  return null;
}

function uploadReferencesOriginal(
  rec: Record<string, unknown>,
  originalRelPath: string | undefined,
  originalSha256: string | null
): boolean {
  const candidates = [
    rec.originalRelPath,
    rec.originalPath,
    rec.documentPath,
    rec.sourceOriginalPath,
  ];
  for (const v of candidates) {
    if (typeof v !== "string") continue;
    const norm = v.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (originalRelPath && norm === originalRelPath) return true;
    if (originalSha256) {
      const candidateSha = extractOriginalSha256(norm);
      if (candidateSha === originalSha256) return true;
    }
  }
  if (
    originalSha256 &&
    typeof rec.originalSha256 === "string" &&
    rec.originalSha256.trim().toLowerCase() === originalSha256
  ) {
    return true;
  }
  return false;
}

function uploadTombstoneEntryToBucketEffect(
  entry: BackupErasureTombstoneEntry,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    if (!isBackupBucketConfigured(env)) return;
    const keyMaterial = resolveTombstoneEncryptionKey(env);
    if (!keyMaterial) {
      return yield* Effect.fail(
        wrapError(
          "CLAWQL_ERASURE_TOMBSTONES_KEY or CLAWQL_BACKUP_ENCRYPTION_KEY is required when uploading erasure tombstones to CLAWQL_BACKUP_BUCKET"
        )
      );
    }
    const payload: BackupErasureTombstoneStoreFile = {
      version: TOMBSTONE_STORE_VERSION,
      updatedAt: entry.erasedAt,
      entries: [entry],
    };
    const envelope = encryptStoreJson(`${JSON.stringify(payload, null, 2)}\n`, keyMaterial);
    const keyHash = createHash("sha256")
      .update(tombstoneKeyForEntry(entry), "utf8")
      .digest("hex")
      .slice(0, 16);
    const safeTs = entry.erasedAt.replace(/[^0-9A-Za-z]/g, "");
    const objectKey = `tombstones/entries/${safeTs}-${keyHash}.enc.json`;
    yield* putBackupObjectEffect({
      key: objectKey,
      body: `${JSON.stringify(envelope, null, 2)}\n`,
      contentType: "application/json",
      env,
    }).pipe(Effect.mapError((err) => wrapError(err.reason, err)));
  });
}

function readTombstonesFromBucketEffect(
  env: NodeJS.ProcessEnv
): Effect.Effect<readonly BackupErasureTombstoneEntry[], BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    if (!isBackupBucketConfigured(env)) return [];
    const keyMaterial = resolveTombstoneEncryptionKey(env);
    const keys = yield* listBackupObjectsEffect({
      prefix: "tombstones/entries/",
      env,
    }).pipe(Effect.mapError((err) => wrapError(err.reason, err)));

    const entries: BackupErasureTombstoneEntry[] = [];
    for (const key of keys) {
      if (!key.endsWith(".enc.json") && !key.endsWith(".json")) continue;
      const fetched = yield* getBackupObjectEffect({ key, env }).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
      const parsed = yield* Effect.try({
        try: () => JSON.parse(fetched.body.toString("utf8")) as unknown,
        catch: (cause) => wrapError(`corrupt tombstone object in bucket (${key})`, cause),
      });
      const store = yield* Effect.try({
        try: () => {
          if (isEncryptedEnvelope(parsed)) {
            if (!keyMaterial) {
              throw wrapError(
                `encrypted tombstone object in bucket (${key}) requires CLAWQL_ERASURE_TOMBSTONES_KEY or CLAWQL_BACKUP_ENCRYPTION_KEY`
              );
            }
            const dec = decryptStoreJson(parsed, keyMaterial);
            return parseStorePayload(JSON.parse(dec), key);
          }
          return parseStorePayload(parsed, key);
        },
        catch: (cause) =>
          cause instanceof BackupErasureTombstoneError
            ? cause
            : wrapError(`failed to decode tombstone object from bucket (${key})`, cause),
      });
      entries.push(...store.entries);
    }
    return entries;
  });
}

export function recordErasedOrgTombstoneEffect(input: {
  readonly orgId: string;
  readonly deletionRef?: string;
  readonly reason?: string;
  readonly erasedAt?: string;
  readonly tombstonesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BackupErasureTombstoneStoreFile, BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = yield* sanitizeOrgIdEffect(input.orgId).pipe(
      Effect.mapError((err) => wrapError(err.detail ?? `invalid org id (${err.reason})`, err))
    );
    const filePath = input.tombstonesPath
      ? resolve(input.tombstonesPath)
      : resolveBackupErasureTombstonesPath(env);
    const key = resolveTombstoneEncryptionKey(env);
    const entry: ErasedOrgTombstone = {
      kind: "org",
      orgId,
      erasedAt: input.erasedAt ?? new Date().toISOString(),
      deletionRef: input.deletionRef?.trim() || undefined,
      reason: input.reason?.trim() || undefined,
    };

    // 1. Shared Postgres store first when Postgres state is active (two-server durability).
    if (hasPostgresTombstoneStore(env)) {
      yield* upsertPostgresErasureTombstoneEffect(toPostgresRow(entry), env).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
    }

    // 2. Immediate encrypted upload to backup bucket when CLAWQL_BACKUP_BUCKET is configured (fail closed).
    yield* uploadTombstoneEntryToBucketEffect(entry, env);

    // 3. Out-of-band local/PVC backup mirror (survives full Postgres + CLAWQL_HOME restore).
    return yield* Effect.tryPromise({
      try: () =>
        mutateStore(filePath, key, (current) => mergeTombstoneLists(current.entries, [entry])),
      catch: (cause) =>
        cause instanceof BackupErasureTombstoneError
          ? cause
          : wrapError("failed to record erased org tombstone", cause),
    });
  });
}

export function recordErasedNoteTombstoneEffect(input: {
  readonly orgId?: string | null;
  readonly notePath: string;
  readonly originalRelPath?: string;
  readonly originalSha256?: string;
  readonly pathId?: string;
  readonly contentHash?: string;
  readonly reason?: string;
  readonly erasedAt?: string;
  readonly tombstonesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BackupErasureTombstoneStoreFile, BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId =
      input.orgId && input.orgId.trim()
        ? yield* sanitizeOrgIdEffect(input.orgId).pipe(
            Effect.mapError((err) => wrapError(err.detail ?? `invalid org id (${err.reason})`, err))
          )
        : null;
    const notePath = yield* Effect.try({
      try: () => normalizeNoteRelPath(input.notePath),
      catch: (cause) =>
        cause instanceof BackupErasureTombstoneError
          ? cause
          : wrapError(`invalid note path: ${input.notePath}`, cause),
    });
    const originalRelPath = input.originalRelPath?.trim()
      ? yield* Effect.try({
          try: () => normalizeNoteRelPath(input.originalRelPath!),
          catch: (cause) =>
            cause instanceof BackupErasureTombstoneError
              ? cause
              : wrapError(`invalid original document path: ${input.originalRelPath}`, cause),
        })
      : undefined;
    const originalSha256 =
      extractOriginalSha256(originalRelPath, input.originalSha256) ?? undefined;
    const filePath = input.tombstonesPath
      ? resolve(input.tombstonesPath)
      : resolveBackupErasureTombstonesPath(env);
    const key = resolveTombstoneEncryptionKey(env);
    const entry: ErasedNoteTombstone = {
      kind: "note",
      orgId,
      notePath,
      originalRelPath,
      originalSha256,
      pathId: input.pathId?.trim() || undefined,
      contentHash: input.contentHash?.trim() || undefined,
      erasedAt: input.erasedAt ?? new Date().toISOString(),
      reason: input.reason?.trim() || undefined,
    };

    // 1. Shared Postgres store first when Postgres state is active (two-server durability).
    if (hasPostgresTombstoneStore(env)) {
      yield* upsertPostgresErasureTombstoneEffect(toPostgresRow(entry), env).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
    }

    // 2. Immediate encrypted upload to backup bucket when CLAWQL_BACKUP_BUCKET is configured (fail closed).
    yield* uploadTombstoneEntryToBucketEffect(entry, env);

    // 3. Out-of-band local/PVC backup mirror (survives full Postgres + CLAWQL_HOME restore).
    return yield* Effect.tryPromise({
      try: () =>
        mutateStore(filePath, key, (current) => mergeTombstoneLists(current.entries, [entry])),
      catch: (cause) =>
        cause instanceof BackupErasureTombstoneError
          ? cause
          : wrapError("failed to record erased note tombstone", cause),
    });
  });
}

export function readBackupErasureTombstonesEffect(input?: {
  readonly tombstonesPath?: string;
  readonly fileOnly?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BackupErasureTombstoneStoreFile, BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const filePath = input?.tombstonesPath
      ? resolve(input.tombstonesPath)
      : resolveBackupErasureTombstonesPath(env);
    const key = resolveTombstoneEncryptionKey(env);
    const fileStore = yield* Effect.tryPromise({
      try: () => readStoreRaw(filePath, key),
      catch: (cause) =>
        cause instanceof BackupErasureTombstoneError
          ? cause
          : wrapError(`failed to read erasure tombstones store: ${filePath}`, cause),
    });

    if (input?.fileOnly) {
      return fileStore;
    }

    let merged: BackupErasureTombstoneEntry[] = [...fileStore.entries];

    if (hasPostgresTombstoneStore(env)) {
      const pgRows = yield* listPostgresErasureTombstonesEffect(env).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
      const pgEntries = pgRows
        .map(fromPostgresRow)
        .filter((e): e is BackupErasureTombstoneEntry => e !== null);
      merged = mergeTombstoneLists(merged, pgEntries);
    }

    if (isBackupBucketConfigured(env)) {
      const bucketEntries = yield* readTombstonesFromBucketEffect(env);
      merged = mergeTombstoneLists(merged, bucketEntries);
    }

    return {
      version: TOMBSTONE_STORE_VERSION,
      updatedAt: fileStore.updatedAt,
      entries: merged,
    };
  });
}

/**
 * Replay the durable erased-orgs and erased-notes tombstones list against a
 * restored environment (disk `$CLAWQL_HOME` + optional Postgres `clawql_state`).
 *
 * When `backupCreatedAt` (ISO-8601) is supplied, ONLY tombstones recorded AFTER
 * `backupCreatedAt` (`erasedAt > backupCreatedAt`) are applied — preventing
 * post-restore replay from deleting a live note that was recreated after an
 * earlier erasure and included in a newer backup.
 *
 * Never mutates `clawql_audit_chain` — verifies its RLS and append-only triggers
 * remain intact when Postgres is configured.
 */
export function applyBackupErasureTombstonesEffect(input?: {
  readonly tombstonesPath?: string;
  readonly targetHome?: string;
  readonly backupCreatedAt?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BackupTombstoneReplayReport, BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    const baseEnv = input?.env ?? process.env;
    const targetHome = input?.targetHome ? resolve(input.targetHome) : resolveStateHome(baseEnv);
    const env: NodeJS.ProcessEnv = { ...baseEnv, CLAWQL_HOME: targetHome };
    const tombstonesPath = input?.tombstonesPath
      ? resolve(input.tombstonesPath)
      : resolveBackupErasureTombstonesPath(baseEnv);

    let backupCreatedAtIso: string | null = null;
    let backupCreatedAtMs: number | null = null;
    if (input?.backupCreatedAt !== undefined && input.backupCreatedAt.trim() !== "") {
      const parsedMs = Date.parse(input.backupCreatedAt.trim());
      if (!Number.isFinite(parsedMs)) {
        return yield* Effect.fail(
          wrapError(`invalid backupCreatedAt timestamp: ${input.backupCreatedAt}`)
        );
      }
      backupCreatedAtMs = parsedMs;
      backupCreatedAtIso = new Date(parsedMs).toISOString();
    }

    const store = yield* readBackupErasureTombstonesEffect({
      tombstonesPath,
      env: baseEnv,
    });

    const applicableEntries: BackupErasureTombstoneEntry[] = [];
    let skippedPriorToBackupCount = 0;
    for (const entry of store.entries) {
      if (backupCreatedAtMs !== null) {
        const erasedAtMs = Date.parse(entry.erasedAt);
        if (!Number.isFinite(erasedAtMs)) {
          return yield* Effect.fail(
            wrapError(`tombstone entry has invalid erasedAt timestamp: ${entry.erasedAt}`)
          );
        }
        if (erasedAtMs <= backupCreatedAtMs) {
          skippedPriorToBackupCount += 1;
          continue;
        }
      }
      applicableEntries.push(entry);
    }

    const postgresEnabled = Boolean(stateDatabaseUrl(env));
    const vaultEnabled = isVaultConfiguredForErasure(baseEnv);
    let postgresOrgRowsDeleted = 0;
    let postgresDocumentJobsDeleted = 0;
    let postgresDocumentStagingDeleted = 0;
    let postgresSystemRowsDeleted = 0;
    let postgresSystemRowsScrubbed = 0;
    let pendingExecutionsDeleted = 0;
    const syncBucketKeysDeleted: string[] = [];
    const vaultSecretsDestroyed: string[] = [];
    const diskPathsRemoved: string[] = [];
    const originalsRemoved: string[] = [];
    const pageDirsRemoved: string[] = [];
    const erasedOrgsApplied: string[] = [];
    const vaultAuditKeysDestroyed: string[] = [];
    const vaultConnectionSecretsDestroyed: string[] = [];
    const erasedNotesApplied: {
      readonly orgId: string | null;
      readonly notePath: string;
      readonly originalRelPath?: string;
    }[] = [];

    const orgTombstones = applicableEntries.filter(
      (entry): entry is ErasedOrgTombstone => entry.kind === "org"
    );
    const erasedOrgSet = new Set(orgTombstones.map((entry) => entry.orgId.toLowerCase()));
    const noteTombstones = applicableEntries.filter(
      (entry): entry is ErasedNoteTombstone => entry.kind === "note"
    );

    // 1. Apply erased org tombstones first (removes whole org trees & Postgres rows).
    for (const orgEntry of orgTombstones) {
      const orgId = yield* sanitizeOrgIdEffect(orgEntry.orgId).pipe(
        Effect.mapError((err) => wrapError(err.detail ?? `invalid org id (${err.reason})`, err))
      );

      const orgHome = yield* resolveContainedOrgHomeEffect({ home: targetHome, orgId }).pipe(
        Effect.mapError((err) => wrapError(err.detail ?? `invalid org path (${err.reason})`, err))
      );
      const agentsOrgDir = yield* resolveContainedOrgSubpathEffect({
        home: targetHome,
        orgId,
        segmentsBeforeOrgs: ["agents", "registry"],
      }).pipe(
        Effect.mapError((err) =>
          wrapError(err.detail ?? `invalid agents path (${err.reason})`, err)
        )
      );
      const networkOrgDir = yield* resolveContainedOrgSubpathEffect({
        home: targetHome,
        orgId,
        segmentsBeforeOrgs: ["network", "registry"],
      }).pipe(
        Effect.mapError((err) =>
          wrapError(err.detail ?? `invalid network path (${err.reason})`, err)
        )
      );

      yield* Effect.tryPromise({
        try: async () => {
          await removeDiskPathIfExists(orgHome, diskPathsRemoved);
          await removeDiskPathIfExists(agentsOrgDir, diskPathsRemoved);
          await removeDiskPathIfExists(networkOrgDir, diskPathsRemoved);
          await scrubDiskSystemStateForErasedOrg(targetHome, orgId, {
            scrubSharedJson: !postgresEnabled,
            removed: diskPathsRemoved,
          });
        },
        catch: (cause) => wrapError(`failed to remove erased org disk data for ${orgId}`, cause),
      });

      const pendingDeleted = yield* deletePendingExecutionsForOrgEffect({ orgId, env }).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
      pendingExecutionsDeleted += pendingDeleted.postgresDeleted + pendingDeleted.sqliteDeleted;

      const syncDeleted = yield* deleteSyncBucketOrgPrefixEffect({ orgId, env: baseEnv }).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
      syncBucketKeysDeleted.push(...syncDeleted.deletedKeys);

      if (vaultEnabled) {
        const destroyed = yield* destroyVaultConnectionSecretsForErasedOrgEffect(orgId, baseEnv);
        if (destroyed) {
          vaultSecretsDestroyed.push(orgId);
          vaultConnectionSecretsDestroyed.push(orgId);
        }
      }

      if (postgresEnabled) {
        const deletedOrg = yield* deletePostgresOrgStateRowsEffect({ orgId, env }).pipe(
          Effect.mapError((err) => wrapError(err.reason, err))
        );
        postgresOrgRowsDeleted += deletedOrg.stateDeleted;
        postgresDocumentJobsDeleted += deletedOrg.jobsDeleted;
        postgresDocumentStagingDeleted += deletedOrg.stagingDeleted;

        const systemScrub = yield* scrubPostgresSystemStateForErasedOrgEffect(orgId, env).pipe(
          Effect.mapError((err) => wrapError(err.reason, err))
        );
        postgresSystemRowsDeleted += systemScrub.rowsDeleted;
        postgresSystemRowsScrubbed += systemScrub.rowsScrubbed;
      }

      // T35-5: Re-destroy the erased org's Vault audit key on restore so restored
      // audit logs stay permanently unreadable.
      yield* destroyOrgAuditKeyEffect(orgId, baseEnv).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
      vaultAuditKeysDestroyed.push(orgId);

      erasedOrgsApplied.push(orgId);
    }

    // 2. Apply erased note tombstones for surviving orgs (or single-tenant root).
    for (const noteEntry of noteTombstones) {
      const orgId = noteEntry.orgId
        ? yield* sanitizeOrgIdEffect(noteEntry.orgId).pipe(
            Effect.mapError((err) => wrapError(err.detail ?? `invalid org id (${err.reason})`, err))
          )
        : null;
      const notePath = yield* Effect.try({
        try: () => normalizeNoteRelPath(noteEntry.notePath),
        catch: (cause) =>
          cause instanceof BackupErasureTombstoneError
            ? cause
            : wrapError(`invalid note path: ${noteEntry.notePath}`, cause),
      });
      const originalRelPath = noteEntry.originalRelPath?.trim()
        ? yield* Effect.try({
            try: () => normalizeNoteRelPath(noteEntry.originalRelPath!),
            catch: (cause) =>
              cause instanceof BackupErasureTombstoneError
                ? cause
                : wrapError(`invalid original path: ${noteEntry.originalRelPath}`, cause),
          })
        : undefined;

      // Whole org was already erased — skip per-note metadata writes that would recreate org state.
      if (orgId && erasedOrgSet.has(orgId.toLowerCase())) {
        erasedNotesApplied.push({ orgId, notePath, originalRelPath });
        continue;
      }

      const vaultRoot = orgId
        ? yield* resolveContainedOrgHomeEffect({ home: targetHome, orgId }).pipe(
            Effect.mapError((err) =>
              wrapError(err.detail ?? `invalid org root (${err.reason})`, err)
            )
          )
        : targetHome;

      const noteAbs = yield* Effect.try({
        try: () => resolveContainedSubpath(vaultRoot, notePath),
        catch: (cause) =>
          cause instanceof BackupErasureTombstoneError
            ? cause
            : wrapError(`invalid note target path: ${notePath}`, cause),
      });
      const originalAbs = originalRelPath
        ? yield* Effect.try({
            try: () => resolveContainedSubpath(vaultRoot, originalRelPath),
            catch: (cause) =>
              cause instanceof BackupErasureTombstoneError
                ? cause
                : wrapError(`invalid original target path: ${originalRelPath}`, cause),
          })
        : null;

      yield* Effect.tryPromise({
        try: async () => {
          await removeDiskPathIfExists(noteAbs, diskPathsRemoved);

          // Drop rebuildable local SQLite index caches so pre-erasure chunks cannot linger.
          // NEVER delete schedule.db or lab/matters.duckdb on single-note replay — they hold
          // live company schedules and matter records and are removed only on full org erasure.
          const indexCandidates = [
            join(vaultRoot, "memory.db"),
            join(vaultRoot, "memory.db-wal"),
            join(vaultRoot, "memory.db-shm"),
            join(vaultRoot, "Memory", "memory.db"),
            join(vaultRoot, "Memory", "memory.db-wal"),
            join(vaultRoot, "Memory", "memory.db-shm"),
            join(vaultRoot, "catalog.sqlite"),
            join(vaultRoot, "catalog.sqlite-wal"),
            join(vaultRoot, "catalog.sqlite-shm"),
            join(vaultRoot, "ontology.db"),
            join(vaultRoot, "ontology.db-wal"),
            join(vaultRoot, "ontology.db-shm"),
            join(vaultRoot, "Memory", "ontology.db"),
            join(vaultRoot, "Memory", "ontology.db-wal"),
            join(vaultRoot, "Memory", "ontology.db-shm"),
          ];
          for (const candidate of indexCandidates) {
            await removeDiskPathIfExists(candidate, diskPathsRemoved);
          }

          await scrubMarkdownCatalogLines(join(vaultRoot, "Memory", "log.md"), notePath);
          await scrubMarkdownCatalogLines(join(vaultRoot, "Memory", "index.md"), notePath);

          // Update Auth/memory-uploads.json (Postgres or disk) when present.
          let updatedUploads: Array<Record<string, unknown>> = [];
          const uploadsPath = join(vaultRoot, "Auth", "memory-uploads.json");
          const existingUploads = await readJsonObjectFile(uploadsPath, env);
          if (existingUploads && Array.isArray(existingUploads.uploads)) {
            const nextDoc = await updateJsonObject(
              uploadsPath,
              async (current) => {
                const list = Array.isArray(current?.uploads) ? current.uploads : [];
                const nextUploads = list.map((item) => {
                  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
                  const rec = item as Record<string, unknown>;
                  if (rec.notePath === notePath || rec.id === notePath) {
                    return {
                      ...rec,
                      status: "Erased",
                      tone: "neutral",
                      erased: true,
                    };
                  }
                  return item;
                });
                return {
                  ...(current ?? { version: 1 }),
                  version: 1,
                  uploads: nextUploads,
                  updatedAt: new Date().toISOString(),
                };
              },
              env
            );
            updatedUploads = Array.isArray(nextDoc.uploads)
              ? (nextDoc.uploads as Array<Record<string, unknown>>)
              : [];
          }

          // Remove Documents/<sha256>.<ext> original AND Documents/pages/<sha256>/ scan
          // page pictures when no surviving upload references them.
          const targetSha = extractOriginalSha256(originalRelPath, noteEntry.originalSha256);
          if ((originalRelPath && originalAbs) || targetSha) {
            const stillReferenced = updatedUploads.some(
              (rec) =>
                rec &&
                typeof rec === "object" &&
                rec.erased !== true &&
                uploadReferencesOriginal(rec, originalRelPath, targetSha)
            );
            if (!stillReferenced) {
              if (originalAbs) {
                const removed = await removeDiskPathIfExists(originalAbs, diskPathsRemoved);
                if (removed) originalsRemoved.push(originalAbs);
              }
              if (targetSha) {
                const pagesDirAbs = resolveContainedSubpath(
                  vaultRoot,
                  `Documents/pages/${targetSha}`
                );
                const removedPages = await removeDiskPathIfExists(pagesDirAbs, diskPathsRemoved);
                if (removedPages) pageDirsRemoved.push(pagesDirAbs);
              }
            }
          }

          // Persist erased subject marker in Auth/memory-erasure.json (Postgres or disk).
          const erasurePath = join(vaultRoot, "Auth", "memory-erasure.json");
          const shouldRecordMetadata = postgresEnabled || (await pathExists(vaultRoot));
          if (shouldRecordMetadata) {
            await updateJsonObject(
              erasurePath,
              async (current) => {
                const existing = Array.isArray(current?.subjects)
                  ? current.subjects.filter((s): s is string => typeof s === "string")
                  : [];
                const subjects = existing.includes(notePath) ? existing : [...existing, notePath];
                return {
                  version: 1,
                  subjects,
                  updatedAt: new Date().toISOString(),
                };
              },
              env
            );

            // Mirror tombstone into vault-level .clawql/erasure-tombstones.json so sync refuses resurrection.
            const vaultTombstonesPath = join(vaultRoot, ".clawql", "erasure-tombstones.json");
            await updateJsonObject(
              vaultTombstonesPath,
              async (current) => {
                const existing = Array.isArray(current?.entries)
                  ? (current.entries as Array<Record<string, unknown>>)
                  : [];
                const filtered = existing.filter((e) => e.path !== notePath);
                return {
                  version: 1,
                  entries: [
                    ...filtered,
                    {
                      path: notePath,
                      pathId: noteEntry.pathId,
                      contentHash: noteEntry.contentHash,
                      erasedAt: noteEntry.erasedAt,
                    },
                  ],
                };
              },
              env
            );

            if (noteEntry.contentHash && noteEntry.pathId) {
              const denyPath = join(vaultRoot, ".clawql", "erasure-deny.json");
              await updateJsonObject(
                denyPath,
                async (current) => {
                  const existing = Array.isArray(current?.entries)
                    ? (current.entries as Array<Record<string, unknown>>)
                    : [];
                  const filtered = existing.filter((e) => e.contentHash !== noteEntry.contentHash);
                  return {
                    version: 1,
                    entries: [
                      ...filtered,
                      {
                        contentHash: noteEntry.contentHash,
                        pathId: noteEntry.pathId,
                        erasedAt: noteEntry.erasedAt,
                      },
                    ],
                  };
                },
                env
              );
            }
          }
        },
        catch: (cause) => wrapError(`failed to replay erased note tombstone (${notePath})`, cause),
      });

      if (postgresEnabled && orgId) {
        const docDeleted = yield* deletePostgresDocumentJobsAndStagingForNoteEffect({
          orgId,
          notePath,
          originalRelPath,
          env,
        }).pipe(Effect.mapError((err) => wrapError(err.reason, err)));
        postgresDocumentJobsDeleted += docDeleted.jobsDeleted;
        postgresDocumentStagingDeleted += docDeleted.stagingDeleted;
      }

      erasedNotesApplied.push({ orgId, notePath, originalRelPath });
    }

    // 3. Re-sync applied tombstones into restored Postgres `clawql_erasure_tombstones`
    // and verify `clawql_audit_chain` append-only invariants remained intact (never mutated).
    let auditChainPreserved = true;
    if (postgresEnabled) {
      if (hasPostgresTombstoneStore(env)) {
        for (const entry of applicableEntries) {
          yield* upsertPostgresErasureTombstoneEffect(toPostgresRow(entry), env).pipe(
            Effect.mapError((err) => wrapError(err.reason, err))
          );
        }
      }
      const invariants = yield* verifyPostgresAuditChainAppendOnlyInvariantsEffect(env).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
      auditChainPreserved = invariants.ok;
      if (!invariants.ok) {
        return yield* Effect.fail(
          wrapError(
            `clawql_audit_chain invariants check failed after restore: ${JSON.stringify(invariants)}`
          )
        );
      }
    }

    return {
      tombstonesPath,
      targetHome,
      backupCreatedAt: backupCreatedAtIso,
      tombstonesRead: store.entries.length,
      skippedPriorToBackupCount,
      erasedOrgsApplied,
      erasedNotesApplied,
      originalsRemoved,
      pageDirsRemoved,
      postgresEnabled,
      postgresOrgRowsDeleted,
      postgresDocumentJobsDeleted,
      postgresDocumentStagingDeleted,
      postgresSystemRowsDeleted,
      postgresSystemRowsScrubbed,
      pendingExecutionsDeleted,
      syncBucketKeysDeleted,
      vaultEnabled,
      vaultSecretsDestroyed,
      diskPathsRemoved,
      vaultAuditKeysDestroyed,
      vaultConnectionSecretsDestroyed,
      auditChainPreserved,
      auditChainRetentionNote: AUDIT_CHAIN_RETENTION_NOTE,
    };
  });
}

/**
 * Prune expired erasure tombstones older than `(maxBackupRetentionDays + graceDays)`
 * (default: `35 + 7 = 42` days) across the local RWX PVC mirror, S3/R2
 * `CLAWQL_BACKUP_BUCKET` (`tombstones/entries/*`), and Postgres
 * `clawql_erasure_tombstones` (T35 Decision 10).
 *
 * Tombstones younger than the threshold (or with unparseable timestamps) are
 * never touched.
 */
export function pruneExpiredErasureTombstonesEffect(input?: {
  readonly maxBackupRetentionDays?: number;
  readonly graceDays?: number;
  readonly nowMs?: number;
  readonly tombstonesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<PruneExpiredTombstonesReport, BackupErasureTombstoneError> {
  return Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const maxBackupRetentionDays =
      input?.maxBackupRetentionDays ?? DEFAULT_TOMBSTONE_MAX_BACKUP_RETENTION_DAYS;
    const graceDays = input?.graceDays ?? DEFAULT_TOMBSTONE_GRACE_DAYS;
    if (
      !Number.isFinite(maxBackupRetentionDays) ||
      maxBackupRetentionDays < 1 ||
      !Number.isFinite(graceDays) ||
      graceDays < 0
    ) {
      return yield* Effect.fail(
        wrapError(
          `invalid tombstone retention window (maxBackupRetentionDays=${maxBackupRetentionDays}, graceDays=${graceDays})`
        )
      );
    }
    const nowMs = input?.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) {
      return yield* Effect.fail(wrapError(`invalid nowMs timestamp: ${nowMs}`));
    }
    const totalRetentionDays = maxBackupRetentionDays + graceDays;
    const cutoffMs = nowMs - totalRetentionDays * 86_400_000;
    const cutoffIso = new Date(cutoffMs).toISOString();

    const filePath = input?.tombstonesPath
      ? resolve(input.tombstonesPath)
      : resolveBackupErasureTombstonesPath(env);
    const keyMaterial = resolveTombstoneEncryptionKey(env);

    const isExpired = (entry: BackupErasureTombstoneEntry): boolean => {
      const ts = Date.parse(entry.erasedAt);
      return Number.isFinite(ts) && ts < cutoffMs;
    };

    // 1. Prune local out-of-band RWX PVC tombstone file (when it exists).
    let localPruned = 0;
    let localKept = 0;
    const localExists = yield* Effect.tryPromise({
      try: () => pathExists(filePath),
      catch: (cause) => wrapError(`failed to stat erasure tombstones store: ${filePath}`, cause),
    });
    if (localExists) {
      yield* Effect.tryPromise({
        try: () =>
          mutateStore(filePath, keyMaterial, (current) => {
            const kept: BackupErasureTombstoneEntry[] = [];
            let pruned = 0;
            for (const entry of current.entries) {
              if (isExpired(entry)) {
                pruned += 1;
              } else {
                kept.push(entry);
              }
            }
            localPruned = pruned;
            localKept = kept.length;
            return kept;
          }),
        catch: (cause) =>
          cause instanceof BackupErasureTombstoneError
            ? cause
            : wrapError(`failed to prune local erasure tombstones store: ${filePath}`, cause),
      });
    }

    // 2. Prune S3/R2 CLAWQL_BACKUP_BUCKET tombstone entry objects (`tombstones/entries/*`).
    let bucketObjectsPruned = 0;
    let bucketObjectsKept = 0;
    if (isBackupBucketConfigured(env)) {
      const keys = yield* listBackupObjectsEffect({
        prefix: "tombstones/entries/",
        env,
      }).pipe(Effect.mapError((err) => wrapError(err.reason, err)));
      for (const objectKey of keys) {
        if (!objectKey.endsWith(".enc.json") && !objectKey.endsWith(".json")) continue;
        const fetched = yield* getBackupObjectEffect({ key: objectKey, env }).pipe(
          Effect.mapError((err) => wrapError(err.reason, err))
        );
        const parsed = yield* Effect.try({
          try: () => JSON.parse(fetched.body.toString("utf8")) as unknown,
          catch: (cause) => wrapError(`corrupt tombstone object in bucket (${objectKey})`, cause),
        });
        const store = yield* Effect.try({
          try: () => {
            if (isEncryptedEnvelope(parsed)) {
              if (!keyMaterial) {
                throw wrapError(
                  `encrypted tombstone object in bucket (${objectKey}) requires CLAWQL_ERASURE_TOMBSTONES_KEY or CLAWQL_BACKUP_ENCRYPTION_KEY`
                );
              }
              return parseStorePayload(
                JSON.parse(decryptStoreJson(parsed, keyMaterial)),
                objectKey
              );
            }
            return parseStorePayload(parsed, objectKey);
          },
          catch: (cause) =>
            cause instanceof BackupErasureTombstoneError
              ? cause
              : wrapError(`failed to decode tombstone object from bucket (${objectKey})`, cause),
        });
        if (store.entries.length > 0 && store.entries.every(isExpired)) {
          const del = yield* deleteBackupObjectEffect({ key: objectKey, env }).pipe(
            Effect.mapError((err) => wrapError(err.reason, err))
          );
          if (del.deleted) bucketObjectsPruned += 1;
        } else {
          bucketObjectsKept += 1;
        }
      }
    }

    // 3. Prune Postgres `clawql_erasure_tombstones` rows strictly older than cutoff.
    let postgresPruned = 0;
    if (hasPostgresTombstoneStore(env)) {
      postgresPruned = yield* prunePostgresErasureTombstonesEffect(cutoffIso, env).pipe(
        Effect.mapError((err) => wrapError(err.reason, err))
      );
    }

    return {
      tombstonesPath: filePath,
      cutoffIso,
      maxBackupRetentionDays,
      graceDays,
      totalRetentionDays,
      localPruned,
      localKept,
      bucketObjectsPruned,
      bucketObjectsKept,
      postgresPruned,
    };
  });
}

export async function pruneExpiredErasureTombstones(input?: {
  readonly maxBackupRetentionDays?: number;
  readonly graceDays?: number;
  readonly nowMs?: number;
  readonly tombstonesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PruneExpiredTombstonesReport> {
  return Effect.runPromise(pruneExpiredErasureTombstonesEffect(input));
}

export async function recordErasedOrgTombstone(input: {
  readonly orgId: string;
  readonly deletionRef?: string;
  readonly reason?: string;
  readonly erasedAt?: string;
  readonly tombstonesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<BackupErasureTombstoneStoreFile> {
  return Effect.runPromise(recordErasedOrgTombstoneEffect(input));
}

export async function recordErasedNoteTombstone(input: {
  readonly orgId?: string | null;
  readonly notePath: string;
  readonly originalRelPath?: string;
  readonly originalSha256?: string;
  readonly pathId?: string;
  readonly contentHash?: string;
  readonly reason?: string;
  readonly erasedAt?: string;
  readonly tombstonesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<BackupErasureTombstoneStoreFile> {
  return Effect.runPromise(recordErasedNoteTombstoneEffect(input));
}

export async function readBackupErasureTombstones(input?: {
  readonly tombstonesPath?: string;
  readonly fileOnly?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<BackupErasureTombstoneStoreFile> {
  return Effect.runPromise(readBackupErasureTombstonesEffect(input));
}

export async function applyBackupErasureTombstones(input?: {
  readonly tombstonesPath?: string;
  readonly targetHome?: string;
  readonly backupCreatedAt?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<BackupTombstoneReplayReport> {
  return Effect.runPromise(applyBackupErasureTombstonesEffect(input));
}

export class BackupErasureTombstoneStoreService extends Context.Service<
  BackupErasureTombstoneStoreService,
  {
    readonly recordErasedOrg: typeof recordErasedOrgTombstoneEffect;
    readonly recordErasedNote: typeof recordErasedNoteTombstoneEffect;
    readonly read: typeof readBackupErasureTombstonesEffect;
    readonly applyPostRestore: typeof applyBackupErasureTombstonesEffect;
    readonly pruneExpired: typeof pruneExpiredErasureTombstonesEffect;
    readonly assertOutOfBandPath: typeof assertOutOfBandErasureTombstonesPathEffect;
  }
>()("clawql/BackupErasureTombstoneStoreService") {}

export const BackupErasureTombstoneStoreLive = Layer.succeed(BackupErasureTombstoneStoreService, {
  recordErasedOrg: recordErasedOrgTombstoneEffect,
  recordErasedNote: recordErasedNoteTombstoneEffect,
  read: readBackupErasureTombstonesEffect,
  applyPostRestore: applyBackupErasureTombstonesEffect,
  pruneExpired: pruneExpiredErasureTombstonesEffect,
  assertOutOfBandPath: assertOutOfBandErasureTombstonesPathEffect,
});

export function inferOrgIdFromVaultRoot(
  vaultRoot: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const absVault = resolve(vaultRoot);
  const absHome = resolveStateHome(env);
  const rel = relative(absHome, absVault);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep).filter(Boolean);
  if (parts.length >= 2 && parts[0] === "orgs" && parts[1]) {
    return parts[1];
  }
  return null;
}
