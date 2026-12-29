/**
 * Audit 6.02 / X1–X3 / Y3: outbound payment HITL approvals are operator-recorded
 * one-shots with file locking, TTL expiry, and quote-bound parking.
 */

import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { Effect } from "effect";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";

/** Quote snapshot parked when HITL is required (audit Y3). */
export type OutboundPendingQuote = {
  readonly quoteDigest: string;
  readonly amount: string;
  readonly asset: string;
  readonly payee: string;
  readonly resourceUrl: string;
  readonly network?: string;
  readonly tenantId: string;
  readonly parkedAt: string;
  readonly expiresAt: string;
};

export type OutboundOperatorApproval = {
  readonly id: string;
  readonly quoteDigest: string;
  readonly principal: string;
  readonly tenantId: string;
  readonly approvedAt: string;
  /** ISO expiry; consume refuses after this. */
  readonly expiresAt: string;
  /** Bound quote shown to the operator at approve time (audit Y3). */
  readonly quote: OutboundPendingQuote;
  readonly consumedAt?: string;
};

function approvalsPath(home: string): string {
  return join(home, "Payments", "outbound-operator-approvals.json");
}

function pendingQuotesPath(home: string): string {
  return join(home, "Payments", "outbound-pending-quotes.json");
}

/** `home` decides where the store is, so the state helper must use the same home. */
function stateEnv(input: { home: string; env?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  return { ...(input.env ?? process.env), CLAWQL_HOME: input.home };
}

type StoreFile = { approvals: OutboundOperatorApproval[] };
type PendingStore = { quotes: OutboundPendingQuote[] };

function parseStore(parsed: Record<string, unknown> | null, path: string): StoreFile {
  if (!parsed) return { approvals: [] };
  if (!Array.isArray(parsed.approvals)) {
    throw new Error(`corrupt outbound approvals store (expected approvals array): ${path}`);
  }
  return { approvals: [...(parsed.approvals as StoreFile["approvals"])] };
}

function parsePending(parsed: Record<string, unknown> | null, path: string): PendingStore {
  if (!parsed) return { quotes: [] };
  if (!Array.isArray(parsed.quotes)) {
    throw new Error(`corrupt outbound pending quotes store (expected quotes array): ${path}`);
  }
  return { quotes: [...(parsed.quotes as PendingStore["quotes"])] };
}

/** Default TTL 15 minutes; override with CLAWQL_OUTBOUND_APPROVAL_TTL_SEC. */
export function outboundApprovalTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_OUTBOUND_APPROVAL_TTL_SEC?.trim();
  const n = raw ? Number.parseInt(raw, 10) : 900;
  if (!Number.isFinite(n) || n < 60) return 900;
  return Math.min(n, 86_400);
}

export type ParkOutboundQuoteInput = {
  home: string;
  quoteDigest: string;
  amount: string;
  asset: string;
  payee: string;
  resourceUrl: string;
  network?: string;
  tenantId: string;
  env?: NodeJS.ProcessEnv;
};

