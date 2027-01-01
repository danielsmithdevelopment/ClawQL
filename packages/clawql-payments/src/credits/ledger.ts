/**
 * Prepaid credit ledger: grant buckets + holds + append-only entries.
 * Authoritative balances live here. Mutations serialize via tenant ledger lock
 * (in-process default; Valkey/Redis or Postgres advisory when configured —
 * see ledger-lock.ts / PaymentsLedgerLock.tla).
 */

import { Context, Data, Effect, Layer, Result } from "effect";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  deleteJsonObjectFile,
  deletePostgresJsonObjectsByPrefix,
  listPostgresJsonStatePaths,
  readJsonObjectFile,
  shouldUsePostgresJsonState,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import {
  resolveClawqlHome,
  resolveCreditsBalancesDir,
  resolveCreditsHistoryDir,
  resolveCreditsLedgerPath,
  resolveCreditsTransfersDir,
} from "../config/paths.js";
import {
  CreditHoldIllegalTransition,
  transitionCreditHold,
  type CreditHoldStatus,
} from "./hold-transition.js";
import { withTenantLedgerLockPromise } from "./ledger-lock.js";

export type { CreditHoldStatus } from "./hold-transition.js";

export type CreditLedgerKind =
  | "topup_pending"
  | "topup_settled"
  | "topup_failed"
  | "debit"
  | "adjust"
  | "hold"
  | "capture"
  | "release"
  | "grant"
  | "transfer_out"
  | "transfer_in";

export type CreditGrantSource = "plan" | "topup" | "promo" | "rollover" | "adjust" | "transfer";

export type CreditGrant = {
  readonly id: string;
  readonly source: CreditGrantSource;
  readonly balanceCents: number;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly note?: string;
};

export type CreditHoldAllocation = {
  readonly grantId: string;
  readonly cents: number;
};

export type CreditHold = {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly amountCents: number;
  readonly status: CreditHoldStatus;
  readonly allocations: readonly CreditHoldAllocation[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly correlationId?: string;
  readonly resource?: string;
  readonly note?: string;
  /** What was asked for, when the hold may be smaller than that. See {@link holdUpToCredits}. */
  readonly requestedCents?: number;
};

export type CreditLedgerEntry = {
  readonly id: string;
  readonly ts: string;
  readonly tenantId: string;
  readonly kind: CreditLedgerKind;
  /** Signed delta in USD cents (positive = credit, negative = debit). */
  readonly deltaCents: number;
  readonly balanceAfterCents: number;
  readonly paymentIntentId?: string;
  readonly financialConnectionsSessionId?: string;
  readonly correlationId?: string;
  readonly note?: string;
  readonly idempotencyKey?: string;
  readonly holdId?: string;
  /** Peer tenant for P2P transfers. */
  readonly counterpartyTenantId?: string;
  /** Shared id linking transfer_out + transfer_in legs. */
  readonly transferId?: string;
};

export type CreditAccount = {
  readonly tenantId: string;
  readonly balanceCents: number;
  readonly updatedAt: string;
  readonly grants: CreditGrant[];
  readonly holds: CreditHold[];
  readonly entries: CreditLedgerEntry[];
};

type LedgerFile = {
  accounts: Record<string, CreditAccount>;
};

export { resolveCreditsLedgerPath };

/** Source priority for waterfall (lower = deduct first). Expiry still wins. */
const SOURCE_PRIORITY: Record<CreditGrantSource, number> = {
  promo: 0,
  plan: 1,
  topup: 2,
  transfer: 2,
  rollover: 3,
  adjust: 4,
};

async function withTenantLedgerLock<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return withTenantLedgerLockPromise(tenantId, fn);
}

function parseLedger(parsed: Record<string, unknown> | null, path: string): LedgerFile {
  if (!parsed) return { accounts: {} };
  if (!parsed.accounts || typeof parsed.accounts !== "object" || Array.isArray(parsed.accounts)) {
    throw new Error(`corrupt credits ledger (expected accounts object): ${path}`);
  }
  return { accounts: parsed.accounts as LedgerFile["accounts"] };
}

function tenantLedgerKey(tenantId: string): string {
  const trimmed = tenantId.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new Error("Invalid credits tenant id");
  }
  return encodeURIComponent(trimmed);
}

function tenantBalancePath(env: NodeJS.ProcessEnv, tenantId: string): string {
  return join(resolveCreditsBalancesDir(env), `${tenantLedgerKey(tenantId)}.json`);
}

function tenantHistoryPath(env: NodeJS.ProcessEnv, tenantId: string, entryId: string): string {
  return join(
    resolveCreditsHistoryDir(env),
    tenantLedgerKey(tenantId),
    `${encodeURIComponent(entryId)}.json`
  );
}

function transferPath(env: NodeJS.ProcessEnv, transferId: string): string {
  return join(resolveCreditsTransfersDir(env), `${encodeURIComponent(transferId)}.json`);
}

/** Short list of transfers still in state "started". Recovery reads only these. */
const STARTED_TRANSFERS_FILE = "_started.json";

function startedTransfersPath(env: NodeJS.ProcessEnv): string {
  return join(resolveCreditsTransfersDir(env), STARTED_TRANSFERS_FILE);
}

/** Compact ids kept on the balance record so repeats can be spotted without reading history. */
export type CreditRepeatMark = {
  readonly id: string;
  readonly kind: CreditLedgerKind;
  readonly idempotencyKey?: string;
  readonly holdId?: string;
  readonly paymentIntentId?: string;
  readonly transferId?: string;
};

type StoredBalance = {
  tenantId: string;
  balanceCents: number;
  updatedAt: string;
  grants: CreditGrant[];
  holds: CreditHold[];
  /** Present only on records written before history ids left the balance. */
  historyIds?: string[];
  pendingHistory: CreditLedgerEntry[];
  /** Absent on records written before this field existed. */
  repeatMarks?: CreditRepeatMark[];
};

type SavedTransferRecord = {
  transferId: string;
  fromTenantId: string;
  toTenantId: string;
  amountCents: number;
  idempotencyKey?: string;
  state: "started" | "done";
  fromEntry: CreditLedgerEntry;
  toEntry: CreditLedgerEntry;
  fromGrants?: CreditGrant[];
  toGrants?: CreditGrant[];
};

let creditsCrashAfterWriteForTests: string | null = null;
let creditsHistoryRowReadsForTests = 0;
let creditsTransferRecordReadsForTests = 0;

/** Test helper: count history-row file reads since the last reset. */
export function creditsHistoryRowReadCountForTests(): number {
  return creditsHistoryRowReadsForTests;
}

export function resetCreditsHistoryRowReadCountForTests(): void {
  creditsHistoryRowReadsForTests = 0;
}

/** Test helper: count transfer-record reads since the last reset. */
export function creditsTransferRecordReadCountForTests(): number {
  return creditsTransferRecordReadsForTests;
}

export function resetCreditsTransferRecordReadCountForTests(): void {
  creditsTransferRecordReadsForTests = 0;
}

/** Test helper: throw after the named write lands. */
export function crashCreditsLedgerAfterWriteForTests(point: string | null): void {
  creditsCrashAfterWriteForTests = point;
}

function crashAfterWrite(point: string): void {
  if (creditsCrashAfterWriteForTests !== point) return;
  creditsCrashAfterWriteForTests = null;
  throw new Error(`credits ledger crash after ${point}`);
}

function canRepeat(row: {
  idempotencyKey?: string;
  paymentIntentId?: string;
  holdId?: string;
  transferId?: string;
}): boolean {
  return Boolean(row.idempotencyKey || row.paymentIntentId || row.holdId || row.transferId);
}

function markFromEntry(entry: CreditLedgerEntry): CreditRepeatMark {
  return {
    id: entry.id,
    kind: entry.kind,
    ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
    ...(entry.holdId ? { holdId: entry.holdId } : {}),
    ...(entry.paymentIntentId ? { paymentIntentId: entry.paymentIntentId } : {}),
    ...(entry.transferId ? { transferId: entry.transferId } : {}),
  };
}

