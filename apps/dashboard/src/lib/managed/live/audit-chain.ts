/**
 * Org-scoped per-company crypto-shredded hash-chained audit trail (T35-5).
 *
 * When `CLAWQL_STATE_DATABASE_URL` is set, encrypted entries are appended to
 * the shared Postgres `clawql_audit_chain` table (tenant RLS, append-only
 * grants/triggers, serialized per `(home, org_id)` via `pg_advisory_xact_lock`)
 * so multiple console servers produce one strictly linear hash chain.
 *
 * Without `CLAWQL_STATE_DATABASE_URL`, entries live under
 * `$CLAWQL_HOME/…/Dashboard/audit-chain.jsonl`.
 *
 * Every new entry (`cryptoVersion: "v1"`) encrypts `actor` and all free text
 * (`outcome`, `noteId`, `target`, `details`, URLs, repo names, etc.) with the
 * organization's 256-bit HashiCorp Vault KV v2 AES-GCM key (`cas: 0` lazy
 * create, 10-min RAM outage cache, fail-closed after 10 min, AAD bound to
 * `(entryId, orgId, seq, action)`), and computes the SHA-256 chain hash over
 * the ENCRYPTED record so the hash chain stays 100% verifiable after key
 * destruction. Legacy plain entries without `cryptoVersion` still verify and
 * display cleanly alongside `v1` entries.
 */
import { recordAuditChainCheckMetric, recordAuditRecordUnsavedMetric } from "clawql-api";
import {
  AUDIT_ACTION_NAMES,
  AUDIT_CRYPTO_VERSION,
  AUDIT_KEY_OUTAGE_CACHE_MAX_MS,
  HASH_CHAIN_GENESIS,
  appendPostgresAuditChainRecordEffect,
  assertAuditActionName,
  assertAuditActionNameEffect,
  decryptAuditDetails,
  destroyOrgAuditKeyEffect,
  emitAuditCryptoCriticalAlert,
  getOrCreateOrgAuditKeyEffect,
  hasCompanyDeletionRecordEffect,
  isAuditActionName,
  isEncryptedAuditChainRecord,
  loadPostgresAuditChainRecordsEffect,
  readPostgresAuditChainTipEffect,
  normalizeAuditSeverity,
  readOrgAuditKeyEffect,
  readOrgAuditKeyStatusEffect,
  readableErrorText,
  registerAuditCryptoAlertHook,
  resetOrgAuditKeyCacheForTests,
  sealEncryptedAuditChainRecord,
  setAuditKeyClockForTests,
  stateDatabaseUrl,
  verifyHashChain,
  type AuditActionName,
  type AuditCryptoAlertHook,
  type AuditCryptoCriticalAlert,
  type AuditEncryptedPayload,
  type AuditSeverity,
  type EncryptedAuditDetailsEnvelope,
  type OrgAuditKeyReadResult,
  type SealedEncryptedAuditRecord,
} from "clawql-core";
import { Effect, Semaphore } from "effect";
import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export {
  AUDIT_ACTION_NAMES,
  AUDIT_CRYPTO_VERSION,
  AUDIT_KEY_OUTAGE_CACHE_MAX_MS,
  assertAuditActionName,
  assertAuditActionNameEffect,
  destroyOrgAuditKeyEffect,
  getOrCreateOrgAuditKeyEffect,
  hasCompanyDeletionRecordEffect,
  isAuditActionName,
  isEncryptedAuditChainRecord,
  readOrgAuditKeyEffect,
  readOrgAuditKeyStatusEffect,
  registerAuditCryptoAlertHook,
  resetOrgAuditKeyCacheForTests,
  setAuditKeyClockForTests,
  type AuditActionName,
  type AuditCryptoAlertHook,
  type AuditCryptoCriticalAlert,
  type AuditEncryptedPayload,
  type AuditSeverity,
  type EncryptedAuditDetailsEnvelope,
  type OrgAuditKeyReadResult,
  type SealedEncryptedAuditRecord,
};

const throwIfAborted = (signal?: AbortSignal): void => {
  if (!signal?.aborted) return;
  const error = new Error("audit-chain append aborted");
  error.name = "AbortError";
  throw error;
};

