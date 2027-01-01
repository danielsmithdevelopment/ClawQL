/**
 * Persist parked execute calls.
 *
 * Backends: postgres (managed multi-node), sqlite (single-node shared file),
 * file (legacy JSON+lockfile). See pending-store-backend.ts.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { withWxFileLock, type McpRequestContext } from "clawql-core";
import { resolveClawqlHome } from "../spec/custom-sources-store.js";
import { pendingStoreBackend } from "./pending-store-backend.js";
import { answerRepeatedCall, type RepeatedCall } from "./repeated-call.js";
import {
  changeOncePostgresEffect,
  deletePendingPostgresEffect,
  holdOncePostgresEffect,
  listPendingPostgresIdsEffect,
  readPendingPostgresEffect,
  tryClaimOutcomeUnknownRedrivePostgresEffect,
  tryConsumeApprovedPostgresEffect,
  updatePendingPostgresStatusEffect,
  writePendingPostgresEffect,
} from "./pending-execution-postgres.js";
import {
  deletePendingSqliteEffect,
  listPendingSqliteIdsEffect,
  listSameCallSqliteEffect,
  readPendingSqliteEffect,
  tryClaimOutcomeUnknownRedriveSqliteEffect,
  tryConsumeApprovedSqliteEffect,
  updatePendingSqliteStatusEffect,
  writePendingSqliteEffect,
  type TryConsumeApprovedInput as SqliteConsumeInput,
} from "./pending-execution-sqlite.js";
import {
  blocksSession,
  claimOutcomeUnknownRedrive,
  type ChangeOnceInput,
  type PendingExecutionRecord,
  type PendingExecutionStatus,
} from "./pending-execution-types.js";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const ID_PREFIX = "pex_";
const LOCK_TIMEOUT_MS = 5_000;
/** A decision holds the lock while its audit entry is saved, which may take 10 seconds. */
const DECISION_LOCK_TIMEOUT_MS = 15_000;

export type TryConsumeApprovedInput = SqliteConsumeInput;

export function getPendingExecutionsDir(home = resolveClawqlHome()): string {
  return join(home, "pending-executions");
}

export function assertSafeExecutionId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed.startsWith(ID_PREFIX)) {
    throw new Error(`Invalid executionId: must start with ${ID_PREFIX}`);
  }
  if (!/^pex_[a-zA-Z0-9_-]{8,128}$/.test(trimmed)) {
    throw new Error("Invalid executionId format");
  }
  return trimmed;
}

export const newExecutionIdEffect = (): Effect.Effect<string> =>
  Effect.sync(() => `${ID_PREFIX}${randomBytes(16).toString("hex")}`);

function recordPath(executionId: string, home: string): string {
  const id = assertSafeExecutionId(executionId);
  return join(getPendingExecutionsDir(home), `${id}.json`);
}

function isRecord(v: unknown): v is PendingExecutionRecord {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    o.version === 1 &&
    typeof o.executionId === "string" &&
    typeof o.operationId === "string" &&
    typeof o.argsHash === "string" &&
    typeof o.status === "string" &&
    o.args !== null &&
    typeof o.args === "object" &&
    !Array.isArray(o.args) &&
    o.risk !== null &&
    typeof o.risk === "object"
  );
}

function normalizeRecord(raw: PendingExecutionRecord): PendingExecutionRecord {
  return {
    ...raw,
    where: raw.where ?? null,
    consumedAt: raw.consumedAt ?? null,
    consumedBy: raw.consumedBy ?? null,
    idempotencyCapable: raw.idempotencyCapable ?? false,
    redriveClaimedAt: raw.redriveClaimedAt ?? null,
    redriveClaimedBy: raw.redriveClaimedBy ?? null,
  };
}

async function withPendingFileLock<A>(path: string, fn: () => Promise<A>): Promise<A> {
  return withWxFileLock(path, fn, {
    timeoutMs: LOCK_TIMEOUT_MS,
    label: `pending execution ${path}`,
  });
}

