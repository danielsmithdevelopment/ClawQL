/**
 * Org-scoped hash-chained audit trail for the managed console.
 *
 * Entries live under `$CLAWQL_HOME/…/Dashboard/audit-chain.jsonl` and are sealed
 * with clawql-core `sealHashChainRecord` / verified with `verifyHashChain`.
 * Home and Audit UI may only show "chain verified" after a real verify run.
 */
import { HASH_CHAIN_GENESIS, sealHashChainRecord, verifyHashChain } from "clawql-core";
import { Effect } from "effect";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type ManagedAuditChainEntryPayload = {
  readonly id: string;
  readonly orgId: string;
  readonly time: string;
  readonly actor: string;
  readonly action: string;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
};

export type ManagedAuditChainRecord = ManagedAuditChainEntryPayload & {
  readonly writtenAt: string;
  readonly seq: number;
  readonly prev_hash: string;
  readonly hash: string;
};

export type ManagedAuditChainStatus = {
  readonly status: "verified" | "failed" | "unverified";
  /** ISO timestamp of this verification attempt; null when verification did not run. */
  readonly verifiedAt: string | null;
  readonly entries: number;
  readonly latestRoot: string | null;
  readonly detail?: string;
  readonly failedAtSeq?: number;
};

const CHAIN_SEGMENTS = ["Dashboard", "audit-chain.jsonl"] as const;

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

export const loadManagedAuditChainRecordsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly ManagedAuditChainRecord[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveManagedAuditChainPathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: async () => {
        try {
          return await readFile(path, "utf8");
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return "";
          throw e;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!raw.trim()) return [] as ManagedAuditChainRecord[];
    const out: ManagedAuditChainRecord[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as ManagedAuditChainRecord;
      if (
        typeof parsed.seq !== "number" ||
        typeof parsed.prev_hash !== "string" ||
        typeof parsed.hash !== "string"
      ) {
        return yield* Effect.fail(
          new Error(`corrupt audit-chain line (missing seal fields): ${path}`)
        );
      }
      out.push(parsed);
    }
    return out;
  });

/**
 * Append one sealed record. Fails closed on disk errors so callers that care
 * about durability can surface them; runtime feed appends may catch.
 */
export const appendManagedAuditChainEntryEffect = (input: {
  readonly entry: ManagedAuditChainEntryPayload;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ManagedAuditChainRecord, Error> =>
  Effect.gen(function* () {
    const orgId = input.entry.orgId.trim();
    if (!orgId) {
      return yield* Effect.fail(new Error("orgId required to append audit chain"));
    }
    const path = yield* resolveManagedAuditChainPathEffect({
      orgId,
      env: input.env,
    });
    const existing = yield* loadManagedAuditChainRecordsEffect({
      orgId,
      env: input.env,
    });
    const prev =
      existing.length > 0 ? existing[existing.length - 1]! : { seq: 0, hash: HASH_CHAIN_GENESIS };
    const writtenAt = new Date().toISOString();
    const sealed = sealHashChainRecord(
      {
        id: input.entry.id,
        orgId,
        time: input.entry.time,
        actor: input.entry.actor,
        action: input.entry.action,
        outcome: input.entry.outcome,
        tone: input.entry.tone,
        writtenAt,
      },
      prev.seq + 1,
      prev.hash
    );
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await appendFile(path, `${JSON.stringify(sealed)}\n`, {
          encoding: "utf8",
          flag: "a",
        });
      },
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(`audit-chain append failed: ${String(cause)}`),
    });
    return sealed as ManagedAuditChainRecord;
  });

/**
 * Run a real hash-chain verification now and stamp `verifiedAt`.
 * Empty trails verify as genesis (ok) with 0 entries.
 */
export const verifyManagedAuditChainEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Override clock for tests. */
  readonly now?: () => Date;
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
    const loaded = yield* loadManagedAuditChainRecordsEffect({
      orgId,
      env: input.env,
    }).pipe(
      Effect.map((records) => ({ ok: true as const, records })),
      Effect.catch((err) =>
        Effect.succeed({
          ok: false as const,
          detail: err.message || "Could not read audit chain",
        })
      )
    );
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
      loaded.records as ReadonlyArray<ManagedAuditChainRecord & Record<string, unknown>>,
      { requireGenesis: true }
    );
    if (result.ok) {
      return {
        status: "verified" as const,
        verifiedAt,
        entries: result.records,
        latestRoot: shortRoot(result.head_hash),
      };
    }
    const issue = result.issues[0];
    return {
      status: "failed" as const,
      verifiedAt,
      entries: result.records,
      latestRoot: shortRoot(result.head_hash),
      detail: issue?.reason ?? "Hash chain verification failed",
      failedAtSeq: issue?.seq,
    };
  });

export const fixtureAuditChainUnverified = (): ManagedAuditChainStatus => ({
  status: "unverified",
  verifiedAt: null,
  entries: 0,
  latestRoot: null,
  detail: "Demo fixture entries are not a verified hash chain.",
});