export type ManagedAuditChainEntryPayload = {
  readonly id: string;
  readonly orgId: string;
  readonly time: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly noteId?: string;
  readonly target?: string;
  readonly privateOwnerUserId?: string;
  readonly privateItem?: boolean;
  readonly details?: Record<string, unknown>;
};

export type ManagedAuditChainLegacyRecord = {
  readonly id: string;
  readonly orgId: string;
  readonly time: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly writtenAt: string;
  readonly seq: number;
  readonly prev_hash: string;
  readonly hash: string;
};

export type ManagedAuditChainRawRecord = SealedEncryptedAuditRecord | ManagedAuditChainLegacyRecord;

export type ManagedAuditChainRecord = {
  readonly id: string;
  readonly entryId: string;
  readonly orgId: string;
  readonly time: string;
  readonly timestamp: string;
  readonly writtenAt: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly result: AuditSeverity;
  readonly severity: AuditSeverity;
  readonly seq: number;
  readonly prev_hash: string;
  readonly prevHash: string;
  readonly hash: string;
  readonly cryptoVersion?: typeof AUDIT_CRYPTO_VERSION;
  readonly encryptedDetails?: EncryptedAuditDetailsEnvelope;
  readonly noteId?: string;
  readonly target?: string;
  readonly privateOwnerUserId?: string;
  readonly privateItem?: boolean;
  readonly details?: Record<string, unknown>;
  /** True when this `v1` entry's org key was permanently destroyed on company deletion. */
  readonly cryptoShredded?: boolean;
  /** True when Vault is temporarily unreachable (distinct from permanent key destruction). */
  readonly temporarilyUnavailable?: boolean;
  /** True when the org key exists (company not deleted) yet decrypting this entry failed. */
  readonly decryptionFailed?: boolean;
};

export type ManagedAuditChainStatus = {
  readonly status: "verified" | "failed" | "unverified";
  /** ISO timestamp of this verification attempt; null when verification did not run. */
  readonly verifiedAt: string | null;
  readonly entries: number;
  readonly latestRoot: string | null;
  readonly detail?: string;
  readonly failedAtSeq?: number;
  /** The first entry that no longer matches the chain. */
  readonly failedEntryId?: string;
};

export const CRYPTO_SHREDDED_ACTOR_PLACEHOLDER = "[Unavailable — key destroyed]";
export const CRYPTO_SHREDDED_OUTCOME_PLACEHOLDER = "Key destroyed (permanently unreadable)";
export const VAULT_UNAVAILABLE_ACTOR_PLACEHOLDER = "Temporarily unavailable";
export const VAULT_UNAVAILABLE_OUTCOME_PLACEHOLDER = "Temporarily unavailable";
export const DECRYPTION_FAILED_ACTOR_PLACEHOLDER = "Could not be decrypted";
export const DECRYPTION_FAILED_OUTCOME_PLACEHOLDER = "Could not be decrypted";

const CHAIN_SEGMENTS = ["Dashboard", "audit-chain.jsonl"] as const;

/** In-process per-org append mutex (one replica). Keyed by orgId. */
const appendGatesByOrg = new Map<string, Semaphore.Semaphore>();

/**
 * A timed-out or interrupted append can leave appendFile running after the org
 * lock is released. The next append must not seal a new seq until that write
 * settles. Normal overlapping writes wait for the lock instead.
 */
const pendingWritesByOrg = new Map<string, Promise<void>>();
const inFlightWritesByOrg = new Map<string, Promise<void>>();

const markPendingWrite = (orgId: string, write: Promise<void>): void => {
  pendingWritesByOrg.set(orgId, write);
  void write.finally(() => {
    if (pendingWritesByOrg.get(orgId) === write) pendingWritesByOrg.delete(orgId);
    if (inFlightWritesByOrg.get(orgId) === write) inFlightWritesByOrg.delete(orgId);
  });
};

let auditAppendHoldForTests: Promise<void> | null = null;
let auditAppendDelayMsForTests = 0;

