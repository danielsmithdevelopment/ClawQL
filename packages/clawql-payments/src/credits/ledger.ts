/**
 * Prepaid credit ledger: grant buckets + holds + append-only entries.
 * Authoritative balances live here. Mutations serialize via tenant ledger lock
 * (in-process default; Valkey/Redis or Postgres advisory when configured —
 * see ledger-lock.ts / PaymentsLedgerLock.tla).
 */

import { Context, Data, Effect, Layer, Result } from "effect";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readJsonObjectFile, updateJsonObject, writeJsonObjectFileAtomic } from "clawql-core";
import {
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

type StoredBalance = {
  tenantId: string;
  balanceCents: number;
  updatedAt: string;
  grants: CreditGrant[];
  holds: CreditHold[];
  historyIds: string[];
  pendingHistory: CreditLedgerEntry[];
};

let creditsCrashAfterWriteForTests: string | null = null;

/** Test helper: throw after the named write lands. */
export function crashCreditsLedgerAfterWriteForTests(point: string | null): void {
  creditsCrashAfterWriteForTests = point;
}

function crashAfterWrite(point: string): void {
  if (creditsCrashAfterWriteForTests !== point) return;
  creditsCrashAfterWriteForTests = null;
  throw new Error(`credits ledger crash after ${point}`);
}

function asStoredBalance(
  raw: Record<string, unknown> | null,
  tenantId: string
): StoredBalance | null {
  if (!raw) return null;
  return {
    tenantId,
    balanceCents: typeof raw.balanceCents === "number" ? raw.balanceCents : 0,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    grants: Array.isArray(raw.grants) ? (raw.grants as CreditGrant[]) : [],
    holds: Array.isArray(raw.holds) ? (raw.holds as CreditHold[]) : [],
    historyIds: Array.isArray(raw.historyIds)
      ? raw.historyIds.filter((id): id is string => typeof id === "string")
      : [],
    pendingHistory: Array.isArray(raw.pendingHistory)
      ? (raw.pendingHistory as CreditLedgerEntry[])
      : [],
  };
}

function balanceRecord(account: CreditAccount, previous: StoredBalance | null): StoredBalance {
  const known = new Set(previous?.historyIds ?? []);
  const pending = account.entries.filter((entry) => !known.has(entry.id));
  return {
    tenantId: account.tenantId,
    balanceCents: account.balanceCents,
    updatedAt: account.updatedAt,
    grants: account.grants,
    holds: account.holds,
    historyIds: previous?.historyIds ?? [],
    pendingHistory: pending,
  };
}

async function readLegacyAccount(
  env: NodeJS.ProcessEnv,
  tenantId: string
): Promise<CreditAccount | undefined> {
  const path = resolveCreditsLedgerPath(env);
  const file = parseLedger(await readJsonObjectFile(path), path);
  return file.accounts[tenantId];
}

async function readHistoryEntries(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  stored: StoredBalance
): Promise<CreditLedgerEntry[]> {
  const entries: CreditLedgerEntry[] = [];
  const seen = new Set<string>();
  for (const entryId of stored.historyIds) {
    const row = await readJsonObjectFile(tenantHistoryPath(env, tenantId, entryId));
    if (row && typeof row.id === "string") {
      entries.push(row as unknown as CreditLedgerEntry);
      seen.add(row.id);
    }
  }
  for (const entry of stored.pendingHistory) {
    if (!seen.has(entry.id)) entries.push(entry);
  }
  return entries;
}

async function loadTenantAccount(env: NodeJS.ProcessEnv, tenantId: string): Promise<CreditAccount> {
  const stored = asStoredBalance(
    await readJsonObjectFile(tenantBalancePath(env, tenantId)),
    tenantId
  );
  if (!stored) {
    const legacy = await readLegacyAccount(env, tenantId);
    return normalizeAccount(tenantId, legacy);
  }
  const entries = await readHistoryEntries(env, tenantId, stored);
  return normalizeAccount(tenantId, {
    tenantId,
    balanceCents: stored.balanceCents,
    updatedAt: stored.updatedAt,
    grants: stored.grants,
    holds: stored.holds,
    entries,
  });
}

async function writeHistoryRows(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  entries: readonly CreditLedgerEntry[]
): Promise<string[]> {
  const written: string[] = [];
  for (const entry of entries) {
    const path = tenantHistoryPath(env, tenantId, entry.id);
    const existing = await readJsonObjectFile(path);
    if (!existing) {
      await writeJsonObjectFileAtomic(path, { ...entry });
      crashAfterWrite("history");
    }
    written.push(entry.id);
  }
  return written;
}

async function dropLegacyTenant(env: NodeJS.ProcessEnv, tenantId: string): Promise<void> {
  const path = resolveCreditsLedgerPath(env);
  const current = await readJsonObjectFile(path);
  if (!current) return;
  await updateJsonObject(path, (raw) => {
    const file = parseLedger(raw, path);
    if (!(tenantId in file.accounts)) return file;
    const accounts = { ...file.accounts };
    delete accounts[tenantId];
    return { accounts };
  });
}

/** Copy a legacy shared account inside the first locked balance update. */
async function ensureBalanceRecord(env: NodeJS.ProcessEnv, tenantId: string): Promise<void> {
  const path = tenantBalancePath(env, tenantId);
  if (await readJsonObjectFile(path)) return;
  const legacy = await readLegacyAccount(env, tenantId);
  if (!legacy) return;
  const migrated = normalizeAccount(tenantId, legacy);
  await updateJsonObject(path, (current) => {
    if (current) return current;
    return balanceRecord(migrated, null) as unknown as Record<string, unknown>;
  });
  crashAfterWrite("balance");
  await writeHistoryRows(env, tenantId, migrated.entries);
  await updateJsonObject(path, (current) => {
    const stored = asStoredBalance(current, tenantId);
    if (!stored) return balanceRecord(migrated, null) as unknown as Record<string, unknown>;
    const historyIds = [
      ...new Set([...stored.historyIds, ...migrated.entries.map((entry) => entry.id)]),
    ];
    return {
      ...stored,
      historyIds,
      pendingHistory: stored.pendingHistory.filter((entry) => !historyIds.includes(entry.id)),
    };
  });
  await dropLegacyTenant(env, tenantId);
}

/** Re-read, change, and write one tenant through updateJsonObject. */
async function mutateTenantLedger<T>(
  env: NodeJS.ProcessEnv,
  tenantId: string,
  change: (file: LedgerFile) => Promise<T> | T
): Promise<T> {
  await ensureBalanceRecord(env, tenantId);
  const path = tenantBalancePath(env, tenantId);
  let result!: T;
  let pending: CreditLedgerEntry[] = [];
  await updateJsonObject(path, async (current) => {
    const stored = asStoredBalance(current, tenantId);
    const base = stored
      ? normalizeAccount(tenantId, {
          tenantId,
          balanceCents: stored.balanceCents,
          updatedAt: stored.updatedAt,
          grants: stored.grants,
          holds: stored.holds,
          entries: await readHistoryEntries(env, tenantId, stored),
        })
      : normalizeAccount(tenantId, undefined);
    const file: LedgerFile = { accounts: { [tenantId]: base } };
    result = await change(file);
    const next = normalizeAccount(tenantId, file.accounts[tenantId]);
    const record = balanceRecord(next, stored);
    pending = record.pendingHistory;
    return record as unknown as Record<string, unknown>;
  });
  crashAfterWrite("balance");
  if (pending.length > 0) {
    const written = await writeHistoryRows(env, tenantId, pending);
    await updateJsonObject(path, (current) => {
      const stored = asStoredBalance(current, tenantId);
      if (!stored) return current ?? {};
      const historyIds = [...new Set([...stored.historyIds, ...written])];
      return {
        ...stored,
        historyIds,
        pendingHistory: stored.pendingHistory.filter((entry) => !historyIds.includes(entry.id)),
      };
    });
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
  return loadTenantAccount(env, tenantId);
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
    mutateTenantLedger(env, input.tenantId, async (file) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const now = new Date();
      let grants = account.grants;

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
  env: NodeJS.ProcessEnv = process.env
): Promise<HoldResult> {
  return withTenantLedgerLock(input.tenantId, () =>
    mutateTenantLedger(env, input.tenantId, async (file) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const key = input.idempotencyKey.trim();
      if (!key) throw new Error("idempotencyKey required");
      if (!Number.isFinite(input.amountCents) || input.amountCents <= 0) {
        throw new Error("amountCents must be > 0");
      }

      const existing = account.holds.find((h) => h.idempotencyKey === key);
      if (existing) {
        const entry =
          account.entries.find((e) => e.idempotencyKey === key && e.kind === "hold") ??
          account.entries[account.entries.length - 1]!;
        return {
          hold: existing,
          entry,
          alreadyExisted: true,
          spendableAfterCents: account.balanceCents,
        };
      }

      const now = new Date();
      const { grants, allocations } = applyWaterfallDeduct(
        account.grants,
        Math.round(input.amountCents),
        now
      );
      const hold: CreditHold = {
        id: newId("hold"),
        idempotencyKey: key,
        amountCents: Math.round(input.amountCents),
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
        deltaCents: -hold.amountCents,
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
    mutateTenantLedger(env, input.tenantId, async (file) => {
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
        const entry =
          account.entries.find((e) => e.holdId === hold.id && e.kind === "capture") ??
          account.entries[account.entries.length - 1]!;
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
    mutateTenantLedger(env, input.tenantId, async (file) => {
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
        const entry =
          account.entries.find((e) => e.holdId === hold.id && e.kind === "release") ??
          account.entries[account.entries.length - 1]!;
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
    mutateTenantLedger(env, input.tenantId, async (file) => {
      let account = normalizeAccount(input.tenantId, file.accounts[input.tenantId]);
      const existing = account.entries.find(
        (e) => e.paymentIntentId === input.paymentIntentId && e.kind === "topup_settled"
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
  await rm(resolveCreditsBalancesDir(env), { recursive: true, force: true });
  await rm(resolveCreditsHistoryDir(env), { recursive: true, force: true });
  await rm(resolveCreditsTransfersDir(env), { recursive: true, force: true });
  await writeJsonObjectFileAtomic(resolveCreditsLedgerPath(env), { accounts: {} });
}

/** Remove one tenant so a later read cannot restore it from the shared file. */
export async function deleteCreditAccount(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const stored = asStoredBalance(
    await readJsonObjectFile(tenantBalancePath(env, tenantId)),
    tenantId
  );
  if (stored) {
    for (const entryId of [
      ...stored.historyIds,
      ...stored.pendingHistory.map((entry) => entry.id),
    ]) {
      await rm(tenantHistoryPath(env, tenantId, entryId), { force: true });
    }
  }
  await rm(tenantBalancePath(env, tenantId), { force: true });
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

/**
 * Atomic prepaid credit transfer between two tenants (P2P).
 * Locks tenants in sorted order to avoid deadlock; idempotent on `idempotencyKey`.
 */
async function transferCreditsImpl(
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
  const fromTenantId = input.fromTenantId.trim();
  const toTenantId = input.toTenantId.trim();
  if (!fromTenantId || !toTenantId) {
    throw new Error("fromTenantId and toTenantId are required");
  }
  if (fromTenantId === toTenantId) {
    throw new Error("Cannot transfer credits to the same tenant");
  }
  const amountCents = Math.round(input.amountCents);
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    throw new Error("amountCents must be > 0");
  }

  const first = fromTenantId < toTenantId ? fromTenantId : toTenantId;
  const second = fromTenantId < toTenantId ? toTenantId : fromTenantId;

  const key = input.idempotencyKey?.trim();
  const transferId = key
    ? `xfer_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`
    : newId("xfer");

  return withTenantLedgerLock(first, () =>
    withTenantLedgerLock(second, () =>
      (async () => {
        const path = transferPath(env, transferId);
        let alreadyExisted = false;
        await updateJsonObject(path, async (current) => {
          if (current && typeof current.transferId === "string") {
            alreadyExisted = current.state === "done";
            return current;
          }
          const from = await loadTenantAccount(env, fromTenantId);
          const to = await loadTenantAccount(env, toTenantId);
          const now = new Date();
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
            state: "started",
            fromEntry,
            toEntry,
            fromGrants,
            toGrants,
          };
        });
        crashAfterWrite("transfer");
        const record = await readJsonObjectFile(path);
        if (!record || typeof record.transferId !== "string") {
          throw new Error("Transfer record was not saved");
        }
        const fromEntry = record.fromEntry as CreditLedgerEntry;
        const toEntry = record.toEntry as CreditLedgerEntry;
        await mutateTenantLedger(env, fromTenantId, (file) => {
          const account = normalizeAccount(fromTenantId, file.accounts[fromTenantId]);
          if (
            account.entries.some(
              (entry) => entry.transferId === transferId && entry.kind === "transfer_out"
            )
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
        await mutateTenantLedger(env, toTenantId, (file) => {
          const account = normalizeAccount(toTenantId, file.accounts[toTenantId]);
          if (
            account.entries.some(
              (entry) => entry.transferId === transferId && entry.kind === "transfer_in"
            )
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
        await updateJsonObject(path, (current) => ({ ...(current ?? {}), state: "done" }));
        return {
          transferId,
          amountCents,
          fromTenantId,
          toTenantId,
          fromEntry,
          toEntry,
          alreadyExisted,
        };
      })()
    )
  );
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
