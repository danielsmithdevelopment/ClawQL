/**
 * Org-scoped hash-chained audit trail for the managed console.
 *
 * When `CLAWQL_STATE_DATABASE_URL` is set, entries are appended to the shared
 * Postgres `clawql_audit_chain` table (tenant RLS, append-only grants/triggers,
 * serialized per `(home, org_id)` via `pg_advisory_xact_lock`) so multiple
 * console servers produce one strictly linear hash chain.
 *
 * Without `CLAWQL_STATE_DATABASE_URL`, entries live under
 * `$CLAWQL_HOME/…/Dashboard/audit-chain.jsonl`. Records are sealed with
 * clawql-core `sealHashChainRecord` / verified with `verifyHashChain`.
 * Home and Audit UI may only show integrity verified after a real verify run.
 */
import { recordAuditChainCheckMetric, recordAuditRecordUnsavedMetric } from "clawql-api";
import {
  HASH_CHAIN_GENESIS,
  appendPostgresAuditChainRecordEffect,
  loadPostgresAuditChainRecordsEffect,
  readableErrorText,
  sealHashChainRecord,
  stateDatabaseUrl,
  verifyHashChain,
} from "clawql-core";
import { Effect, Semaphore } from "effect";
import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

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

const isSealedRecord = (value: unknown): value is ManagedAuditChainRecord => {
  if (!value || typeof value !== "object") return false;
  const parsed = value as Record<string, unknown>;
  return (
    typeof parsed.seq === "number" &&
    typeof parsed.prev_hash === "string" &&
    typeof parsed.hash === "string"
  );
};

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

export const loadManagedAuditChainRecordsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly ManagedAuditChainRecord[], Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveManagedAuditChainPathEffect(input);
    if (stateDatabaseUrl(env)) {
      const orgId = input.orgId.trim();
      const rows = yield* loadPostgresAuditChainRecordsEffect({ orgId, env }).pipe(
        Effect.mapError((cause) => new Error(cause.reason, { cause: cause.cause }))
      );
      const out: ManagedAuditChainRecord[] = [];
      for (const parsed of rows) {
        if (!isSealedRecord(parsed)) {
          return yield* Effect.fail(
            new Error(`corrupt audit-chain record (missing seal fields): ${orgId}`)
          );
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
    if (!raw.trim()) return [] as ManagedAuditChainRecord[];
    const out: ManagedAuditChainRecord[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as ManagedAuditChainRecord;
      if (!isSealedRecord(parsed)) {
        return yield* Effect.fail(
          new Error(`corrupt audit-chain line (missing seal fields): ${path}`)
        );
      }
      out.push(parsed);
    }
    return out;
  });

const findManagedAuditChainRecordByIdEffect = (input: {
  readonly path: string;
  readonly id: string;
}): Effect.Effect<ManagedAuditChainRecord | null, Error> =>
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
        const parsed = JSON.parse(trimmed) as ManagedAuditChainRecord;
        if (!isSealedRecord(parsed)) {
          throw new Error(`corrupt audit-chain line (missing seal fields): ${input.path}`);
        }
        if (parsed.id === input.id) return parsed;
      }
      return null;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/**
 * Append one sealed record. Serialized per org (in-process mutex) and re-reads
 * the last tip inside the lock before sealing so concurrent appends stay linear.
 * A retry with the same record id returns the existing row so a write that
 * finishes after a timeout cannot insert a second copy.
 * Fails closed on disk errors so callers that care about durability can surface
 * them; runtime feed appends may catch.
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
      yield* resolveManagedAuditChainPathEffect({ orgId, env });
      return yield* appendPostgresAuditChainRecordEffect<ManagedAuditChainRecord>({
        orgId,
        recordId: input.entry.id,
        retry: input.retry,
        env,
        seal: (prev) => {
          const writtenAt = new Date().toISOString();
          return sealHashChainRecord(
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
          ) as ManagedAuditChainRecord;
        },
      }).pipe(
        Effect.tapError(() => Effect.sync(() => recordAuditRecordUnsavedMetric("console"))),
        Effect.mapError((cause) => new Error(cause.reason, { cause: cause.cause }))
      );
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
        const path = yield* resolveManagedAuditChainPathEffect({
          orgId,
          env: input.env,
        });
        if (input.retry) {
          const existing = yield* findManagedAuditChainRecordByIdEffect({
            path,
            id: input.entry.id,
          });
          if (existing) return existing;
        }
        // Re-read tip inside the lock — never seal from a tip observed before waiting.
        const prev = yield* readManagedAuditChainTipEffect({ path });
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
        return sealed as ManagedAuditChainRecord;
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
          detail: readableErrorText(err, "Could not read audit chain"),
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