/** Test helper: make each file append take this many milliseconds. */
export function setManagedAuditChainAppendDelayForTests(ms: number): void {
  auditAppendDelayMsForTests = ms;
}

/** Test helper: delay the file append until the returned release runs. */
export function holdManagedAuditChainAppendForTests(): () => void {
  let release = (): void => undefined;
  auditAppendHoldForTests = new Promise((resolveHold) => {
    release = resolveHold;
  });
  return () => {
    release();
    auditAppendHoldForTests = null;
  };
}

export const AUDIT_CHAIN_WRITE_PENDING = "audit chain write still pending";

const orgAppendGate = (orgId: string): Semaphore.Semaphore => {
  let gate = appendGatesByOrg.get(orgId);
  if (!gate) {
    gate = Semaphore.makeUnsafe(1);
    appendGatesByOrg.set(orgId, gate);
  }
  return gate;
};

/** Test helper — drop cached gates between suites if needed. */
export const resetManagedAuditChainAppendGatesForTests = (): void => {
  appendGatesByOrg.clear();
  pendingWritesByOrg.clear();
  inFlightWritesByOrg.clear();
  auditAppendHoldForTests = null;
  auditAppendDelayMsForTests = 0;
};

export const resolveManagedAuditChainPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: CHAIN_SEGMENTS,
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

const shortRoot = (hash: string): string => {
  if (hash.length < 12) return hash;
  return `${hash.slice(0, 4)}…${hash.slice(-4)}`;
};

const isSealedRecord = (value: unknown): value is ManagedAuditChainRawRecord => {
  if (!value || typeof value !== "object") return false;
  const parsed = value as Record<string, unknown>;
  return (
    typeof parsed.seq === "number" &&
    typeof parsed.prev_hash === "string" &&
    typeof parsed.hash === "string"
  );
};

function normalizeKeyStatus(
  keyOrStatus: Buffer | OrgAuditKeyReadResult | null
): OrgAuditKeyReadResult {
  if (keyOrStatus === null) return { status: "key_destroyed" };
  if (Buffer.isBuffer(keyOrStatus)) return { status: "available", key: keyOrStatus };
  return keyOrStatus;
}