/** Park quote details when HITL is required so operators are not approving blind (Y3). */
export function parkOutboundPendingQuoteEffect(
  input: ParkOutboundQuoteInput
): Effect.Effect<OutboundPendingQuote, Error> {
  return Effect.tryPromise({
    try: async () => {
      const quoteDigest = input.quoteDigest.trim();
      if (!quoteDigest) throw new Error("quoteDigest required");
      const env = stateEnv(input);
      const ttlSec = outboundApprovalTtlSec(env);
      const now = Date.now();
      const row: OutboundPendingQuote = {
        quoteDigest,
        amount: input.amount.trim(),
        asset: input.asset.trim(),
        payee: input.payee.trim(),
        resourceUrl: input.resourceUrl.trim(),
        network: input.network?.trim() || undefined,
        tenantId: input.tenantId.trim() || "default",
        parkedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      };
      const path = pendingQuotesPath(input.home);
      await updateJsonObject(
        path,
        (current) => {
          const store = parsePending(current, path);
          const nowMs = Date.now();
          store.quotes = store.quotes.filter(
            (q) => q.quoteDigest !== quoteDigest && Date.parse(q.expiresAt) > nowMs
          );
          store.quotes.push(row);
          return store as unknown as Record<string, unknown>;
        },
        env
      );
      return row;
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
}

export async function parkOutboundPendingQuote(
  input: ParkOutboundQuoteInput
): Promise<OutboundPendingQuote> {
  return Effect.runPromise(parkOutboundPendingQuoteEffect(input));
}

export function getOutboundPendingQuoteEffect(input: {
  home: string;
  quoteDigest: string;
  tenantId?: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): Effect.Effect<OutboundPendingQuote | null, Error> {
  return Effect.tryPromise({
    try: async () => {
      const nowMs = input.nowMs ?? Date.now();
      const path = pendingQuotesPath(input.home);
      const store = parsePending(await readJsonObjectFile(path, stateEnv(input)), path);
      const row = store.quotes.find((q) => q.quoteDigest === input.quoteDigest.trim());
      if (!row) return null;
      if (Date.parse(row.expiresAt) <= nowMs) return null;
      if (input.tenantId !== undefined && row.tenantId !== (input.tenantId.trim() || "default")) {
        return null;
      }
      return row;
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
}

export async function getOutboundPendingQuote(input: {
  home: string;
  quoteDigest: string;
  tenantId?: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<OutboundPendingQuote | null> {
  return Effect.runPromise(getOutboundPendingQuoteEffect(input));
}

export function recordOutboundOperatorApprovalEffect(input: {
  home: string;
  quoteDigest: string;
  principal: string;
  tenantId: string;
  env?: NodeJS.ProcessEnv;
}): Effect.Effect<OutboundOperatorApproval, Error> {
  return Effect.tryPromise({
    try: async () => {
      const principal = input.principal.trim();
      if (!principal) throw new Error("operator principal required");
      const quoteDigest = input.quoteDigest.trim();
      if (!quoteDigest) throw new Error("quoteDigest required");
      const env = stateEnv(input);
      const ttlSec = outboundApprovalTtlSec(env);
      const now = Date.now();
      const tenantId = input.tenantId.trim() || "default";

      // Atomically claim and remove the parked quote first so two concurrent approvals cannot both win.
      const qPath = pendingQuotesPath(input.home);
      let quote!: OutboundPendingQuote;
      await updateJsonObject(
        qPath,
        (current) => {
          const pending = parsePending(current, qPath);
          const found = pending.quotes.find((q) => q.quoteDigest === quoteDigest);
          if (!found) {
            throw new Error(
              "no parked quote for this digest — wait for a payment that requires HITL first (audit Y3)"
            );
          }
          if (Date.parse(found.expiresAt) <= now) {
            throw new Error("parked quote expired — re-run the payment to park a fresh quote");
          }
          if (found.tenantId !== tenantId) {
            throw new Error("parked quote tenant does not match operator tenant");
          }
          quote = found;
          pending.quotes = pending.quotes.filter((q) => q.quoteDigest !== quoteDigest);
          return pending as unknown as Record<string, unknown>;
        },
        env
      );

      const approval: OutboundOperatorApproval = {
        id: `x402apr_${randomBytes(12).toString("hex")}`,
        quoteDigest,
        principal,
        tenantId,
        approvedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlSec * 1000).toISOString(),
        quote,
      };
      const aPath = approvalsPath(input.home);
      await updateJsonObject(
        aPath,
        (current) => {
          const store = parseStore(current, aPath);
          store.approvals.push(approval);
          return store as unknown as Record<string, unknown>;
        },
        env
      );
      return approval;
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
}

export async function recordOutboundOperatorApproval(input: {
  home: string;
  quoteDigest: string;
  principal: string;
  tenantId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<OutboundOperatorApproval> {
  return Effect.runPromise(recordOutboundOperatorApprovalEffect(input));
}

/**
 * Consume a one-shot approval under an exclusive lock / Postgres row lock.
 * Returns null when missing, already consumed, expired, or digest/tenant mismatch.
 */
export function consumeOutboundOperatorApprovalEffect(input: {
  home: string;
  approvalId: string;
  quoteDigest: string;
  tenantId: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): Effect.Effect<OutboundOperatorApproval | null, Error> {
  return Effect.tryPromise({
    try: async () => {
      const nowMs = input.nowMs ?? Date.now();
      const env = stateEnv(input);
      const aPath = approvalsPath(input.home);
      let result: OutboundOperatorApproval | null = null;
      await updateJsonObject(
        aPath,
        (current) => {
          result = null;
          const store = parseStore(current, aPath);
          const idx = store.approvals.findIndex((a) => a.id === input.approvalId);
          if (idx < 0) return store as unknown as Record<string, unknown>;
          const row = store.approvals[idx]!;
          if (row.consumedAt) return store as unknown as Record<string, unknown>;
          if (row.quoteDigest !== input.quoteDigest) {
            return store as unknown as Record<string, unknown>;
          }
          if (row.tenantId !== (input.tenantId.trim() || "default")) {
            return store as unknown as Record<string, unknown>;
          }
          if (Date.parse(row.expiresAt) <= nowMs) {
            return store as unknown as Record<string, unknown>;
          }
          if (row.quote && row.quote.quoteDigest !== input.quoteDigest) {
            return store as unknown as Record<string, unknown>;
          }
          const consumed: OutboundOperatorApproval = {
            ...row,
            consumedAt: new Date(nowMs).toISOString(),
          };
          store.approvals[idx] = consumed;
          result = consumed;
          return store as unknown as Record<string, unknown>;
        },
        env
      );
      return result;
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
}

export async function consumeOutboundOperatorApproval(input: {
  home: string;
  approvalId: string;
  quoteDigest: string;
  tenantId: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<OutboundOperatorApproval | null> {
  return Effect.runPromise(consumeOutboundOperatorApprovalEffect(input));
}

/** Stable digest helper for tests / CLI. */
export function hashApprovalMaterial(parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex");
}