function mergeRepeatMarks(
  previous: readonly CreditRepeatMark[],
  entries: readonly CreditLedgerEntry[]
): CreditRepeatMark[] {
  const byId = new Map<string, CreditRepeatMark>();
  for (const mark of previous) {
    if (canRepeat(mark)) byId.set(mark.id, mark);
  }
  for (const entry of entries) {
    if (!canRepeat(entry)) continue;
    if (!byId.has(entry.id)) byId.set(entry.id, markFromEntry(entry));
  }
  return [...byId.values()];
}

function entryFromRepeatMark(tenantId: string, mark: CreditRepeatMark): CreditLedgerEntry {
  return {
    id: mark.id,
    ts: "",
    tenantId,
    kind: mark.kind,
    deltaCents: 0,
    balanceAfterCents: 0,
    ...(mark.idempotencyKey ? { idempotencyKey: mark.idempotencyKey } : {}),
    ...(mark.holdId ? { holdId: mark.holdId } : {}),
    ...(mark.paymentIntentId ? { paymentIntentId: mark.paymentIntentId } : {}),
    ...(mark.transferId ? { transferId: mark.transferId } : {}),
  };
}

function asRepeatMarks(raw: unknown): CreditRepeatMark[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return [];
    const mark = row as Record<string, unknown>;
    if (typeof mark.id !== "string" || typeof mark.kind !== "string") return [];
    return [
      {
        id: mark.id,
        kind: mark.kind as CreditLedgerKind,
        ...(typeof mark.idempotencyKey === "string" ? { idempotencyKey: mark.idempotencyKey } : {}),
        ...(typeof mark.holdId === "string" ? { holdId: mark.holdId } : {}),
        ...(typeof mark.paymentIntentId === "string"
          ? { paymentIntentId: mark.paymentIntentId }
          : {}),
        ...(typeof mark.transferId === "string" ? { transferId: mark.transferId } : {}),
      },
    ];
  });
}

function asStoredBalance(
  raw: Record<string, unknown> | null,
  tenantId: string
): StoredBalance | null {
  if (!raw) return null;
  const repeatMarks = asRepeatMarks(raw.repeatMarks);
  return {
    tenantId,
    balanceCents: typeof raw.balanceCents === "number" ? raw.balanceCents : 0,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    grants: Array.isArray(raw.grants) ? (raw.grants as CreditGrant[]) : [],
    holds: Array.isArray(raw.holds) ? (raw.holds as CreditHold[]) : [],
    ...(Array.isArray(raw.historyIds)
      ? {
          historyIds: raw.historyIds.filter((id): id is string => typeof id === "string"),
        }
      : {}),
    pendingHistory: Array.isArray(raw.pendingHistory)
      ? (raw.pendingHistory as CreditLedgerEntry[])
      : [],
    ...(repeatMarks ? { repeatMarks: mergeRepeatMarks(repeatMarks, []) } : {}),
  };
}

function persistBalance(stored: StoredBalance): Record<string, unknown> {
  return {
    tenantId: stored.tenantId,
    balanceCents: stored.balanceCents,
    updatedAt: stored.updatedAt,
    grants: stored.grants,
    holds: stored.holds,
    pendingHistory: stored.pendingHistory,
    repeatMarks: mergeRepeatMarks(stored.repeatMarks ?? [], stored.pendingHistory),
  };
}

function balanceRecord(account: CreditAccount, previous: StoredBalance | null): StoredBalance {
  // Mutations load only pendingHistory, so every entry on the account is still unflushed.
  const pending = account.entries;
  return {
    tenantId: account.tenantId,
    balanceCents: account.balanceCents,
    updatedAt: account.updatedAt,
    grants: account.grants,
    holds: account.holds,
    pendingHistory: pending,
    repeatMarks: mergeRepeatMarks(previous?.repeatMarks ?? [], pending),
  };
}

async function readLegacyAccount(
  env: NodeJS.ProcessEnv,
  tenantId: string
): Promise<CreditAccount | undefined> {
  const path = resolveCreditsLedgerPath(env);
  const file = parseLedger(await readJsonObjectFile(path, env), path);
  return file.accounts[tenantId];
}

async function readHistoryRow(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  entryId: string
): Promise<CreditLedgerEntry | null> {
  creditsHistoryRowReadsForTests += 1;
  const row = await readJsonObjectFile(tenantHistoryPath(env, tenantId, entryId), env);
  if (row && typeof row.id === "string") return row as unknown as CreditLedgerEntry;
  return null;
}

function historyEntryIdFromName(name: string): string | null {
  if (!name.endsWith(".json") || name.startsWith(".")) return null;
  try {
    return decodeURIComponent(name.slice(0, -".json".length));
  } catch {
    return name.slice(0, -".json".length);
  }
}

async function listHistoryEntryIds(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  stored: StoredBalance | null
): Promise<string[]> {
  const ids = new Set<string>(stored?.historyIds ?? []);
  const dir = join(resolveCreditsHistoryDir(env), tenantLedgerKey(tenantId));
  const sample = join(dir, "probe.json");
  if (shouldUsePostgresJsonState(sample, env)) {
    const prefix = `Payments/credits-history/${tenantLedgerKey(tenantId)}/`;
    const rels = await listPostgresJsonStatePaths(env);
    for (const rel of rels) {
      if (!rel.startsWith(prefix) || !rel.endsWith(".json")) continue;
      const id = historyEntryIdFromName(rel.slice(prefix.length));
      if (id) ids.add(id);
    }
    return [...ids];
  }
  try {
    const names = await readdir(dir);
    for (const name of names) {
      const id = historyEntryIdFromName(name);
      if (id) ids.add(id);
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code !== "ENOENT") throw cause;
  }
  return [...ids];
}

async function readHistoryEntries(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  stored: StoredBalance
): Promise<CreditLedgerEntry[]> {
  const entries: CreditLedgerEntry[] = [];
  const seen = new Set<string>();
  for (const entryId of await listHistoryEntryIds(env, tenantId, stored)) {
    const row = await readHistoryRow(env, tenantId, entryId);
    if (row) {
      entries.push(row);
      seen.add(row.id);
    }
  }
  for (const entry of stored.pendingHistory) {
    if (!seen.has(entry.id)) entries.push(entry);
  }
  entries.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return entries;
}

function accountFromStored(
  tenantId: string,
  stored: StoredBalance,
  entries: CreditLedgerEntry[]
): CreditAccount {
  return normalizeAccount(tenantId, {
    tenantId,
    balanceCents: stored.balanceCents,
    updatedAt: stored.updatedAt,
    grants: stored.grants,
    holds: stored.holds,
    entries,
  });
}

async function loadTenantBalance(env: NodeJS.ProcessEnv, tenantId: string): Promise<CreditAccount> {
  const stored = asStoredBalance(
    await readJsonObjectFile(tenantBalancePath(env, tenantId), env),
    tenantId
  );
  if (!stored) {
    const legacy = await readLegacyAccount(env, tenantId);
    return normalizeAccount(tenantId, legacy);
  }
  return accountFromStored(tenantId, stored, stored.pendingHistory);
}

async function loadTenantAccount(env: NodeJS.ProcessEnv, tenantId: string): Promise<CreditAccount> {
  const stored = asStoredBalance(
    await readJsonObjectFile(tenantBalancePath(env, tenantId), env),
    tenantId
  );
  if (!stored) {
    const legacy = await readLegacyAccount(env, tenantId);
    return normalizeAccount(tenantId, legacy);
  }
  const entries = await readHistoryEntries(env, tenantId, stored);
  return accountFromStored(tenantId, stored, entries);
}

async function rebuildRepeatMarks(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  stored: StoredBalance
): Promise<StoredBalance> {
  if (stored.repeatMarks) return stored;
  const entries = await readHistoryEntries(env, tenantId, stored);
  return { ...stored, repeatMarks: mergeRepeatMarks([], entries) };
}

async function findLedgerEntry(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  stored: StoredBalance,
  pending: readonly CreditLedgerEntry[],
  match: (entry: { id: string } & Partial<CreditLedgerEntry> & Partial<CreditRepeatMark>) => boolean
): Promise<CreditLedgerEntry | undefined> {
  const fromPending = pending.find((entry) => match(entry));
  if (fromPending) return fromPending;
  const mark = (stored.repeatMarks ?? []).find((row) => match(row));
  if (!mark) return undefined;
  const fromHistory = await readHistoryRow(env, tenantId, mark.id);
  // A mark alone is a repeat even when the history row is gone.
  return fromHistory ?? entryFromRepeatMark(tenantId, mark);
}