export function hydrateRawAuditRecord(
  raw: ManagedAuditChainRawRecord,
  keyOrStatus: Buffer | OrgAuditKeyReadResult | null
): ManagedAuditChainRecord {
  if (isEncryptedAuditChainRecord(raw)) {
    const entryId = raw.entryId || raw.id;
    const timestamp = raw.timestamp || raw.writtenAt;
    const severity = normalizeAuditSeverity(raw.severity ?? raw.result ?? raw.tone);
    const status = normalizeKeyStatus(keyOrStatus);
    if (status.status === "available") {
      try {
        const decrypted = decryptAuditDetails<AuditEncryptedPayload>(
          raw.encryptedDetails,
          status.key,
          {
            entryId,
            orgId: raw.orgId,
            seq: raw.seq,
            action: raw.action,
          }
        );
        return {
          id: raw.id,
          entryId,
          orgId: raw.orgId,
          time: raw.time,
          timestamp,
          writtenAt: raw.writtenAt,
          actor: typeof decrypted.actor === "string" ? decrypted.actor : "",
          action: raw.action,
          outcome: typeof decrypted.outcome === "string" ? decrypted.outcome : "",
          tone: severity,
          result: severity,
          severity,
          seq: raw.seq,
          prev_hash: raw.prev_hash,
          prevHash: raw.prevHash || raw.prev_hash,
          hash: raw.hash,
          cryptoVersion: raw.cryptoVersion,
          encryptedDetails: raw.encryptedDetails,
          noteId: typeof decrypted.noteId === "string" ? decrypted.noteId : undefined,
          target: typeof decrypted.target === "string" ? decrypted.target : undefined,
          privateOwnerUserId:
            typeof decrypted.privateOwnerUserId === "string"
              ? decrypted.privateOwnerUserId
              : undefined,
          privateItem: decrypted.privateItem === true ? true : undefined,
          details:
            decrypted.details && typeof decrypted.details === "object"
              ? decrypted.details
              : undefined,
        };
      } catch {
        // Key EXISTS for a live (non-deleted) company, yet decryption failed (corrupt ciphertext,
        // wrong key, or tampered AAD). Never mislabel this as "Key destroyed"!
        emitAuditCryptoCriticalAlert({
          event: "audit_entry_decryption_failed",
          orgId: raw.orgId,
          secretKind: "audit-key",
          detail: `Failed to decrypt audit entry ${entryId} (seq=${raw.seq}) even though org ${raw.orgId} audit key exists`,
        });
        return {
          id: raw.id,
          entryId,
          orgId: raw.orgId,
          time: raw.time,
          timestamp,
          writtenAt: raw.writtenAt,
          actor: DECRYPTION_FAILED_ACTOR_PLACEHOLDER,
          action: raw.action,
          outcome: DECRYPTION_FAILED_OUTCOME_PLACEHOLDER,
          tone: severity,
          result: severity,
          severity,
          seq: raw.seq,
          prev_hash: raw.prev_hash,
          prevHash: raw.prevHash || raw.prev_hash,
          hash: raw.hash,
          cryptoVersion: raw.cryptoVersion,
          encryptedDetails: raw.encryptedDetails,
          decryptionFailed: true,
        };
      }
    }
    if (status.status === "vault_unavailable" || status.status === "key_missing_unexpected") {
      return {
        id: raw.id,
        entryId,
        orgId: raw.orgId,
        time: raw.time,
        timestamp,
        writtenAt: raw.writtenAt,
        actor: VAULT_UNAVAILABLE_ACTOR_PLACEHOLDER,
        action: raw.action,
        outcome: VAULT_UNAVAILABLE_OUTCOME_PLACEHOLDER,
        tone: severity,
        result: severity,
        severity,
        seq: raw.seq,
        prev_hash: raw.prev_hash,
        prevHash: raw.prevHash || raw.prev_hash,
        hash: raw.hash,
        cryptoVersion: raw.cryptoVersion,
        encryptedDetails: raw.encryptedDetails,
        temporarilyUnavailable: true,
      };
    }
    return {
      id: raw.id,
      entryId,
      orgId: raw.orgId,
      time: raw.time,
      timestamp,
      writtenAt: raw.writtenAt,
      actor: CRYPTO_SHREDDED_ACTOR_PLACEHOLDER,
      action: raw.action,
      outcome: CRYPTO_SHREDDED_OUTCOME_PLACEHOLDER,
      tone: severity,
      result: severity,
      severity,
      seq: raw.seq,
      prev_hash: raw.prev_hash,
      prevHash: raw.prevHash || raw.prev_hash,
      hash: raw.hash,
      cryptoVersion: raw.cryptoVersion,
      encryptedDetails: raw.encryptedDetails,
      cryptoShredded: true,
    };
  }

  // Legacy pre-launch unencrypted entry: display cleanly alongside new v1 entries.
  const severity = normalizeAuditSeverity(raw.tone);
  return {
    id: raw.id,
    entryId: raw.id,
    orgId: raw.orgId,
    time: raw.time,
    timestamp: raw.writtenAt,
    writtenAt: raw.writtenAt,
    actor: raw.actor,
    action: raw.action,
    outcome: raw.outcome,
    tone: raw.tone,
    result: severity,
    severity,
    seq: raw.seq,
    prev_hash: raw.prev_hash,
    prevHash: raw.prev_hash,
    hash: raw.hash,
  };
}

/**
 * Read only the last non-empty JSONL line (scan backward from EOF).
 * Returns null when the file is missing or empty.
 */
export const readLastJsonlLine = async (
  path: string,
  signal?: AbortSignal
): Promise<string | null> => {
  throwIfAborted(signal);
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(path, "r");
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
  try {
    throwIfAborted(signal);
    const { size } = await fh.stat();
    if (size === 0) return null;
    const maxChunk = 64 * 1024;
    let offset = size;
    let acc = "";
    while (offset > 0) {
      const len = Math.min(maxChunk, offset);
      offset -= len;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, offset);
      acc = buf.subarray(0, bytesRead).toString("utf8") + acc;
      const withoutTrailingNl = acc.replace(/\n+$/, "");
      const nl = withoutTrailingNl.lastIndexOf("\n");
      if (nl !== -1) {
        const last = withoutTrailingNl.slice(nl + 1).trim();
        return last || null;
      }
      if (offset === 0) {
        const only = withoutTrailingNl.trim();
        return only || null;
      }
    }
    return null;
  } finally {
    await fh.close();
  }
};