const readFilePending = (
  executionId: string,
  home: string
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.tryPromise({
    try: async () => {
      const path = recordPath(executionId, home);
      try {
        const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
        return isRecord(raw) ? normalizeRecord(raw) : null;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw e;
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

const writeFilePending = (
  record: PendingExecutionRecord,
  home: string
): Effect.Effect<string, Error> =>
  Effect.tryPromise({
    try: async () => {
      const dir = getPendingExecutionsDir(home);
      await mkdir(dir, { recursive: true, mode: DIR_MODE });
      const path = recordPath(record.executionId, home);
      const normalized = normalizeRecord(record);
      await writeFile(path, `${JSON.stringify(normalized, null, 2)}\n`, {
        encoding: "utf8",
        mode: FILE_MODE,
      });
      await chmod(path, FILE_MODE);
      return path;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

function fileUpdateStatus(
  executionId: string,
  patch: {
    readonly status: PendingExecutionStatus;
    readonly approvedAt?: string | null;
    readonly completedAt?: string | null;
    readonly lastError?: string | null;
    readonly consumedAt?: string | null;
    readonly consumedBy?: string | null;
  },
  home: string
): Effect.Effect<PendingExecutionRecord, Error> {
  return Effect.gen(function* () {
    const existing = yield* readFilePending(executionId, home);
    if (!existing) {
      return yield* Effect.fail(new Error(`Unknown executionId: ${executionId}`));
    }
    const next: PendingExecutionRecord = {
      ...existing,
      status: patch.status,
      approvedAt: patch.approvedAt !== undefined ? patch.approvedAt : existing.approvedAt,
      completedAt: patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
      lastError: patch.lastError !== undefined ? patch.lastError : existing.lastError,
      consumedAt: patch.consumedAt !== undefined ? patch.consumedAt : existing.consumedAt,
      consumedBy: patch.consumedBy !== undefined ? patch.consumedBy : existing.consumedBy,
    };
    yield* writeFilePending(next, home);
    return next;
  });
}

function fileTryConsume(
  executionId: string,
  input: TryConsumeApprovedInput,
  home: string
): Effect.Effect<PendingExecutionRecord | null, Error> {
  return Effect.tryPromise({
    try: async () => {
      const path = recordPath(executionId, home);
      return withPendingFileLock(path, async () => {
        let raw: unknown;
        try {
          raw = JSON.parse(await readFile(path, "utf8")) as unknown;
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
          throw e;
        }
        if (!isRecord(raw)) return null;
        const existing = normalizeRecord(raw);
        const nowMs = input.nowMs ?? Date.now();
        const expiresMs = Date.parse(existing.expiresAt);
        if (
          existing.status !== "approved" ||
          existing.argsHash !== input.argsHash ||
          !Number.isFinite(expiresMs) ||
          expiresMs <= nowMs
        ) {
          return null;
        }
        const consumedAt = new Date(nowMs).toISOString();
        const next: PendingExecutionRecord = {
          ...existing,
          status: "outcome_unknown",
          consumedAt,
          consumedBy: input.consumedBy?.trim() || `pid:${process.pid}`,
          lastError: null,
        };
        await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, {
          encoding: "utf8",
          mode: FILE_MODE,
        });
        await chmod(path, FILE_MODE);
        return next;
      });
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

export const readPendingExecutionEffect = (
  executionId: string,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> => {
  const backend = pendingStoreBackend();
  if (backend === "postgres") {
    return readPendingPostgresEffect(executionId, process.env, { home, orgId, context });
  }
  if (backend === "sqlite") return readPendingSqliteEffect(executionId, home, orgId, context);
  return readFilePending(executionId, home);
};

export const writePendingExecutionEffect = (
  record: PendingExecutionRecord,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<string, Error> => {
  const normalized = normalizeRecord(record);
  const backend = pendingStoreBackend();
  if (backend === "postgres") {
    return writePendingPostgresEffect(normalized, process.env, { home, orgId, context });
  }
  if (backend === "sqlite") return writePendingSqliteEffect(normalized, home, orgId, context);
  return writeFilePending(normalized, home);
};

export const updatePendingStatusEffect = (
  executionId: string,
  patch: {
    readonly status: PendingExecutionStatus;
    readonly approvedAt?: string | null;
    readonly completedAt?: string | null;
    readonly lastError?: string | null;
    readonly consumedAt?: string | null;
    readonly consumedBy?: string | null;
  },
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord, Error> => {
  const backend = pendingStoreBackend();
  if (backend === "postgres") {
    return updatePendingPostgresStatusEffect(executionId, patch, process.env, {
      home,
      orgId,
      context,
    });
  }
  if (backend === "sqlite") {
    return updatePendingSqliteStatusEffect(executionId, patch, home, orgId, context);
  }
  return fileUpdateStatus(executionId, patch, home);
};

/** SQLite and file stores are used by one machine, so a lock file gives the same guarantee. */
const changeOnceUnderLock = (
  executionId: string,
  input: ChangeOnceInput,
  home: string,
  orgId: string | undefined,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  Effect.tryPromise({
    try: () =>
      withWxFileLock(
        recordPath(executionId, home),
        async () => {
          const { from } = input;
          const existing = await Effect.runPromise(
            readPendingExecutionEffect(executionId, home, orgId, context)
          );
          const expired = Date.parse(existing?.expiresAt ?? "") <= Date.now();
          if (
            existing?.status !== from.status ||
            existing.argsHash !== input.argsHash ||
            (from.expired !== undefined && expired !== from.expired) ||
            (from.blocking && !blocksSession(existing))
          ) {
            return null;
          }
          await input.beforeCommit?.();
          const next: PendingExecutionRecord = { ...existing, ...input.patch };
          await Effect.runPromise(writePendingExecutionEffect(next, home, orgId, context));
          return next;
        },
        { timeoutMs: DECISION_LOCK_TIMEOUT_MS, label: `decision ${executionId}` }
      ),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Change a held call once. Null means that something else changed it first. */
export const changeOnceEffect = (
  executionId: string,
  input: ChangeOnceInput,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> =>
  pendingStoreBackend() === "postgres"
    ? changeOncePostgresEffect(executionId, input, process.env, { home, orgId, context })
    : changeOnceUnderLock(executionId, input, home, orgId, context);

const listSameCallEffect = (
  argsHash: string,
  home: string,
  orgId: string | undefined,
  context?: McpRequestContext
): Effect.Effect<readonly PendingExecutionRecord[], Error> =>
  pendingStoreBackend() === "sqlite"
    ? listSameCallSqliteEffect(argsHash, home, orgId, context)
    : Effect.gen(function* () {
        const ids = yield* listPendingExecutionIdsEffect(home, orgId, context);
        const records = yield* Effect.forEach(ids, (id) => readFilePending(id, home));
        return records.flatMap((record) =>
          record?.argsHash === argsHash && (record.orgId ?? "") === (orgId ?? "") ? [record] : []
        );
      });

const holdOnceUnderLock = (
  record: PendingExecutionRecord,
  home: string,
  orgId: string | undefined,
  context?: McpRequestContext
): Effect.Effect<RepeatedCall, Error> =>
  Effect.tryPromise({
    try: () => {
      const session = record.requester?.scope;
      const key = createHash("sha256")
        .update(JSON.stringify([orgId ?? "", session, record.argsHash]))
        .digest("hex");
      return withWxFileLock(
        join(getPendingExecutionsDir(home), `hold-${key.slice(0, 32)}`),
        () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const same = yield* listSameCallEffect(record.argsHash, home, orgId, context);
              const answer = answerRepeatedCall(
                same.filter((earlier) => earlier.requester?.scope === session),
                Date.now()
              );
              if (answer.kind === "new")
                yield* writePendingExecutionEffect(record, home, orgId, context);
              if (answer.kind === "ended") {
                const reportedAt = new Date().toISOString();
                yield* writePendingExecutionEffect(
                  { ...answer.record, reportedAt },
                  home,
                  orgId,
                  context
                );
              }
              return answer;
            })
          ),
        { timeoutMs: DECISION_LOCK_TIMEOUT_MS, label: "hold a call" }
      );
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Save a new held call, unless an earlier one from the same session answers it. */
export const holdOnceEffect = (
  record: PendingExecutionRecord,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<RepeatedCall, Error> =>
  pendingStoreBackend() === "postgres"
    ? holdOncePostgresEffect(record, process.env, { home, orgId, context })
    : holdOnceUnderLock(record, home, orgId, context);

/**
 * Atomic consume in the shared store.
 * Postgres/SQLite: one UPDATE…WHERE. File: lockfile CAS (single-process).
 */
export const tryConsumeApprovedEffect = (
  executionId: string,
  input: TryConsumeApprovedInput,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> => {
  const backend = pendingStoreBackend();
  if (backend === "postgres") {
    return tryConsumeApprovedPostgresEffect(executionId, input, process.env, {
      home,
      orgId,
      context,
    });
  }
  if (backend === "sqlite") {
    return tryConsumeApprovedSqliteEffect(executionId, input, home, orgId, context);
  }
  return fileTryConsume(executionId, input, home);
};

export const listPendingExecutionIdsEffect = (
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<readonly string[], Error> => {
  const backend = pendingStoreBackend();
  if (backend === "postgres") {
    return listPendingPostgresIdsEffect(process.env, { home, orgId, context });
  }
  if (backend === "sqlite") return listPendingSqliteIdsEffect(home, orgId, context);
  return Effect.tryPromise({
    try: async () => {
      const dir = getPendingExecutionsDir(home);
      try {
        const names = await readdir(dir);
        return names
          .filter((n) => n.startsWith(ID_PREFIX) && n.endsWith(".json"))
          .map((n) => n.slice(0, -".json".length));
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw e;
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
};

export const deletePendingExecutionEffect = (
  executionId: string,
  home = resolveClawqlHome(),
  orgId?: string
): Effect.Effect<void, Error> => {
  const backend = pendingStoreBackend();
  if (backend === "postgres") {
    return deletePendingPostgresEffect(executionId, process.env, { home, orgId });
  }
  if (backend === "sqlite") return deletePendingSqliteEffect(executionId, home, orgId);
  return Effect.tryPromise({
    try: async () => {
      try {
        await unlink(recordPath(executionId, home));
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return;
        throw e;
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
};

export function pendingTtlHours(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_PENDING_EXECUTION_TTL_HOURS?.trim();
  const n = raw ? Number(raw) : 24;
  if (!Number.isFinite(n) || n <= 0) return 24;
  return Math.min(n, 24 * 30);
}

export {
  CONSUME_SQL,
  pendingSqlitePath,
  resetPendingSqliteCacheForTests,
} from "./pending-execution-sqlite.js";
export {
  POSTGRES_CONSUME_SQL,
  pendingDatabaseUrl,
  resetPendingPostgresPoolForTests,
  setPendingPostgresPoolForTests,
  type PendingPgPool,
  type PendingPgPoolClient,
} from "./pending-execution-postgres.js";
export { pendingStoreBackend, requiresSharedPendingPostgres } from "./pending-store-backend.js";

/**
 * Compare-and-set claim for keyed outcome_unknown redrive (audit 2.18).
 * Returns the claimed record, or null if another redrive already claimed it.
 * SQLite/Postgres claim under a write lock; file uses the lockfile CAS.
 */
export const tryClaimOutcomeUnknownRedriveEffect = (
  executionId: string,
  claimedBy: string,
  home = resolveClawqlHome(),
  orgId?: string,
  context?: McpRequestContext
): Effect.Effect<PendingExecutionRecord | null, Error> => {
  const backend = pendingStoreBackend();

  if (backend === "postgres") {
    return tryClaimOutcomeUnknownRedrivePostgresEffect(executionId, claimedBy, process.env, {
      home,
      orgId,
      context,
    });
  }
  if (backend === "sqlite") {
    return tryClaimOutcomeUnknownRedriveSqliteEffect(executionId, claimedBy, home, orgId, context);
  }

  return Effect.tryPromise({
    try: async () => {
      const path = recordPath(executionId, home);
      return withPendingFileLock(path, async () => {
        let raw: unknown;
        try {
          raw = JSON.parse(await readFile(path, "utf8")) as unknown;
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
          throw e;
        }
        if (!isRecord(raw)) return null;
        const next = claimOutcomeUnknownRedrive(normalizeRecord(raw), claimedBy);
        if (!next) return null;
        await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, {
          encoding: "utf8",
          mode: FILE_MODE,
        });
        await chmod(path, FILE_MODE);
        return next;
      });
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
};