function hasRepeatMark(
  stored: StoredBalance,
  pending: readonly CreditLedgerEntry[],
  match: (row: CreditRepeatMark | CreditLedgerEntry) => boolean
): boolean {
  if (pending.some((entry) => match(entry))) return true;
  return (stored.repeatMarks ?? []).some((mark) => match(mark));
}

function storedForLookup(tenantId: string, stored: StoredBalance | null): StoredBalance {
  return (
    stored ?? {
      tenantId,
      balanceCents: 0,
      updatedAt: new Date().toISOString(),
      grants: [],
      holds: [],
      pendingHistory: [],
      repeatMarks: [],
    }
  );
}

async function requireLedgerEntry(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  stored: StoredBalance | null,
  pending: readonly CreditLedgerEntry[],
  match: (entry: { id: string } & Partial<CreditLedgerEntry> & Partial<CreditRepeatMark>) => boolean
): Promise<CreditLedgerEntry> {
  const found = await findLedgerEntry(
    env,
    tenantId,
    storedForLookup(tenantId, stored),
    pending,
    match
  );
  if (found) return found;
  const fallback = pending[pending.length - 1];
  if (fallback) return fallback;
  throw new Error(`Missing ledger entry for tenant ${tenantId}`);
}

async function writeHistoryRows(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  entries: readonly CreditLedgerEntry[]
): Promise<string[]> {
  const written: string[] = [];
  for (const entry of entries) {
    const path = tenantHistoryPath(env, tenantId, entry.id);
    const existing = await readJsonObjectFile(path, env);
    if (!existing) {
      await writeJsonObjectFileAtomic(path, { ...entry }, { env });
      crashAfterWrite("history");
    }
    written.push(entry.id);
  }
  return written;
}

async function dropLegacyTenant(env: NodeJS.ProcessEnv, tenantId: string): Promise<void> {
  const path = resolveCreditsLedgerPath(env);
  const current = await readJsonObjectFile(path, env);
  if (!current) return;
  await updateJsonObject(
    path,
    (raw) => {
      const file = parseLedger(raw, path);
      if (!(tenantId in file.accounts)) return file;
      const accounts = { ...file.accounts };
      delete accounts[tenantId];
      return { accounts };
    },
    env
  );
}

/** Copy a legacy shared account inside the first locked balance update. */
async function ensureBalanceRecord(env: NodeJS.ProcessEnv, tenantId: string): Promise<void> {
  const path = tenantBalancePath(env, tenantId);
  if (await readJsonObjectFile(path, env)) return;
  const legacy = await readLegacyAccount(env, tenantId);
  if (!legacy) return;
  const migrated = normalizeAccount(tenantId, legacy);
  await updateJsonObject(
    path,
    (current) => {
      if (current) return current;
      return persistBalance(balanceRecord(migrated, null));
    },
    env
  );
  crashAfterWrite("balance");
  await writeHistoryRows(env, tenantId, migrated.entries);
  await updateJsonObject(
    path,
    (current) => {
      const stored = asStoredBalance(current, tenantId);
      if (!stored) return persistBalance(balanceRecord(migrated, null));
      const written = new Set(migrated.entries.map((entry) => entry.id));
      return persistBalance({
        ...stored,
        pendingHistory: stored.pendingHistory.filter((entry) => !written.has(entry.id)),
        repeatMarks: mergeRepeatMarks(stored.repeatMarks ?? [], migrated.entries),
      });
    },
    env
  );
  await dropLegacyTenant(env, tenantId);
}

/** Re-read, change, and write one tenant through updateJsonObject. */
async function mutateTenantLedger<T>(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  change: (file: LedgerFile, stored: StoredBalance | null) => Promise<T> | T
): Promise<T> {
  await ensureBalanceRecord(env, tenantId);
  const path = tenantBalancePath(env, tenantId);
  let result!: T;
  let pending: CreditLedgerEntry[] = [];
  await updateJsonObject(
    path,
    async (current) => {
      let stored = asStoredBalance(current, tenantId);
      if (stored && !stored.repeatMarks) {
        stored = await rebuildRepeatMarks(env, tenantId, stored);
      }
      const base = stored
        ? accountFromStored(tenantId, stored, stored.pendingHistory)
        : normalizeAccount(tenantId, undefined);
      const file: LedgerFile = { accounts: { [tenantId]: base } };
      result = await change(file, stored);
      const next = normalizeAccount(tenantId, file.accounts[tenantId]);
      const record = balanceRecord(next, stored);
      pending = record.pendingHistory;
      return persistBalance(record);
    },
    env
  );
  crashAfterWrite("balance");
  if (pending.length > 0) {
    const written = await writeHistoryRows(env, tenantId, pending);
    const writtenIds = new Set(written);
    await updateJsonObject(
      path,
      (current) => {
        const stored = asStoredBalance(current, tenantId);
        if (!stored) return current ?? {};
        return persistBalance({
          ...stored,
          pendingHistory: stored.pendingHistory.filter((entry) => !writtenIds.has(entry.id)),
        });
      },
      env
    );
  }
  return result;
}

function emptyAccount(tenantId: string): CreditAccount {
  return {
    tenantId,
    balanceCents: 0,
    updatedAt: new Date().toISOString(),
    grants: [],
    holds: [],
    entries: [],
  };
}

function isGrantActive(grant: CreditGrant, now: Date): boolean {
  if (grant.balanceCents <= 0) return false;
  if (!grant.expiresAt) return true;
  return new Date(grant.expiresAt).getTime() > now.getTime();
}

function sortGrantsForDeduction(grants: CreditGrant[], now: Date): CreditGrant[] {
  return [...grants]
    .filter((g) => isGrantActive(g, now))
    .sort((a, b) => {
      const ax = a.expiresAt ? new Date(a.expiresAt).getTime() : Number.POSITIVE_INFINITY;
      const bx = b.expiresAt ? new Date(b.expiresAt).getTime() : Number.POSITIVE_INFINITY;
      if (ax !== bx) return ax - bx;
      return SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    });
}

function sumGrants(grants: readonly CreditGrant[], now: Date): number {
  return grants.reduce((sum, g) => sum + (isGrantActive(g, now) ? g.balanceCents : 0), 0);
}

function normalizeAccount(tenantId: string, raw: CreditAccount | undefined): CreditAccount {
  if (!raw) return emptyAccount(tenantId);
  const grants = Array.isArray(raw.grants) ? [...raw.grants] : [];
  const holds = Array.isArray(raw.holds) ? [...raw.holds] : [];
  const entries = Array.isArray(raw.entries) ? [...raw.entries] : [];
  const now = new Date();
  // Migrate legacy single-balance accounts into one topup grant.
  if (grants.length === 0 && (raw.balanceCents ?? 0) > 0) {
    grants.push({
      id: `grant_legacy_${tenantId}`,
      source: "topup",
      balanceCents: raw.balanceCents,
      createdAt: raw.updatedAt || now.toISOString(),
      note: "migrated from legacy balanceCents",
    });
  }
  const balanceCents = sumGrants(grants, now);
  return {
    tenantId,
    balanceCents,
    updatedAt: raw.updatedAt || now.toISOString(),
    grants,
    holds,
    entries,
  };
}

export function spendableBalanceCents(account: CreditAccount, now: Date = new Date()): number {
  const held = account.holds
    .filter((h) => h.status === "held")
    .reduce((sum, h) => sum + h.amountCents, 0);
  // Holds already deducted from grants in this model; spendable is grant sum.
  void held;
  return sumGrants(account.grants, now);
}