type ChainTip = { readonly seq: number; readonly hash: string };

/**
 * Tip of the durable chain for append: last sealed record, or genesis.
 * Reads only the last JSONL line — not the whole file.
 */
export const readManagedAuditChainTipEffect = (input: {
  readonly path: string;
  readonly signal?: AbortSignal;
}): Effect.Effect<ChainTip, Error> =>
  Effect.tryPromise({
    try: async (signal): Promise<ChainTip> => {
      const abort = input.signal ?? signal;
      throwIfAborted(abort);
      const line = await readLastJsonlLine(input.path, abort);
      throwIfAborted(abort);
      if (!line) return { seq: 0, hash: HASH_CHAIN_GENESIS };
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (cause) {
        throw new Error(
          `corrupt audit-chain tip (invalid JSON): ${input.path}: ${
            cause instanceof Error ? cause.message : String(cause)
          }`
        );
      }
      if (!isSealedRecord(parsed)) {
        throw new Error(`corrupt audit-chain tip (missing seal fields): ${input.path}`);
      }
      return { seq: parsed.seq, hash: parsed.hash };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** The number of the newest entry, without loading the chain. 0 for an empty one. */
export const readManagedAuditChainLastSeqEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId.trim();
    if (stateDatabaseUrl(env)) {
      return (yield* readPostgresAuditChainTipEffect({ orgId, env }).pipe(
        Effect.mapError((cause) => new Error(cause.reason, { cause: cause.cause }))
      )).seq;
    }
    const path = yield* resolveManagedAuditChainPathEffect({ orgId, env });
    return (yield* readManagedAuditChainTipEffect({ path })).seq;
  });

/** A stored entry that is no longer a sealed record. Someone or something changed it. */
class DamagedAuditEntryError extends Error {
  constructor(readonly position: number) {
    super(`Entry number ${position} is damaged and cannot be read`);
    this.name = "DamagedAuditEntryError";
  }
}

/**
 * Load raw durable audit chain records (encrypted `v1` records stay encrypted;
 * legacy plain records stay plain). Used by hash-chain verification and export.
 */
export const loadRawManagedAuditChainRecordsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Only entries after this one, at most `limit`. For a chain too long to load at once. */
  readonly afterSeq?: number;
  readonly limit?: number;
}): Effect.Effect<readonly ManagedAuditChainRawRecord[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveManagedAuditChainPathEffect(input);
    if (stateDatabaseUrl(env)) {
      const orgId = input.orgId.trim();
      const rows = yield* loadPostgresAuditChainRecordsEffect({
        orgId,
        env,
        afterSeq: input.afterSeq,
        limit: input.limit,
      }).pipe(
        Effect.mapError((cause) => new Error(cause.reason, { cause: cause.cause }))
      );
      const out: ManagedAuditChainRawRecord[] = [];
      for (const parsed of rows) {
        if (!isSealedRecord(parsed)) {
          return yield* Effect.fail(new DamagedAuditEntryError(out.length + 1));
        }
        out.push(parsed);
      }
      return out;
    }
    const raw = yield* Effect.tryPromise({
      try: async (signal) => {
        throwIfAborted(signal);
        try {
          const text = await readFile(path, "utf8");
          throwIfAborted(signal);
          return text;
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return "";
          throw e;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!raw.trim()) return [] as ManagedAuditChainRawRecord[];
    const out: ManagedAuditChainRawRecord[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = yield* Effect.try({
        try: () => JSON.parse(trimmed) as unknown,
        catch: () => new DamagedAuditEntryError(out.length + 1),
      });
      if (!isSealedRecord(parsed)) {
        return yield* Effect.fail(new DamagedAuditEntryError(out.length + 1));
      }
      out.push(parsed);
    }
    const from = input.afterSeq ?? 0;
    return out.slice(from, input.limit === undefined ? undefined : from + input.limit);
  });

/** Decrypt records that are already loaded. */
export const hydrateRawAuditRecordsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly rawRecords: readonly ManagedAuditChainRawRecord[];
}): Effect.Effect<readonly ManagedAuditChainRecord[]> =>
  Effect.gen(function* () {
    const { rawRecords } = input;
    const keyStatus: OrgAuditKeyReadResult = rawRecords.some((row) =>
      isEncryptedAuditChainRecord(row)
    )
      ? yield* readOrgAuditKeyStatusEffect(input.orgId.trim(), input.env ?? process.env)
      : { status: "key_destroyed" };
    return rawRecords.map((row) => hydrateRawAuditRecord(row, keyStatus));
  });

/**
 * Load durable audit chain records and decrypt `v1` records with the org's
 * Vault audit key when available. Distinguishes permanent key destruction
 * (`cryptoShredded: true`) from temporary Vault outage (`temporarilyUnavailable: true`).
 */
export const loadManagedAuditChainRecordsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly ManagedAuditChainRecord[], Error> =>
  Effect.gen(function* () {
    const rawRecords = yield* loadRawManagedAuditChainRecordsEffect(input);
    return yield* hydrateRawAuditRecordsEffect({ ...input, rawRecords });
  });

const findManagedAuditChainRecordByIdEffect = (input: {
  readonly path: string;
  readonly id: string;
}): Effect.Effect<ManagedAuditChainRawRecord | null, Error> =>
  Effect.tryPromise({
    try: async (signal) => {
      throwIfAborted(signal);
      try {
        const info = await stat(input.path);
        // FIFO hang fixtures never reach EOF while a writer stays open.
        if (!info.isFile()) return null;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw e;
      }
      throwIfAborted(signal);
      let raw = "";
      try {
        raw = await readFile(input.path, "utf8");
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw e;
      }
      throwIfAborted(signal);
      if (!raw.trim()) return null;
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as ManagedAuditChainRawRecord;
        if (!isSealedRecord(parsed)) {
          throw new Error(`corrupt audit-chain line (missing seal fields): ${input.path}`);
        }
        if (parsed.id === input.id) return parsed;
      }
      return null;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

async function fileHasExistingEncryptedEntries(path: string, orgId: string): Promise<boolean> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw new Error(
      `Failed to stat local audit chain (${path}) to check existing encrypted entries: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause }
    );
  }
  // FIFO hang fixtures never reach EOF while a writer stays open.
  if (info.isFIFO()) return false;
  if (!info.isFile()) {
    throw new Error(`Local audit chain path is not a regular file: ${path}`);
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw new Error(
      `Failed to read local audit chain (${path}) to check existing encrypted entries: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause }
    );
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (cause) {
      throw new Error(
        `Corrupt JSON in local audit chain (${path}); refusing to create replacement audit key`,
        { cause }
      );
    }
    if (isEncryptedAuditChainRecord(parsed) && parsed.orgId === orgId) {
      return true;
    }
  }
  return false;
}

/**
 * Append one sealed, AES-256-GCM encrypted (`v1`) record.
 * Rejects unlisted action names, refuses key creation for deleted orgs or orgs
 * with existing encrypted entries, and fails closed if Vault is down > 10 min.
 */