async function getCreditAccountImpl(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditAccount> {
  return loadTenantBalance(env, tenantId);
}

async function getCreditHistoryImpl(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditAccount> {
  return loadTenantAccount(env, tenantId);
}

export function getCreditHistoryEffect(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreditAccount, Error> {
  return Effect.tryPromise({
    try: () => getCreditHistoryImpl(tenantId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link getCreditHistoryEffect} for Effect callers. */
export async function getCreditHistory(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditAccount> {
  return Effect.runPromise(getCreditHistoryEffect(tenantId, env));
}

export function getCreditAccountEffect(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreditAccount, Error> {
  return Effect.tryPromise({
    try: () => getCreditAccountImpl(tenantId, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link getCreditAccountEffect} for Effect callers. */
export async function getCreditAccount(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditAccount> {
  return Effect.runPromise(getCreditAccountEffect(tenantId, env));
}

/** Two equal requests without a key cannot be told apart from one request that was sent twice. */
export function requireIdempotencyKey(key: string | undefined): string {
  const trimmed = key?.trim();
  if (!trimmed) throw new Error("idempotencyKey is required, so that a repeat counts once");
  return trimmed;
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function applyWaterfallDeduct(
  grants: CreditGrant[],
  amountCents: number,
  now: Date
): { grants: CreditGrant[]; allocations: CreditHoldAllocation[] } {
  let remaining = amountCents;
  const allocations: CreditHoldAllocation[] = [];
  const ordered = sortGrantsForDeduction(grants, now);
  const byId = new Map(grants.map((g) => [g.id, { ...g }]));
  for (const g of ordered) {
    if (remaining <= 0) break;
    const cur = byId.get(g.id);
    if (!cur || cur.balanceCents <= 0) continue;
    const take = Math.min(cur.balanceCents, remaining);
    byId.set(g.id, { ...cur, balanceCents: cur.balanceCents - take });
    allocations.push({ grantId: g.id, cents: take });
    remaining -= take;
  }
  if (remaining > 0) {
    throw new Error(
      `Insufficient credits: need ${amountCents}c, short ${remaining}c after waterfall`
    );
  }
  return { grants: [...byId.values()], allocations };
}

function applyAllocationsCredit(
  grants: CreditGrant[],
  allocations: readonly CreditHoldAllocation[]
): CreditGrant[] {
  const byId = new Map(grants.map((g) => [g.id, { ...g }]));
  for (const a of allocations) {
    const cur = byId.get(a.grantId);
    if (cur) {
      byId.set(a.grantId, { ...cur, balanceCents: cur.balanceCents + a.cents });
    } else {
      byId.set(a.grantId, {
        id: a.grantId,
        source: "adjust",
        balanceCents: a.cents,
        createdAt: new Date().toISOString(),
        note: "release restored missing grant",
      });
    }
  }
  return [...byId.values()];
}

async function appendCreditEntryImpl(
  input: {
    tenantId: string;
    kind: CreditLedgerKind;
    deltaCents: number;
    paymentIntentId?: string;
    financialConnectionsSessionId?: string;
    correlationId?: string;
    note?: string;
    id?: string;
    idempotencyKey?: string;
    holdId?: string;
    grantSource?: CreditGrantSource;
    expiresAt?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditLedgerEntry> {
  return withTenantLedgerLock(input.tenantId, () =>
    mutateTenantLedger(env, input.tenantId, async (file, stored) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const now = new Date();
      let grants = account.grants;
      const requestedId = input.id?.trim();
      if (requestedId && stored) {
        const existing = await findLedgerEntry(
          env,
          input.tenantId,
          stored,
          account.entries,
          (row) => row.id === requestedId
        );
        if (existing) return existing;
      }
      if (input.idempotencyKey && stored) {
        const existing = await findLedgerEntry(
          env,
          input.tenantId,
          stored,
          account.entries,
          (row) => row.idempotencyKey === input.idempotencyKey && row.kind === input.kind
        );
        if (existing) return existing;
      }

      if (input.deltaCents > 0) {
        grants = [
          ...grants,
          {
            id: newId("grant"),
            source: input.grantSource ?? (input.kind === "topup_settled" ? "topup" : "adjust"),
            balanceCents: input.deltaCents,
            createdAt: now.toISOString(),
            expiresAt: input.expiresAt,
            note: input.note,
          },
        ];
      } else if (input.deltaCents < 0) {
        const deducted = applyWaterfallDeduct(grants, -input.deltaCents, now);
        grants = deducted.grants;
      }

      const balanceAfterCents = sumGrants(grants, now);
      if (balanceAfterCents < 0) {
        throw new Error(
          `Insufficient credits for tenant ${input.tenantId}: balance ${account.balanceCents}c, delta ${input.deltaCents}c`
        );
      }

      const entry: CreditLedgerEntry = {
        id: input.id?.trim() || newId("cred"),
        ts: now.toISOString(),
        tenantId: account.tenantId,
        kind: input.kind,
        deltaCents: input.deltaCents,
        balanceAfterCents,
        paymentIntentId: input.paymentIntentId,
        financialConnectionsSessionId: input.financialConnectionsSessionId,
        correlationId: input.correlationId,
        note: input.note,
        idempotencyKey: input.idempotencyKey,
        holdId: input.holdId,
      };
      account = {
        ...account,
        grants,
        balanceCents: balanceAfterCents,
        updatedAt: entry.ts,
        entries: [...account.entries, entry],
      };
      file.accounts[input.tenantId] = account;
      return entry;
    })
  );
}

export function appendCreditEntryEffect(
  input: {
    tenantId: string;
    kind: CreditLedgerKind;
    deltaCents: number;
    paymentIntentId?: string;
    financialConnectionsSessionId?: string;
    correlationId?: string;
    note?: string;
    id?: string;
    idempotencyKey?: string;
    holdId?: string;
    grantSource?: CreditGrantSource;
    expiresAt?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreditLedgerEntry, Error> {
  return Effect.tryPromise({
    try: () => appendCreditEntryImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link appendCreditEntryEffect} for Effect callers. */
export async function appendCreditEntry(
  input: {
    tenantId: string;
    kind: CreditLedgerKind;
    deltaCents: number;
    paymentIntentId?: string;
    financialConnectionsSessionId?: string;
    correlationId?: string;
    note?: string;
    id?: string;
    idempotencyKey?: string;
    holdId?: string;
    grantSource?: CreditGrantSource;
    expiresAt?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditLedgerEntry> {
  return Effect.runPromise(appendCreditEntryEffect(input, env));
}

export type HoldResult = {
  hold: CreditHold;
  entry: CreditLedgerEntry;
  alreadyExisted: boolean;
  spendableAfterCents: number;
};

async function holdCreditsImpl(
  input: {
    tenantId: string;
    amountCents: number;
    idempotencyKey: string;
    correlationId?: string;
    resource?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
  upTo = false
): Promise<HoldResult> {
  return withTenantLedgerLock(input.tenantId, () =>
    mutateTenantLedger(env, input.tenantId, async (file, stored) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const key = input.idempotencyKey.trim();
      if (!key) throw new Error("idempotencyKey required");
      if (!Number.isFinite(input.amountCents) || input.amountCents <= 0) {
        throw new Error("amountCents must be > 0");
      }

      const requestedCents = Math.round(input.amountCents);
      const existing = account.holds.find((h) => h.idempotencyKey === key);
      if (existing) {
        if (existing.requestedCents !== undefined && existing.requestedCents !== requestedCents) {
          throw new Error(`Hold ${existing.id} was made for a different amount`);
        }
        const entry = await requireLedgerEntry(
          env,
          input.tenantId,
          stored,
          account.entries,
          (row) => row.idempotencyKey === key && row.kind === "hold"
        );
        return {
          hold: existing,
          entry,
          alreadyExisted: true,
          spendableAfterCents: account.balanceCents,
        };
      }

      const now = new Date();
      const amountCents = upTo
        ? Math.min(requestedCents, sumGrants(account.grants, now))
        : requestedCents;
      const { grants, allocations } = applyWaterfallDeduct(account.grants, amountCents, now);
      const hold: CreditHold = {
        id: newId("hold"),
        idempotencyKey: key,
        amountCents,
        ...(upTo ? { requestedCents } : {}),
        status: "held",
        allocations,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        correlationId: input.correlationId,
        resource: input.resource,
        note: input.note,
      };
      const entry: CreditLedgerEntry = {
        id: newId("cred"),
        ts: now.toISOString(),
        tenantId: account.tenantId,
        kind: "hold",
        deltaCents: 0 - hold.amountCents,
        balanceAfterCents: sumGrants(grants, now),
        correlationId: input.correlationId,
        note: input.note ?? input.resource,
        idempotencyKey: key,
        holdId: hold.id,
      };
      account = {
        ...account,
        grants,
        holds: [...account.holds, hold],
        balanceCents: entry.balanceAfterCents,
        updatedAt: entry.ts,
        entries: [...account.entries, entry],
      };
      file.accounts[input.tenantId] = account;
      return {
        hold,
        entry,
        alreadyExisted: false,
        spendableAfterCents: account.balanceCents,
      };
    })
  );
}

export function holdCreditsEffect(
  input: {
    tenantId: string;
    amountCents: number;
    idempotencyKey: string;
    correlationId?: string;
    resource?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<HoldResult, Error> {
  return Effect.tryPromise({
    try: () => holdCreditsImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link holdCreditsEffect} for Effect callers. */
export async function holdCredits(
  input: {
    tenantId: string;
    amountCents: number;
    idempotencyKey: string;
    correlationId?: string;
    resource?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<HoldResult> {
  return Effect.runPromise(holdCreditsEffect(input, env));
}

/**
 * Holds as much of the amount as the account has, which can be nothing. The first call with a key
 * decides the amount, and every repeat gets that same hold.
 */
export async function holdUpToCredits(
  input: Parameters<typeof holdCredits>[0],
  env: NodeJS.ProcessEnv = process.env
): Promise<HoldResult> {
  return holdCreditsImpl(input, env, true);
}

export type CaptureResult = {
  hold: CreditHold;
  entry: CreditLedgerEntry;
  refundedCents: number;
  alreadyCaptured: boolean;
};

async function captureHoldImpl(
  input: {
    tenantId: string;
    idempotencyKey: string;
    actualAmountCents?: number;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CaptureResult> {
  return withTenantLedgerLock(input.tenantId, () =>
    mutateTenantLedger(env, input.tenantId, async (file, stored) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const key = input.idempotencyKey.trim();
      const holdIdx = account.holds.findIndex((h) => h.idempotencyKey === key);
      if (holdIdx < 0) throw new Error(`Unknown hold idempotencyKey: ${key}`);
      const hold = account.holds[holdIdx]!;
      const captureTransition = Effect.runSync(
        Effect.result(transitionCreditHold(hold.status, { _tag: "Capture" }))
      );
      if (Result.isFailure(captureTransition)) {
        const err = captureTransition.failure;
        if (err instanceof CreditHoldIllegalTransition && err.from === "released") {
          throw new Error(`Hold ${hold.id} already released`);
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
      if (captureTransition.success.alreadyDone) {
        const entry = await requireLedgerEntry(
          env,
          input.tenantId,
          stored,
          account.entries,
          (row) => row.holdId === hold.id && row.kind === "capture"
        );
        return { hold, entry, refundedCents: 0, alreadyCaptured: true };
      }

      const now = new Date();
      const actual =
        input.actualAmountCents === undefined
          ? hold.amountCents
          : Math.round(input.actualAmountCents);
      if (actual < 0 || actual > hold.amountCents) {
        throw new Error(`actualAmountCents must be 0..${hold.amountCents}`);
      }
      const refundedCents = hold.amountCents - actual;
      let grants = account.grants;
      if (refundedCents > 0) {
        // Refund unused estimate proportionally from allocations (tail first).
        let left = refundedCents;
        const reverse = [...hold.allocations].reverse();
        const refundAlloc: CreditHoldAllocation[] = [];
        for (const a of reverse) {
          if (left <= 0) break;
          const give = Math.min(a.cents, left);
          refundAlloc.push({ grantId: a.grantId, cents: give });
          left -= give;
        }
        grants = applyAllocationsCredit(grants, refundAlloc);
      }

      const nextHold: CreditHold = {
        ...hold,
        status: "captured",
        amountCents: actual,
        updatedAt: now.toISOString(),
      };
      const holds = [...account.holds];
      holds[holdIdx] = nextHold;

      const entry: CreditLedgerEntry = {
        id: newId("cred"),
        ts: now.toISOString(),
        tenantId: account.tenantId,
        kind: "capture",
        deltaCents: refundedCents,
        balanceAfterCents: sumGrants(grants, now),
        correlationId: input.correlationId ?? hold.correlationId,
        note: input.note ?? `capture hold ${hold.id}`,
        idempotencyKey: key,
        holdId: hold.id,
      };
      account = {
        ...account,
        grants,
        holds,
        balanceCents: entry.balanceAfterCents,
        updatedAt: entry.ts,
        entries: [...account.entries, entry],
      };
      file.accounts[input.tenantId] = account;
      return { hold: nextHold, entry, refundedCents, alreadyCaptured: false };
    })
  );
}

export function captureHoldEffect(
  input: {
    tenantId: string;
    idempotencyKey: string;
    actualAmountCents?: number;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CaptureResult, Error> {
  return Effect.tryPromise({
    try: () => captureHoldImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link captureHoldEffect} for Effect callers. */
export async function captureHold(
  input: {
    tenantId: string;
    idempotencyKey: string;
    actualAmountCents?: number;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CaptureResult> {
  return Effect.runPromise(captureHoldEffect(input, env));
}

export type ReleaseResult = {
  hold: CreditHold;
  entry: CreditLedgerEntry;
  alreadyReleased: boolean;
};

async function releaseHoldImpl(
  input: {
    tenantId: string;
    idempotencyKey: string;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<ReleaseResult> {
  return withTenantLedgerLock(input.tenantId, () =>
    mutateTenantLedger(env, input.tenantId, async (file, stored) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const key = input.idempotencyKey.trim();
      const holdIdx = account.holds.findIndex((h) => h.idempotencyKey === key);
      if (holdIdx < 0) throw new Error(`Unknown hold idempotencyKey: ${key}`);
      const hold = account.holds[holdIdx]!;
      const releaseTransition = Effect.runSync(
        Effect.result(transitionCreditHold(hold.status, { _tag: "Release" }))
      );
      if (Result.isFailure(releaseTransition)) {
        const err = releaseTransition.failure;
        if (err instanceof CreditHoldIllegalTransition && err.from === "captured") {
          throw new Error(`Hold ${hold.id} already captured`);
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
      if (releaseTransition.success.alreadyDone) {
        const entry = await requireLedgerEntry(
          env,
          input.tenantId,
          stored,
          account.entries,
          (row) => row.holdId === hold.id && row.kind === "release"
        );
        return { hold, entry, alreadyReleased: true };
      }

      const now = new Date();
      const grants = applyAllocationsCredit(account.grants, hold.allocations);
      const nextHold: CreditHold = {
        ...hold,
        status: "released",
        updatedAt: now.toISOString(),
      };
      const holds = [...account.holds];
      holds[holdIdx] = nextHold;
      const entry: CreditLedgerEntry = {
        id: newId("cred"),
        ts: now.toISOString(),
        tenantId: account.tenantId,
        kind: "release",
        deltaCents: hold.amountCents,
        balanceAfterCents: sumGrants(grants, now),
        correlationId: input.correlationId ?? hold.correlationId,
        note: input.note ?? `release hold ${hold.id}`,
        idempotencyKey: key,
        holdId: hold.id,
      };
      account = {
        ...account,
        grants,
        holds,
        balanceCents: entry.balanceAfterCents,
        updatedAt: entry.ts,
        entries: [...account.entries, entry],
      };
      file.accounts[input.tenantId] = account;
      return { hold: nextHold, entry, alreadyReleased: false };
    })
  );
}

export function releaseHoldEffect(
  input: {
    tenantId: string;
    idempotencyKey: string;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<ReleaseResult, Error> {
  return Effect.tryPromise({
    try: () => releaseHoldImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link releaseHoldEffect} for Effect callers. */
export async function releaseHold(
  input: {
    tenantId: string;
    idempotencyKey: string;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<ReleaseResult> {
  return Effect.runPromise(releaseHoldEffect(input, env));
}

/** Idempotent settle: if PI already settled, return existing entry. */
async function settleTopupByPaymentIntentImpl(
  input: {
    tenantId: string;
    paymentIntentId: string;
    amountCents: number;
    correlationId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ entry: CreditLedgerEntry; alreadySettled: boolean }> {
  return withTenantLedgerLock(input.tenantId, () =>
    mutateTenantLedger(env, input.tenantId, async (file, stored) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const existing = await findLedgerEntry(
        env,
        input.tenantId,
        storedForLookup(input.tenantId, stored),
        account.entries,
        (row) => row.paymentIntentId === input.paymentIntentId && row.kind === "topup_settled"
      );
      if (existing) {
        return { entry: existing, alreadySettled: true };
      }
      const now = new Date();
      const grant: CreditGrant = {
        id: `grant_pi_${input.paymentIntentId}`,
        source: "topup",
        balanceCents: input.amountCents,
        createdAt: now.toISOString(),
        note: "ACH top-up settled",
      };
      const grants = [...account.grants, grant];
      const entry: CreditLedgerEntry = {
        id: `settle_${input.paymentIntentId}`,
        ts: now.toISOString(),
        tenantId: account.tenantId,
        kind: "topup_settled",
        deltaCents: input.amountCents,
        balanceAfterCents: sumGrants(grants, now),
        paymentIntentId: input.paymentIntentId,
        correlationId: input.correlationId,
        note: "ACH top-up settled",
      };
      account = {
        ...account,
        grants,
        balanceCents: entry.balanceAfterCents,
        updatedAt: entry.ts,
        entries: [...account.entries, entry],
      };
      file.accounts[input.tenantId] = account;
      return { entry, alreadySettled: false };
    })
  );
}

export function settleTopupByPaymentIntentEffect(
  input: {
    tenantId: string;
    paymentIntentId: string;
    amountCents: number;
    correlationId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<{ entry: CreditLedgerEntry; alreadySettled: boolean }, Error> {
  return Effect.tryPromise({
    try: () => settleTopupByPaymentIntentImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link settleTopupByPaymentIntentEffect} for Effect callers. */
export async function settleTopupByPaymentIntent(
  input: {
    tenantId: string;
    paymentIntentId: string;
    amountCents: number;
    correlationId?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ entry: CreditLedgerEntry; alreadySettled: boolean }> {
  return Effect.runPromise(settleTopupByPaymentIntentEffect(input, env));
}

async function resetCreditsLedgerForTestsImpl(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (shouldUsePostgresJsonState(resolveCreditsLedgerPath(env), env)) {
    await deletePostgresJsonObjectsByPrefix({
      orgId: null,
      pathPrefix: "Payments/credits-",
      env,
    });
    return;
  }
  await rm(resolveCreditsBalancesDir(env), { recursive: true, force: true });
  await rm(resolveCreditsHistoryDir(env), { recursive: true, force: true });
  await rm(resolveCreditsTransfersDir(env), { recursive: true, force: true });
  await writeJsonObjectFileAtomic(resolveCreditsLedgerPath(env), { accounts: {} }, { env });
}

/** Remove one tenant so a later read cannot restore it from the shared file. */
export async function deleteCreditAccount(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const stored = asStoredBalance(
    await readJsonObjectFile(tenantBalancePath(env, tenantId), env),
    tenantId
  );
  const entryIds = [
    ...(await listHistoryEntryIds(env, tenantId, stored)),
    ...(stored?.pendingHistory ?? []).map((entry) => entry.id),
  ];
  for (const entryId of entryIds) {
    await deleteJsonObjectFile(tenantHistoryPath(env, tenantId, entryId), env);
  }
  await rm(join(resolveCreditsHistoryDir(env), tenantLedgerKey(tenantId)), {
    recursive: true,
    force: true,
  });
  await deleteJsonObjectFile(tenantBalancePath(env, tenantId), env);
  await dropLegacyTenant(env, tenantId);
}

export function resetCreditsLedgerForTestsEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, Error> {
  return Effect.tryPromise({
    try: () => resetCreditsLedgerForTestsImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link resetCreditsLedgerForTestsEffect} for Effect callers. */
export async function resetCreditsLedgerForTests(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return Effect.runPromise(resetCreditsLedgerForTestsEffect(env));
}

export type CreditTransferResult = {
  readonly transferId: string;
  readonly amountCents: number;
  readonly fromTenantId: string;
  readonly toTenantId: string;
  readonly fromEntry: CreditLedgerEntry;
  readonly toEntry: CreditLedgerEntry;
  readonly alreadyExisted: boolean;
};

function keyedTransferId(fromTenantId: string, toTenantId: string, key: string): string {
  return `xfer_${createHash("sha256")
    .update(`${fromTenantId}\0${toTenantId}\0${key}`)
    .digest("hex")
    .slice(0, 24)}`;
}

function legacyKeyedTransferId(key: string): string {
  return `xfer_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

function asSavedTransfer(raw: Record<string, unknown> | null): SavedTransferRecord | null {
  if (!raw || typeof raw.transferId !== "string") return null;
  if (typeof raw.fromTenantId !== "string" || typeof raw.toTenantId !== "string") return null;
  if (typeof raw.amountCents !== "number") return null;
  const fromEntry = raw.fromEntry;
  const toEntry = raw.toEntry;
  if (!fromEntry || typeof fromEntry !== "object" || !toEntry || typeof toEntry !== "object") {
    return null;
  }
  return {
    transferId: raw.transferId,
    fromTenantId: raw.fromTenantId,
    toTenantId: raw.toTenantId,
    amountCents: raw.amountCents,
    ...(typeof raw.idempotencyKey === "string" ? { idempotencyKey: raw.idempotencyKey } : {}),
    state: raw.state === "done" ? "done" : "started",
    fromEntry: fromEntry as CreditLedgerEntry,
    toEntry: toEntry as CreditLedgerEntry,
    ...(Array.isArray(raw.fromGrants) ? { fromGrants: raw.fromGrants as CreditGrant[] } : {}),
    ...(Array.isArray(raw.toGrants) ? { toGrants: raw.toGrants as CreditGrant[] } : {}),
  };
}

function transferMatchesRequest(
  record: SavedTransferRecord,
  request: {
    fromTenantId: string;
    toTenantId: string;
    amountCents: number | "all";
    key?: string;
  }
): boolean {
  if (record.fromTenantId !== request.fromTenantId) return false;
  if (record.toTenantId !== request.toTenantId) return false;
  // "all" is whatever the first call found.
  if (request.amountCents !== "all" && record.amountCents !== request.amountCents) return false;
  const savedKey = record.idempotencyKey?.trim() || record.fromEntry.idempotencyKey?.trim() || "";
  const requestKey = request.key?.trim() || "";
  return savedKey === requestKey;
}

function refuseMismatchedTransfer(record: SavedTransferRecord): never {
  throw new Error(
    `Saved transfer ${record.transferId} does not match this request (sender, receiver, amount, or key)`
  );
}

async function readSavedTransfer(
  env: NodeJS.ProcessEnv,
  transferId: string
): Promise<SavedTransferRecord | null> {
  creditsTransferRecordReadsForTests += 1;
  return asSavedTransfer(await readJsonObjectFile(transferPath(env, transferId), env));
}

async function readSavedTransferAtPath(
  env: NodeJS.ProcessEnv,
  path: string
): Promise<SavedTransferRecord | null> {
  creditsTransferRecordReadsForTests += 1;
  return asSavedTransfer(await readJsonObjectFile(path, env));
}

function asStartedTransferIds(raw: Record<string, unknown> | null): string[] {
  if (!raw || !Array.isArray(raw.transferIds)) return [];
  return raw.transferIds.filter((id): id is string => typeof id === "string" && id.length > 0);
}

async function addStartedTransfer(env: NodeJS.ProcessEnv, transferId: string): Promise<void> {
  await updateJsonObject(
    startedTransfersPath(env),
    (current) => {
      const transferIds = asStartedTransferIds(current);
      if (!transferIds.includes(transferId)) transferIds.push(transferId);
      return { transferIds };
    },
    env
  );
}

async function removeStartedTransfer(env: NodeJS.ProcessEnv, transferId: string): Promise<void> {
  const path = startedTransfersPath(env);
  if (!(await readJsonObjectFile(path, env))) return;
  await updateJsonObject(
    path,
    (current) => ({
      transferIds: asStartedTransferIds(current).filter((id) => id !== transferId),
    }),
    env
  );
}

async function loadStartedTransferIds(env: NodeJS.ProcessEnv): Promise<string[]> {
  const path = startedTransfersPath(env);
  const current = await readJsonObjectFile(path, env);
  if (current) return asStartedTransferIds(current);
  const started: string[] = [];
  for (const transferFile of await listTransferRecordPaths(env)) {
    const record = await readSavedTransferAtPath(env, transferFile);
    if (record?.state === "started") started.push(record.transferId);
  }
  const initialized = await updateJsonObject(
    path,
    (existing) => {
      if (existing) {
        const merged = new Set([...asStartedTransferIds(existing), ...started]);
        return { transferIds: [...merged] };
      }
      return { transferIds: started };
    },
    env
  );
  return asStartedTransferIds(initialized);
}

async function applySavedTransfer(
  env: NodeJS.ProcessEnv,
  record: SavedTransferRecord
): Promise<void> {
  const { transferId, fromTenantId, toTenantId, amountCents, fromEntry, toEntry } = record;
  await mutateTenantLedger(env, fromTenantId, (file, stored) => {
    const account = normalizeAccount(fromTenantId, file.accounts[fromTenantId]);
    if (
      hasRepeatMark(storedForLookup(fromTenantId, stored), account.entries, (row) => {
        return row.transferId === transferId && row.kind === "transfer_out";
      })
    ) {
      return;
    }
    const now = new Date();
    const { grants } = applyWaterfallDeduct(account.grants, amountCents, now);
    const balanceAfterCents = sumGrants(grants, now);
    file.accounts[fromTenantId] = {
      ...account,
      grants,
      balanceCents: balanceAfterCents,
      updatedAt: fromEntry.ts,
      entries: [...account.entries, { ...fromEntry, balanceAfterCents }],
    };
  });
  crashAfterWrite("sender");
  await mutateTenantLedger(env, toTenantId, (file, stored) => {
    const account = normalizeAccount(toTenantId, file.accounts[toTenantId]);
    if (
      hasRepeatMark(storedForLookup(toTenantId, stored), account.entries, (row) => {
        return row.transferId === transferId && row.kind === "transfer_in";
      })
    ) {
      return;
    }
    const grants: CreditGrant[] = [
      ...account.grants,
      {
        id: `grant_${transferId}`,
        source: "transfer",
        balanceCents: amountCents,
        createdAt: toEntry.ts,
        note: toEntry.note,
      },
    ];
    const balanceAfterCents = sumGrants(grants, new Date());
    file.accounts[toTenantId] = {
      ...account,
      grants,
      balanceCents: balanceAfterCents,
      updatedAt: toEntry.ts,
      entries: [...account.entries, { ...toEntry, balanceAfterCents }],
    };
  });
  crashAfterWrite("receiver");
  await updateJsonObject(
    transferPath(env, transferId),
    (current) => ({
      ...(current ?? {}),
      state: "done",
    }),
    env
  );
  await removeStartedTransfer(env, transferId);
}

async function finishSavedTransfer(
  env: NodeJS.ProcessEnv,
  record: SavedTransferRecord
): Promise<CreditTransferResult> {
  const first = record.fromTenantId < record.toTenantId ? record.fromTenantId : record.toTenantId;
  const second = record.fromTenantId < record.toTenantId ? record.toTenantId : record.fromTenantId;
  return withTenantLedgerLock(first, () =>
    withTenantLedgerLock(second, async () => {
      const latest = await readSavedTransfer(env, record.transferId);
      if (!latest) throw new Error("Transfer record was not saved");
      const alreadyExisted = latest.state === "done";
      if (!alreadyExisted) {
        await applySavedTransfer(env, latest);
      } else {
        await removeStartedTransfer(env, latest.transferId);
      }
      return {
        transferId: latest.transferId,
        amountCents: latest.amountCents,
        fromTenantId: latest.fromTenantId,
        toTenantId: latest.toTenantId,
        fromEntry: latest.fromEntry,
        toEntry: latest.toEntry,
        alreadyExisted,
      };
    })
  );
}

/**
 * Atomic prepaid credit transfer between two tenants (P2P).
 * Locks tenants in sorted order to avoid deadlock; idempotent on sender, receiver, and key.
 */
async function transferCreditsImpl(
  input: {
    fromTenantId: string;
    toTenantId: string;
    amountCents: number | "all";
    idempotencyKey?: string;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  const fromTenantId = input.fromTenantId.trim();
  const toTenantId = input.toTenantId.trim();
  if (!fromTenantId || !toTenantId) {
    throw new Error("fromTenantId and toTenantId are required");
  }
  if (fromTenantId === toTenantId) {
    throw new Error("Cannot transfer credits to the same tenant");
  }
  const requested: number | "all" =
    input.amountCents === "all" ? "all" : Math.round(input.amountCents);
  if (requested !== "all" && (!Number.isFinite(requested) || requested <= 0)) {
    throw new Error("amountCents must be > 0");
  }

  const first = fromTenantId < toTenantId ? fromTenantId : toTenantId;
  const second = fromTenantId < toTenantId ? toTenantId : fromTenantId;
  const key = input.idempotencyKey?.trim();
  const request = { fromTenantId, toTenantId, amountCents: requested, key };

  return withTenantLedgerLock(first, () =>
    withTenantLedgerLock(second, () =>
      (async () => {
        let transferId = key ? keyedTransferId(fromTenantId, toTenantId, key) : newId("xfer");
        if (key) {
          const current = await readSavedTransfer(env, transferId);
          if (current && !transferMatchesRequest(current, request)) {
            refuseMismatchedTransfer(current);
          }
          if (!current) {
            const legacyId = legacyKeyedTransferId(key);
            const legacy = await readSavedTransfer(env, legacyId);
            if (legacy && transferMatchesRequest(legacy, request)) {
              transferId = legacyId;
            }
          }
        }

        const path = transferPath(env, transferId);
        let alreadyExisted = false;
        const existingBeforeWrite = await readSavedTransfer(env, transferId);
        if (!existingBeforeWrite || existingBeforeWrite.state !== "done") {
          await addStartedTransfer(env, transferId);
        }
        await updateJsonObject(
          path,
          async (current) => {
            const saved = asSavedTransfer(current);
            if (saved) {
              if (key && !transferMatchesRequest(saved, request)) {
                refuseMismatchedTransfer(saved);
              }
              alreadyExisted = saved.state === "done";
              return current ?? {};
            }
            const from = await loadTenantBalance(env, fromTenantId);
            const to = await loadTenantBalance(env, toTenantId);
            const now = new Date();
            const amountCents = requested === "all" ? sumGrants(from.grants, now) : requested;
            const { grants: fromGrants } = applyWaterfallDeduct(from.grants, amountCents, now);
            const toGrants: CreditGrant[] = [
              ...to.grants,
              {
                id: `grant_${transferId}`,
                source: "transfer",
                balanceCents: amountCents,
                createdAt: now.toISOString(),
                note: input.note ?? `transfer from ${fromTenantId}`,
              },
            ];
            const fromEntry: CreditLedgerEntry = {
              id: `cred_${transferId}_out`,
              ts: now.toISOString(),
              tenantId: fromTenantId,
              kind: "transfer_out",
              deltaCents: -amountCents,
              balanceAfterCents: sumGrants(fromGrants, now),
              correlationId: input.correlationId,
              note: input.note ?? `transfer to ${toTenantId}`,
              idempotencyKey: key,
              counterpartyTenantId: toTenantId,
              transferId,
            };
            const toEntry: CreditLedgerEntry = {
              id: `cred_${transferId}_in`,
              ts: now.toISOString(),
              tenantId: toTenantId,
              kind: "transfer_in",
              deltaCents: amountCents,
              balanceAfterCents: sumGrants(toGrants, now),
              correlationId: input.correlationId,
              note: input.note ?? `transfer from ${fromTenantId}`,
              idempotencyKey: key,
              counterpartyTenantId: fromTenantId,
              transferId,
            };
            return {
              transferId,
              fromTenantId,
              toTenantId,
              amountCents,
              ...(key ? { idempotencyKey: key } : {}),
              // Nothing to move is also an answer, and a repeat must get the same one.
              state: amountCents === 0 ? "done" : "started",
              fromEntry,
              toEntry,
              fromGrants,
              toGrants,
            };
          },
          env
        );
        crashAfterWrite("transfer");
        const record = await readSavedTransfer(env, transferId);
        if (!record) {
          throw new Error("Transfer record was not saved");
        }
        if (key && !transferMatchesRequest(record, request)) {
          refuseMismatchedTransfer(record);
        }
        if (record.state !== "done") {
          await applySavedTransfer(env, record);
        } else {
          await removeStartedTransfer(env, record.transferId);
        }
        return {
          transferId: record.transferId,
          amountCents: record.amountCents,
          fromTenantId: record.fromTenantId,
          toTenantId: record.toTenantId,
          fromEntry: record.fromEntry,
          toEntry: record.toEntry,
          alreadyExisted,
        };
      })()
    )
  );
}

/**
 * Moves the whole balance, which can be nothing. The first call with a key decides the amount, and
 * every repeat gets that same answer, also when credits have arrived since.
 */
export async function transferAllCredits(
  input: Omit<Parameters<typeof transferCredits>[0], "amountCents"> & { idempotencyKey: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  requireIdempotencyKey(input.idempotencyKey);
  return transferCreditsImpl({ ...input, amountCents: "all" }, env);
}

/** True when a transfer with this key was already saved. */
export async function hasKeyedTransfer(
  input: { fromTenantId: string; toTenantId: string; idempotencyKey: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const id = keyedTransferId(
    input.fromTenantId.trim(),
    input.toTenantId.trim(),
    input.idempotencyKey.trim()
  );
  return (await readSavedTransfer(env, id)) !== null;
}

async function listTransferRecordPaths(env: NodeJS.ProcessEnv): Promise<string[]> {
  const dir = resolveCreditsTransfersDir(env);
  const sample = join(dir, "xfer_probe.json");
  if (shouldUsePostgresJsonState(sample, env)) {
    const home = resolveClawqlHome(env);
    const rels = await listPostgresJsonStatePaths(env);
    return rels
      .filter(
        (rel) =>
          rel.includes("Payments/credits-transfers/") &&
          rel.endsWith(".json") &&
          !rel.endsWith(`/${STARTED_TRANSFERS_FILE}`)
      )
      .map((rel) => join(home, rel));
  }
  try {
    const names = await readdir(dir);
    return names
      .filter((name) => name.endsWith(".json") && name !== STARTED_TRANSFERS_FILE)
      .map((name) => join(dir, name));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw cause;
  }
}

export type FinishStartedTransfersResult = {
  readonly finished: number;
  readonly alreadyDone: number;
  readonly failed: Array<{ transferId: string; reason: string }>;
};

async function finishStartedCreditTransfersImpl(
  env: NodeJS.ProcessEnv = process.env
): Promise<FinishStartedTransfersResult> {
  const startedIds = await loadStartedTransferIds(env);
  let finished = 0;
  let alreadyDone = 0;
  const failed: Array<{ transferId: string; reason: string }> = [];
  for (const transferId of startedIds) {
    const record = await readSavedTransfer(env, transferId);
    if (!record) continue;
    if (record.state === "done") {
      await removeStartedTransfer(env, transferId);
      alreadyDone += 1;
      continue;
    }
    try {
      const result = await finishSavedTransfer(env, record);
      if (result.alreadyExisted) alreadyDone += 1;
      else finished += 1;
    } catch (cause) {
      failed.push({
        transferId: record.transferId,
        reason: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  return { finished, alreadyDone, failed };
}

export function finishStartedCreditTransfersEffect(
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<FinishStartedTransfersResult, Error> {
  return Effect.tryPromise({
    try: () => finishStartedCreditTransfersImpl(env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link finishStartedCreditTransfersEffect} for Effect callers. */
export async function finishStartedCreditTransfers(
  env: NodeJS.ProcessEnv = process.env
): Promise<FinishStartedTransfersResult> {
  return Effect.runPromise(finishStartedCreditTransfersEffect(env));
}

export function transferCreditsEffect(
  input: {
    fromTenantId: string;
    toTenantId: string;
    amountCents: number;
    idempotencyKey?: string;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<CreditTransferResult, Error> {
  return Effect.tryPromise({
    try: () => transferCreditsImpl(input, env),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link transferCreditsEffect} for Effect callers. */
export async function transferCredits(
  input: {
    fromTenantId: string;
    toTenantId: string;
    amountCents: number;
    idempotencyKey?: string;
    correlationId?: string;
    note?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<CreditTransferResult> {
  return Effect.runPromise(transferCreditsEffect(input, env));
}

export class LedgerError extends Data.TaggedError("LedgerError")<{
  readonly reason: string;
  readonly cause?: unknown;
}> {}

type AppendCreditEntryInput = Parameters<typeof appendCreditEntry>[0];
type HoldCreditsInput = Parameters<typeof holdCredits>[0];
type CaptureHoldInput = Parameters<typeof captureHold>[0];
type ReleaseHoldInput = Parameters<typeof releaseHold>[0];
type SettleTopupInput = Parameters<typeof settleTopupByPaymentIntent>[0];
type TransferCreditsInput = Parameters<typeof transferCredits>[0];

/** Effect surface over the prepaid credit ledger (authoritative balances + holds). */
export class CreditsLedgerService extends Context.Service<
  CreditsLedgerService,
  {
    readonly getAccount: (tenantId: string) => Effect.Effect<CreditAccount, LedgerError>;
    readonly getHistory: (tenantId: string) => Effect.Effect<CreditAccount, LedgerError>;
    readonly appendEntry: (
      input: AppendCreditEntryInput
    ) => Effect.Effect<CreditLedgerEntry, LedgerError>;
    readonly hold: (input: HoldCreditsInput) => Effect.Effect<HoldResult, LedgerError>;
    readonly capture: (input: CaptureHoldInput) => Effect.Effect<CaptureResult, LedgerError>;
    readonly release: (input: ReleaseHoldInput) => Effect.Effect<ReleaseResult, LedgerError>;
    readonly settleTopup: (
      input: SettleTopupInput
    ) => Effect.Effect<{ entry: CreditLedgerEntry; alreadySettled: boolean }, LedgerError>;
    readonly transfer: (
      input: TransferCreditsInput
    ) => Effect.Effect<CreditTransferResult, LedgerError>;
    readonly reset: () => Effect.Effect<void, LedgerError>;
  }
>()("clawql/CreditsLedgerService") {}

export function creditsLedgerLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<CreditsLedgerService> {
  const run = <A>(reason: string, task: () => Promise<A>) =>
    Effect.tryPromise({
      try: task,
      catch: (cause) =>
        cause instanceof LedgerError
          ? cause
          : new LedgerError({ reason: cause instanceof Error ? cause.message : reason, cause }),
    });

  return Layer.succeed(
    CreditsLedgerService,
    CreditsLedgerService.of({
      getAccount: (tenantId) =>
        run("Failed to load credit account", () => getCreditAccount(tenantId, env)),
      getHistory: (tenantId) =>
        run("Failed to load credit history", () => getCreditHistory(tenantId, env)),
      appendEntry: (input) =>
        run("Failed to append credit entry", () => appendCreditEntry(input, env)),
      hold: (input) => run("Failed to hold credits", () => holdCredits(input, env)),
      capture: (input) => run("Failed to capture hold", () => captureHold(input, env)),
      release: (input) => run("Failed to release hold", () => releaseHold(input, env)),
      settleTopup: (input) =>
        run("Failed to settle top-up", () => settleTopupByPaymentIntent(input, env)),
      transfer: (input) => run("Failed to transfer credits", () => transferCredits(input, env)),
      reset: () => run("Failed to reset ledger", () => resetCreditsLedgerForTests(env)),
    })
  );
}