export const appendManagedAuditChainEntryEffect = (input: {
  readonly entry: ManagedAuditChainEntryPayload;
  readonly env?: NodeJS.ProcessEnv;
  /** Scan the file for this id only when retrying a write that may have landed. */
  readonly retry?: boolean;
}): Effect.Effect<ManagedAuditChainRecord, Error> => {
  const orgId = input.entry.orgId.trim();
  if (!orgId) {
    return Effect.fail(new Error("orgId required to append audit chain"));
  }
  const env = input.env ?? process.env;
  if (stateDatabaseUrl(env)) {
    return Effect.gen(function* () {
      const action = yield* assertAuditActionNameEffect(input.entry.action).pipe(
        Effect.mapError((cause) => new Error(cause.reason, { cause }))
      );
      yield* resolveManagedAuditChainPathEffect({ orgId, env });
      const key = yield* getOrCreateOrgAuditKeyEffect(orgId, env).pipe(
        Effect.mapError((cause) => new Error(cause.reason, { cause }))
      );
      const sealed = yield* appendPostgresAuditChainRecordEffect<SealedEncryptedAuditRecord>({
        orgId,
        recordId: input.entry.id,
        retry: input.retry,
        env,
        seal: (prev) =>
          sealEncryptedAuditChainRecord({
            id: input.entry.id,
            orgId,
            time: input.entry.time,
            actor: input.entry.actor,
            action,
            outcome: input.entry.outcome,
            tone: input.entry.tone,
            noteId: input.entry.noteId,
            target: input.entry.target,
            privateOwnerUserId: input.entry.privateOwnerUserId,
            privateItem: input.entry.privateItem,
            details: input.entry.details,
            seq: prev.seq + 1,
            prevHash: prev.hash,
            key,
          }),
      }).pipe(
        Effect.tapError(() => Effect.sync(() => recordAuditRecordUnsavedMetric("console"))),
        Effect.mapError((cause) => new Error(cause.reason, { cause: cause.cause }))
      );
      return hydrateRawAuditRecord(sealed, key);
    });
  }
  return Effect.suspend(() => {
    if (pendingWritesByOrg.has(orgId)) {
      return Effect.fail(new Error(AUDIT_CHAIN_WRITE_PENDING));
    }
    const call = { settled: null as Promise<void> | null, finished: false };
    return orgAppendGate(orgId).withPermits(1)(
      Effect.gen(function* () {
        if (pendingWritesByOrg.has(orgId)) {
          return yield* Effect.fail(new Error(AUDIT_CHAIN_WRITE_PENDING));
        }
        const action = yield* assertAuditActionNameEffect(input.entry.action).pipe(
          Effect.mapError((cause) => new Error(cause.reason, { cause }))
        );
        const path = yield* resolveManagedAuditChainPathEffect({
          orgId,
          env: input.env,
        });
        const key = yield* getOrCreateOrgAuditKeyEffect(orgId, env, {
          hasExistingEncryptedEntries: () => fileHasExistingEncryptedEntries(path, orgId),
        }).pipe(Effect.mapError((cause) => new Error(cause.reason, { cause })));
        if (input.retry) {
          const existing = yield* findManagedAuditChainRecordByIdEffect({
            path,
            id: input.entry.id,
          });
          if (existing) return hydrateRawAuditRecord(existing, key);
        }
        // Re-read tip inside the lock — never seal from a tip observed before waiting.
        const prev = yield* readManagedAuditChainTipEffect({ path });
        const sealed = sealEncryptedAuditChainRecord({
          id: input.entry.id,
          orgId,
          time: input.entry.time,
          actor: input.entry.actor,
          action,
          outcome: input.entry.outcome,
          tone: input.entry.tone,
          noteId: input.entry.noteId,
          target: input.entry.target,
          privateOwnerUserId: input.entry.privateOwnerUserId,
          privateItem: input.entry.privateItem,
          details: input.entry.details,
          seq: prev.seq + 1,
          prevHash: prev.hash,
          key,
        });
        yield* Effect.tryPromise({
          try: async (signal) => {
            throwIfAborted(signal);
            await mkdir(dirname(path), { recursive: true });
            throwIfAborted(signal);
            const write = (async () => {
              if (auditAppendHoldForTests) await auditAppendHoldForTests;
              if (auditAppendDelayMsForTests > 0) {
                await new Promise((resolve) => setTimeout(resolve, auditAppendDelayMsForTests));
              }
              await appendFile(path, `${JSON.stringify(sealed)}\n`, {
                encoding: "utf8",
                flag: "a",
              });
            })().then(
              () => undefined,
              (cause: unknown) => {
                throw cause instanceof Error
                  ? cause
                  : new Error(`audit-chain append failed: ${String(cause)}`);
              }
            );
            const settled = write.then(
              () => undefined,
              () => undefined
            );
            call.settled = settled;
            inFlightWritesByOrg.set(orgId, settled);
            await write;
            call.finished = true;
            if (inFlightWritesByOrg.get(orgId) === settled) inFlightWritesByOrg.delete(orgId);
          },
          catch: (cause) =>
            cause instanceof Error
              ? cause
              : new Error(`audit-chain append failed: ${String(cause)}`),
        });
        return hydrateRawAuditRecord(sealed, key);
      }).pipe(
        Effect.tapError(() => Effect.sync(() => recordAuditRecordUnsavedMetric("console"))),
        Effect.ensuring(
          Effect.sync(() => {
            if (call.finished || !call.settled) return;
            markPendingWrite(orgId, call.settled);
          })
        )
      )
    );
  });
};

/**
 * Run a real hash-chain verification now over the RAW (encrypted) durable
 * entries and stamp `verifiedAt`. Never requires the Vault key, so verification
 * succeeds even after crypto-shredding and catches any ciphertext tampering.
 */
export const verifyManagedAuditChainEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Override clock for tests. */
  readonly now?: () => Date;
  /** Check these instead of loading the chain a second time. */
  readonly loadedRecords?: readonly ManagedAuditChainRawRecord[];
}): Effect.Effect<ManagedAuditChainStatus> =>
  Effect.gen(function* () {
    const now = input.now ?? (() => new Date());
    const verifiedAt = now().toISOString();
    const orgId = input.orgId.trim();
    if (!orgId) {
      return {
        status: "unverified" as const,
        verifiedAt: null,
        entries: 0,
        latestRoot: null,
        detail: "Chain verification needs an organization.",
      };
    }
    const loaded = yield* (
      input.loadedRecords
        ? Effect.succeed(input.loadedRecords)
        : loadRawManagedAuditChainRecordsEffect({ orgId, env: input.env })
    ).pipe(
      Effect.map((records) => ({ ok: true as const, records })),
      Effect.catch((err) =>
        Effect.succeed({
          ok: false as const,
          detail: readableErrorText(err, "Could not read audit chain"),
          damagedAt: err instanceof DamagedAuditEntryError ? err.position : undefined,
        })
      )
    );
    if (!loaded.ok && loaded.damagedAt !== undefined) {
      recordAuditChainCheckMetric({ ok: false, entries: loaded.damagedAt });
      return {
        status: "failed" as const,
        verifiedAt,
        entries: loaded.damagedAt,
        latestRoot: null,
        detail: loaded.detail,
        failedAtSeq: loaded.damagedAt,
      };
    }
    if (!loaded.ok) {
      return {
        status: "unverified" as const,
        verifiedAt: null,
        entries: 0,
        latestRoot: null,
        detail: loaded.detail,
      };
    }
    const result = verifyHashChain(
      loaded.records as ReadonlyArray<ManagedAuditChainRawRecord & Record<string, unknown>>,
      { requireGenesis: true }
    );
    if (result.ok) {
      recordAuditChainCheckMetric({ ok: true, entries: result.records });
      return {
        status: "verified" as const,
        verifiedAt,
        entries: result.records,
        latestRoot: shortRoot(result.head_hash),
      };
    }
    recordAuditChainCheckMetric({ ok: false, entries: result.records });
    const issue = result.issues[0];
    const entryId = loaded.records.find((record) => record.seq === issue?.seq)?.id;
    const reason = issue?.reason ?? "Hash chain verification failed";
    return {
      status: "failed" as const,
      verifiedAt,
      entries: result.records,
      latestRoot: shortRoot(result.head_hash),
      detail: entryId ? `entry ${entryId}: ${reason}` : reason,
      failedAtSeq: issue?.seq,
      failedEntryId: entryId,
    };
  });

export const fixtureAuditChainUnverified = (): ManagedAuditChainStatus => ({
  status: "unverified",
  verifiedAt: null,
  entries: 0,
  latestRoot: null,
  detail: "Demo fixture entries are not a verified hash chain.",
});
