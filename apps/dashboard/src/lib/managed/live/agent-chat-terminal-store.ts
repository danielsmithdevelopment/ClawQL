/**
 * Encrypted, Postgres-allowlisted per-session metadata + incremental numbered
 * output chunk store for hosted T42 terminals.
 *
 * - Metadata row: `Dashboard/agent-chat-terminals/<sessionId>.json`
 *   Holds lightweight approval/session state, encrypted `cwd`, and a bounded
 *   `chunkIndex` of retained chunk sequence numbers.
 * - Output chunk rows: `Dashboard/agent-chat-terminal-chunks/<sessionId>/<ptyId>_<seq>.json`
 *   Each incoming `terminal.output` writes ONLY its own small encrypted chunk
 *   and updates lightweight metadata (never rewriting the whole 256 KiB buffer).
 *   `pty_read(afterSeq)` reads and decrypts ONLY chunks with `seq > afterSeq`.
 */
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS,
  redactRunnerControlSecrets,
  type TerminalSnapshotResult,
} from "clawql-agents";
import {
  CONNECTION_SECRETS_ENC_PREFIX,
  agentSessionOrgAad,
  decryptConnectionSecret,
  deleteJsonObjectFile,
  deletePostgresJsonObjectsByPrefix,
  encryptConnectionSecret,
  isSafeAgentSessionId,
  listPostgresJsonObjectsByPaths,
  listPostgresJsonObjectsByPrefix,
  orgIdFromStatePath,
  readJsonObjectFile,
  relativeStatePath,
  resolveStateHome,
  shouldUsePostgresJsonState,
  stateSystemDatabaseUrl,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_TERMINAL_STATE_KIND = "agent-chat-terminal";
export const AGENT_CHAT_TERMINAL_CHUNK_KIND = "agent-chat-terminal-chunk";
export const AGENT_CHAT_TERMINAL_CLEANUP_KIND = "agent-chat-terminal-cleanup";
export const MAX_HOSTED_TERMINAL_CHUNKS = 512;
/** Orphan cleanup markers for a live (non-deleted) thread are removed after 5 minutes. */
export const HOSTED_TERMINAL_CLEANUP_ORPHAN_TTL_MS = 5 * 60_000;

const TERMINAL_CLEANUP_INDEX_PREFIX = "Dashboard/agent-chat-terminal-cleanup-index/";

let failNextDeleteAttemptsForTests = 0;
let beforeTerminalOutputWriteHookForTests: (() => Promise<void>) | null = null;

/** Test helper: force the next `count` calls to `deleteHostedTerminalDataEffect` to fail. */
export function failNextHostedTerminalDeleteForTests(count = 1): void {
  failNextDeleteAttemptsForTests = Math.max(0, Math.floor(count));
}

/**
 * Test helper: inject an async hook AFTER the pre-write tombstone check and
 * BEFORE writing the chunk/metadata, to deterministically simulate a concurrent
 * `delete_session` completing while an output write is already in flight.
 */
export function setBeforeTerminalOutputWriteHookForTests(hook: (() => Promise<void>) | null): void {
  beforeTerminalOutputWriteHookForTests = hook;
}

export type HostedTerminalApprovalRecord = {
  readonly state: "allow-once" | "reject-once";
  readonly actorUserId: string;
  readonly expiresAt: string;
};

export type HostedTerminalChunkIndexEntry = {
  readonly seq: number;
  readonly chars: number;
};

export type HostedTerminalChunk = {
  readonly seq: number;
  readonly data: string;
};

export type HostedTerminalRecord = {
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly approval: HostedTerminalApprovalRecord | null;
  readonly openedByUserId: string | null;
  readonly open: boolean;
  readonly ptyId: string | null;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
  readonly seq: number;
  readonly chunkIndex: readonly HostedTerminalChunkIndexEntry[];
  readonly closedReason: string | null;
  readonly exitCode: number | null;
  readonly lastActivityAt: string;
  readonly updatedAt: string;
};

type EncryptedTerminalMetaPayload = {
  readonly cwd: string;
};

type StoredTerminalMetaRow = {
  readonly version: 2;
  readonly kind: typeof AGENT_CHAT_TERMINAL_STATE_KIND;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly approval: HostedTerminalApprovalRecord | null;
  readonly openedByUserId: string | null;
  readonly open: boolean;
  readonly ptyId: string | null;
  readonly cols: number;
  readonly rows: number;
  readonly alive: boolean;
  readonly seq: number;
  readonly chunkIndex: readonly HostedTerminalChunkIndexEntry[];
  readonly closedReason: string | null;
  readonly exitCode: number | null;
  readonly lastActivityAt: string;
  readonly updatedAt: string;
  readonly encryptedState: string;
};

type StoredTerminalChunkRow = {
  readonly version: 1;
  readonly kind: typeof AGENT_CHAT_TERMINAL_CHUNK_KIND;
  readonly sessionId: string;
  readonly ptyId: string;
  readonly seq: number;
  readonly at: string;
  readonly encryptedData: string;
};

function terminalMetaAad(
  orgId: string | null | undefined,
  sessionId: string
): { readonly orgId: string; readonly accountId: string } {
  return {
    orgId: agentSessionOrgAad(orgId),
    accountId: `agent-chat-terminal:${sessionId}`,
  };
}

function terminalChunkAad(
  orgId: string | null | undefined,
  sessionId: string,
  ptyId: string,
  seq: number
): { readonly orgId: string; readonly accountId: string } {
  return {
    orgId: agentSessionOrgAad(orgId),
    accountId: `agent-chat-terminal-chunk:${sessionId}:${ptyId}:${seq}`,
  };
}

function assertSafeSessionId(sessionId: string): string {
  const id = sessionId.trim();
  if (!id || !isSafeAgentSessionId(id)) {
    throw new Error(`Invalid terminal session id: ${id || "(empty)"}`);
  }
  return id;
}

function assertSafePtyId(ptyId: string): string {
  const id = ptyId.trim();
  if (!id || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    throw new Error(`Invalid terminal pty id: ${id || "(empty)"}`);
  }
  return id;
}

function assertSafeChunkSeq(seq: number): number {
  const n = Math.floor(seq);
  if (!Number.isFinite(n) || n < 1) {
    throw new Error(`Invalid terminal chunk seq: ${seq}`);
  }
  return n;
}

function terminalPathEffect(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const sessionId = yield* Effect.try({
      try: () => assertSafeSessionId(input.sessionId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-terminals", `${sessionId}.json`],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });
}

function terminalChunksDirPathEffect(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const sessionId = yield* Effect.try({
      try: () => assertSafeSessionId(input.sessionId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-terminal-chunks", sessionId],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });
}

function terminalCleanupDirPathEffect(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> {
  return resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-chat-terminal-cleanup"],
    env: input.env,
  }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
}

function terminalCleanupPathEffect(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const sessionId = yield* Effect.try({
      try: () => assertSafeSessionId(input.sessionId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-terminal-cleanup", `${sessionId}.json`],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });
}

function terminalCleanupIndexPath(sessionId: string, env: NodeJS.ProcessEnv): string {
  return join(
    resolveStateHome(env),
    "Dashboard",
    "agent-chat-terminal-cleanup-index",
    `${assertSafeSessionId(sessionId)}.json`
  );
}

function shouldUseSharedCleanupIndex(sessionId: string, env: NodeJS.ProcessEnv): boolean {
  if (!stateSystemDatabaseUrl(env)) return false;
  return shouldUsePostgresJsonState(terminalCleanupIndexPath(sessionId, env), env);
}

export type PendingTerminalCleanupMarker = {
  readonly version: 1;
  readonly kind: typeof AGENT_CHAT_TERMINAL_CLEANUP_KIND;
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string | null;
  readonly deletedAt: string;
};

function parseCleanupMarker(
  raw: Record<string, unknown> | null
): PendingTerminalCleanupMarker | null {
  if (!raw || raw.kind !== AGENT_CHAT_TERMINAL_CLEANUP_KIND) return null;
  if (typeof raw.orgId !== "string" || !raw.orgId.trim()) return null;
  if (typeof raw.sessionId !== "string" || !raw.sessionId.trim()) return null;
  return {
    version: 1,
    kind: AGENT_CHAT_TERMINAL_CLEANUP_KIND,
    orgId: raw.orgId.trim(),
    sessionId: raw.sessionId.trim(),
    runnerId: typeof raw.runnerId === "string" && raw.runnerId.trim() ? raw.runnerId.trim() : null,
    deletedAt: typeof raw.deletedAt === "string" ? raw.deletedAt : new Date(0).toISOString(),
  };
}

/**
 * Persist a durable deletion tombstone + pending-cleanup marker BEFORE deleting
 * terminal chunks/state. Removed ONLY AFTER `deleteHostedTerminalDataEffect` succeeds.
 */
export const markHostedTerminalCleanupPendingEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<PendingTerminalCleanupMarker, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const orgId = input.orgId.trim();
    const path: string = yield* terminalCleanupPathEffect({ orgId, sessionId, env });
    const marker: PendingTerminalCleanupMarker = {
      version: 1,
      kind: AGENT_CHAT_TERMINAL_CLEANUP_KIND,
      orgId,
      sessionId,
      runnerId: input.runnerId?.trim() || null,
      deletedAt: (input.now ?? new Date()).toISOString(),
    };
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, marker, { env }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (shouldUseSharedCleanupIndex(sessionId, env)) {
      const idxPath = terminalCleanupIndexPath(sessionId, env);
      yield* Effect.tryPromise({
        try: () => writeJsonObjectFileAtomic(idxPath, marker, { env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
    return marker;
  });

/** Remove the pending-cleanup marker once chunk + state deletion succeeded. */
export const clearHostedTerminalCleanupPendingEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path: string = yield* terminalCleanupPathEffect({ orgId: input.orgId, sessionId, env });
    const removed: boolean = yield* Effect.tryPromise({
      try: () => deleteJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (shouldUseSharedCleanupIndex(sessionId, env)) {
      const idxPath = terminalCleanupIndexPath(sessionId, env);
      yield* Effect.tryPromise({
        try: () => deleteJsonObjectFile(idxPath, env),
        catch: () => false,
      }).pipe(Effect.orElseSucceed(() => false));
    }
    return removed;
  });

/**
 * True when the thread itself is marked `deletedAt` in the session journal (or
 * no longer exists in the journal while a cleanup marker is present).
 *
 * When a cleanup marker exists but the thread still exists and is NOT marked
 * deleted (e.g. saving `deletedAt` failed after writing the marker), the marker
 * is ignored so the live thread never drops new terminal output.
 */
export const isHostedTerminalDeletedEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const { getAgentChatSessionEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/agent-session-journal")
    );
    const loaded = yield* getAgentChatSessionEffect({
      id: sessionId,
      orgId: input.orgId,
      env,
      includeDeleted: true,
    }).pipe(
      Effect.map((session) => ({ ok: true as const, session })),
      Effect.catch(() => Effect.succeed({ ok: false as const, session: null }))
    );
    if (!loaded.ok) {
      return false;
    }
    if (loaded.session) {
      return Boolean(loaded.session.deletedAt);
    }
    const markerPath = yield* terminalCleanupPathEffect({
      orgId: input.orgId,
      sessionId,
      env,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!markerPath) return false;
    const marker = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(markerPath, env),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    return Boolean(marker && marker.kind === AGENT_CHAT_TERMINAL_CLEANUP_KIND);
  });

function terminalChunkPathEffect(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ptyId: string;
  readonly seq: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const sessionId = yield* Effect.try({
      try: () => assertSafeSessionId(input.sessionId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const ptyId = yield* Effect.try({
      try: () => assertSafePtyId(input.ptyId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const seq = yield* Effect.try({
      try: () => assertSafeChunkSeq(input.seq),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-terminal-chunks", sessionId, `${ptyId}_${seq}.json`],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });
}

function parseApproval(raw: unknown): HostedTerminalApprovalRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.state !== "allow-once" && row.state !== "reject-once") return null;
  if (typeof row.actorUserId !== "string" || !row.actorUserId.trim()) return null;
  if (typeof row.expiresAt !== "string" || !row.expiresAt.trim()) return null;
  return {
    state: row.state,
    actorUserId: row.actorUserId,
    expiresAt: row.expiresAt,
  };
}

function parseChunkIndex(raw: unknown): HostedTerminalChunkIndexEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: HostedTerminalChunkIndexEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (
      typeof row.seq === "number" &&
      Number.isFinite(row.seq) &&
      row.seq >= 1 &&
      typeof row.chars === "number" &&
      Number.isFinite(row.chars) &&
      row.chars >= 0
    ) {
      out.push({ seq: Math.floor(row.seq), chars: Math.floor(row.chars) });
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function pruneChunkIndex(entries: readonly HostedTerminalChunkIndexEntry[]): {
  readonly kept: HostedTerminalChunkIndexEntry[];
  readonly dropped: HostedTerminalChunkIndexEntry[];
} {
  const kept = [...entries].sort((a, b) => a.seq - b.seq);
  const dropped: HostedTerminalChunkIndexEntry[] = [];
  let totalChars = kept.reduce((sum, item) => sum + item.chars, 0);
  while (
    kept.length > 1 &&
    (totalChars > RUNNER_TERMINAL_SCROLLBACK_MAX_CHARS || kept.length > MAX_HOSTED_TERMINAL_CHUNKS)
  ) {
    const oldest = kept.shift()!;
    totalChars -= oldest.chars;
    dropped.push(oldest);
  }
  return { kept, dropped };
}

function decryptMetaPayload(
  raw: Record<string, unknown>,
  orgId: string,
  sessionId: string,
  env: NodeJS.ProcessEnv
): EncryptedTerminalMetaPayload {
  const encrypted = raw.encryptedState;
  if (typeof encrypted !== "string" || !encrypted.startsWith(CONNECTION_SECRETS_ENC_PREFIX)) {
    return { cwd: "" };
  }
  const plain = decryptConnectionSecret(encrypted, env, terminalMetaAad(orgId, sessionId));
  const parsed = JSON.parse(plain) as Partial<EncryptedTerminalMetaPayload>;
  return {
    cwd: typeof parsed?.cwd === "string" ? parsed.cwd : "",
  };
}

function decodeStoredMetaRow(
  raw: Record<string, unknown> | null,
  orgId: string,
  sessionId: string,
  env: NodeJS.ProcessEnv
): HostedTerminalRecord | null {
  if (!raw || raw.kind !== AGENT_CHAT_TERMINAL_STATE_KIND) return null;
  const payload = decryptMetaPayload(raw, orgId, sessionId, env);
  const nowIso = new Date().toISOString();
  return {
    sessionId,
    runnerId: typeof raw.runnerId === "string" ? raw.runnerId : "",
    ownerUserId: typeof raw.ownerUserId === "string" ? raw.ownerUserId : "",
    approval: parseApproval(raw.approval),
    openedByUserId: typeof raw.openedByUserId === "string" ? raw.openedByUserId : null,
    open: raw.open === true,
    ptyId: typeof raw.ptyId === "string" ? raw.ptyId : null,
    cwd: payload.cwd,
    cols: typeof raw.cols === "number" && Number.isFinite(raw.cols) ? raw.cols : 80,
    rows: typeof raw.rows === "number" && Number.isFinite(raw.rows) ? raw.rows : 24,
    alive: raw.alive === true,
    seq: typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : 0,
    chunkIndex: parseChunkIndex(raw.chunkIndex),
    closedReason: typeof raw.closedReason === "string" ? raw.closedReason : null,
    exitCode:
      typeof raw.exitCode === "number" && Number.isFinite(raw.exitCode) ? raw.exitCode : null,
    lastActivityAt: typeof raw.lastActivityAt === "string" ? raw.lastActivityAt : nowIso,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
  };
}

function encodeStoredMetaRow(
  record: HostedTerminalRecord,
  orgId: string,
  env: NodeJS.ProcessEnv
): StoredTerminalMetaRow {
  const secret: EncryptedTerminalMetaPayload = { cwd: record.cwd };
  const encryptedState = encryptConnectionSecret(
    JSON.stringify(secret),
    env,
    terminalMetaAad(orgId, record.sessionId)
  );
  return {
    version: 2,
    kind: AGENT_CHAT_TERMINAL_STATE_KIND,
    sessionId: record.sessionId,
    runnerId: record.runnerId,
    ownerUserId: record.ownerUserId,
    approval: record.approval,
    openedByUserId: record.openedByUserId,
    open: record.open,
    ptyId: record.ptyId,
    cols: record.cols,
    rows: record.rows,
    alive: record.alive,
    seq: record.seq,
    chunkIndex: record.chunkIndex,
    closedReason: record.closedReason,
    exitCode: record.exitCode,
    lastActivityAt: record.lastActivityAt,
    updatedAt: record.updatedAt,
    encryptedState,
  };
}

function emptyRecord(input: {
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly nowIso: string;
}): HostedTerminalRecord {
  return {
    sessionId: input.sessionId,
    runnerId: input.runnerId,
    ownerUserId: input.ownerUserId,
    approval: null,
    openedByUserId: null,
    open: false,
    ptyId: null,
    cwd: "",
    cols: 80,
    rows: 24,
    alive: false,
    seq: 0,
    chunkIndex: [],
    closedReason: null,
    exitCode: null,
    lastActivityAt: input.nowIso,
    updatedAt: input.nowIso,
  };
}

const writeEncryptedChunkEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ptyId: string;
  readonly seq: number;
  readonly data: string;
  readonly at: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const scrubbed = redactRunnerControlSecrets(input.data);
    const chunkPath = yield* terminalChunkPathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      ptyId: input.ptyId,
      seq: input.seq,
      env: input.env,
    });
    const encryptedData = yield* Effect.try({
      try: () =>
        encryptConnectionSecret(
          scrubbed,
          input.env,
          terminalChunkAad(input.orgId, input.sessionId, input.ptyId, input.seq)
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const row: StoredTerminalChunkRow = {
      version: 1,
      kind: AGENT_CHAT_TERMINAL_CHUNK_KIND,
      sessionId: input.sessionId,
      ptyId: input.ptyId,
      seq: input.seq,
      at: input.at,
      encryptedData,
    };
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(chunkPath, row, { env: input.env }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return scrubbed.length;
  });

const deleteChunkFilesBestEffortEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ptyId: string;
  readonly seqs: readonly number[];
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    for (const seq of input.seqs) {
      const path = yield* terminalChunkPathEffect({
        orgId: input.orgId,
        sessionId: input.sessionId,
        ptyId: input.ptyId,
        seq,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => null));
      if (!path) continue;
      yield* Effect.tryPromise({
        try: () => deleteJsonObjectFile(path, input.env),
        catch: () => false,
      }).pipe(Effect.orElseSucceed(() => false));
    }
  });

export const readHostedTerminalStateEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* terminalPathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* Effect.try({
      try: () => decodeStoredMetaRow(raw, input.orgId, input.sessionId.trim(), env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Read ONLY encrypted output chunks with `seq > afterSeq` for a hosted terminal.
 * When `afterSeq >= record.seq`, zero chunk rows are read or decrypted.
 */
export const readHostedTerminalChunksAfterEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly afterSeq?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly record: HostedTerminalRecord;
    readonly chunks: readonly HostedTerminalChunk[];
    readonly latestSeq: number;
  } | null,
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const record = yield* readHostedTerminalStateEffect({
      orgId: input.orgId,
      sessionId,
      env,
    });
    if (!record) return null;
    const afterSeq =
      typeof input.afterSeq === "number" && Number.isFinite(input.afterSeq) && input.afterSeq > 0
        ? Math.floor(input.afterSeq)
        : 0;
    if (!record.ptyId) {
      return { record, chunks: [], latestSeq: record.seq };
    }
    const wanted = record.chunkIndex.filter((entry) => entry.seq > afterSeq);
    if (wanted.length === 0) {
      return { record, chunks: [], latestSeq: record.seq };
    }
    const ptyId = record.ptyId;
    const chunksDir: string = yield* terminalChunksDirPathEffect({
      orgId: input.orgId,
      sessionId,
      env,
    });
    const probePath = join(chunksDir, `${ptyId}_1.json`);
    const chunks: HostedTerminalChunk[] = [];
    if (shouldUsePostgresJsonState(probePath, env)) {
      // Fetch ONLY the exact chunk paths with seq > afterSeq in ONE Postgres primary-key query.
      const home = resolveStateHome(env);
      const stateOrgId = orgIdFromStatePath(probePath, home);
      const relChunksDir = relativeStatePath(chunksDir, home);
      const neededPaths = wanted.map((entry) => `${relChunksDir}/${ptyId}_${entry.seq}.json`);
      const rows = yield* Effect.tryPromise({
        try: () => listPostgresJsonObjectsByPaths({ orgId: stateOrgId, paths: neededPaths, env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const matching = rows
        .map((row) => row.body)
        .filter(
          (
            raw
          ): raw is Record<string, unknown> & {
            readonly seq: number;
            readonly encryptedData: string;
          } =>
            raw.kind === AGENT_CHAT_TERMINAL_CHUNK_KIND &&
            raw.ptyId === ptyId &&
            typeof raw.seq === "number" &&
            Number.isFinite(raw.seq) &&
            raw.seq > afterSeq &&
            typeof raw.encryptedData === "string" &&
            raw.encryptedData.startsWith(CONNECTION_SECRETS_ENC_PREFIX)
        )
        .sort((a, b) => a.seq - b.seq);
      for (const raw of matching) {
        const seq = Math.floor(raw.seq);
        const data: string = yield* Effect.try({
          try: () =>
            decryptConnectionSecret(
              raw.encryptedData,
              env,
              terminalChunkAad(input.orgId, sessionId, ptyId, seq)
            ),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        chunks.push({ seq, data });
      }
    } else {
      for (const entry of wanted) {
        const chunkPath: string = yield* terminalChunkPathEffect({
          orgId: input.orgId,
          sessionId,
          ptyId,
          seq: entry.seq,
          env,
        });
        const raw: Record<string, unknown> | null = yield* Effect.tryPromise({
          try: () => readJsonObjectFile(chunkPath, env),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        if (
          !raw ||
          raw.kind !== AGENT_CHAT_TERMINAL_CHUNK_KIND ||
          raw.ptyId !== ptyId ||
          typeof raw.encryptedData !== "string" ||
          !raw.encryptedData.startsWith(CONNECTION_SECRETS_ENC_PREFIX)
        ) {
          continue;
        }
        const encryptedData = raw.encryptedData;
        const data: string = yield* Effect.try({
          try: () =>
            decryptConnectionSecret(
              encryptedData,
              env,
              terminalChunkAad(input.orgId, sessionId, ptyId, entry.seq)
            ),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        chunks.push({ seq: entry.seq, data });
      }
    }
    const latestSeq = chunks.reduce((max, item) => Math.max(max, item.seq), record.seq);
    return { record, chunks, latestSeq };
  });

export const saveHostedTerminalApprovalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly actorUserId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly expiresAt: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    let result: HostedTerminalRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current =
              decodeStoredMetaRow(raw, input.orgId, sessionId, env) ??
              emptyRecord({
                sessionId,
                runnerId: input.runnerId,
                ownerUserId: input.ownerUserId,
                nowIso,
              });
            const rejected = input.decision === "reject-once";
            const next: HostedTerminalRecord = {
              ...current,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              approval: {
                state: input.decision,
                actorUserId: input.actorUserId,
                expiresAt: input.expiresAt,
              },
              ...(rejected
                ? {
                    open: false,
                    alive: false,
                    openedByUserId: null,
                    closedReason: "Terminal rejected.",
                  }
                : {}),
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredMetaRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return result!;
  });

export const recordHostedTerminalOpenEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly snapshot: TerminalSnapshotResult;
  /** Consume the pending `"allow-once"` approval upon opening a new terminal. */
  readonly consumeApproval?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    if (yield* isHostedTerminalDeletedEffect({ orgId: input.orgId, sessionId, env })) {
      return null;
    }
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    const existingBefore = yield* readHostedTerminalStateEffect({
      orgId: input.orgId,
      sessionId,
      env,
    }).pipe(Effect.orElseSucceed(() => null));

    const samePtyBefore = existingBefore?.ptyId === input.snapshot.ptyId;
    const needsSnapshotChunk =
      input.snapshot.scrollback.length > 0 &&
      (!samePtyBefore || (existingBefore?.seq ?? 0) < input.snapshot.seq);
    let snapshotChunkEntry: HostedTerminalChunkIndexEntry | null = null;
    if (needsSnapshotChunk) {
      const chunkSeq = Math.max(1, Math.floor(input.snapshot.seq || 1));
      const chars = yield* writeEncryptedChunkEffect({
        orgId: input.orgId,
        sessionId,
        ptyId: input.snapshot.ptyId,
        seq: chunkSeq,
        data: input.snapshot.scrollback,
        at: nowIso,
        env,
      });
      snapshotChunkEntry = { seq: chunkSeq, chars };
    }

    let result: HostedTerminalRecord | null = null;
    const pruneHolder: {
      stale: { readonly ptyId: string; readonly seqs: readonly number[] } | null;
    } = { stale: null };
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            pruneHolder.stale = null;
            const current =
              decodeStoredMetaRow(raw, input.orgId, sessionId, env) ??
              emptyRecord({
                sessionId,
                runnerId: input.runnerId,
                ownerUserId: input.ownerUserId,
                nowIso,
              });
            const samePty = current.ptyId === input.snapshot.ptyId;
            if (!samePty && current.ptyId && current.chunkIndex.length > 0) {
              pruneHolder.stale = {
                ptyId: current.ptyId,
                seqs: current.chunkIndex.map((entry) => entry.seq),
              };
            }
            const keepStreamed = samePty && current.seq >= input.snapshot.seq;
            const alreadyClosedThisPty = samePty && !current.alive && current.closedReason !== null;
            let nextChunkIndex: HostedTerminalChunkIndexEntry[];
            if (samePty) {
              nextChunkIndex = [...current.chunkIndex];
              if (
                snapshotChunkEntry &&
                !nextChunkIndex.some((entry) => entry.seq === snapshotChunkEntry!.seq)
              ) {
                nextChunkIndex.push(snapshotChunkEntry);
                nextChunkIndex.sort((a, b) => a.seq - b.seq);
              }
            } else {
              nextChunkIndex = snapshotChunkEntry ? [snapshotChunkEntry] : [];
            }
            const nextSeq = Math.max(
              keepStreamed ? current.seq : input.snapshot.seq,
              snapshotChunkEntry?.seq ?? 0
            );
            const nextAlive = alreadyClosedThisPty ? false : input.snapshot.alive;
            const next: HostedTerminalRecord = {
              ...current,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              approval: input.consumeApproval === true ? null : current.approval,
              openedByUserId: nextAlive ? input.ownerUserId : null,
              open: nextAlive,
              ptyId: input.snapshot.ptyId,
              cwd: input.snapshot.cwd,
              cols: input.snapshot.cols,
              rows: input.snapshot.rows,
              alive: nextAlive,
              seq: nextSeq,
              chunkIndex: nextChunkIndex,
              closedReason: alreadyClosedThisPty ? current.closedReason : null,
              exitCode: alreadyClosedThisPty ? current.exitCode : null,
              lastActivityAt: nowIso,
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredMetaRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (pruneHolder.stale) {
      yield* deleteChunkFilesBestEffortEffect({
        orgId: input.orgId,
        sessionId,
        ptyId: pruneHolder.stale.ptyId,
        seqs: pruneHolder.stale.seqs,
        env,
      });
    }
    if (yield* isHostedTerminalDeletedEffect({ orgId: input.orgId, sessionId, env })) {
      yield* deleteHostedTerminalDataEffect({ orgId: input.orgId, sessionId, env }).pipe(
        Effect.orElseSucceed(() => ({ deletedMeta: false, deletedChunks: 0 }))
      );
      return null;
    }
    return result!;
  });

export const recordHostedTerminalResizeEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ptyId: string;
  readonly cols: number;
  readonly rows: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    let result: HostedTerminalRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current = decodeStoredMetaRow(raw, input.orgId, sessionId, env);
            if (!current) return raw ?? {};
            const next: HostedTerminalRecord = {
              ...current,
              ptyId: current.ptyId ?? input.ptyId,
              cols: input.cols,
              rows: input.rows,
              lastActivityAt: nowIso,
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredMetaRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return result;
  });

export const touchHostedTerminalActivityEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current = decodeStoredMetaRow(raw, input.orgId, sessionId, env);
            if (!current) return raw ?? {};
            const next: HostedTerminalRecord = {
              ...current,
              lastActivityAt: nowIso,
              updatedAt: nowIso,
            };
            return encodeStoredMetaRow(next, input.orgId, env);
          },
          env
        ).then(() => undefined),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Persist one incoming `terminal.output` chunk without rewriting prior chunks,
 * update the lightweight metadata index, and prune chunks past the 256 KiB cap.
 *
 * Checks the thread-deleted tombstone BOTH before and after writing so an
 * in-flight write racing with `delete_session` immediately removes anything it
 * wrote and never leaves orphaned chunks or state.
 */
export const appendHostedTerminalOutputEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly ptyId: string;
  readonly data: string;
  readonly seq: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    if (yield* isHostedTerminalDeletedEffect({ orgId: input.orgId, sessionId, env })) {
      return null;
    }
    if (beforeTerminalOutputWriteHookForTests) {
      const hook = beforeTerminalOutputWriteHookForTests;
      beforeTerminalOutputWriteHookForTests = null;
      yield* Effect.tryPromise({
        try: () => hook(),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
    const seq = yield* Effect.try({
      try: () => assertSafeChunkSeq(input.seq),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const nowIso = (input.now ?? new Date()).toISOString();

    const chars = yield* writeEncryptedChunkEffect({
      orgId: input.orgId,
      sessionId,
      ptyId: input.ptyId,
      seq,
      data: input.data,
      at: nowIso,
      env,
    });

    let result: HostedTerminalRecord | null = null;
    let prunedSeqs: number[] = [];
    const replacedHolder: {
      oldPty: { readonly ptyId: string; readonly seqs: readonly number[] } | null;
    } = { oldPty: null };
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            prunedSeqs = [];
            replacedHolder.oldPty = null;
            const current =
              decodeStoredMetaRow(raw, input.orgId, sessionId, env) ??
              emptyRecord({
                sessionId,
                runnerId: input.runnerId,
                ownerUserId: input.ownerUserId,
                nowIso,
              });
            const samePty = current.ptyId === input.ptyId;
            if (samePty && seq <= current.seq) {
              result = current;
              return raw ?? encodeStoredMetaRow(current, input.orgId, env);
            }
            if (!samePty && current.ptyId && current.chunkIndex.length > 0) {
              replacedHolder.oldPty = {
                ptyId: current.ptyId,
                seqs: current.chunkIndex.map((entry) => entry.seq),
              };
            }
            const baseIndex = samePty ? current.chunkIndex : [];
            const { kept, dropped } = pruneChunkIndex([...baseIndex, { seq, chars }]);
            prunedSeqs = dropped.map((entry) => entry.seq);
            const nextAlive = samePty ? (current.closedReason ? current.alive : true) : true;
            const next: HostedTerminalRecord = {
              ...current,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              open: samePty ? current.open || current.alive : true,
              alive: nextAlive,
              openedByUserId: current.openedByUserId ?? (nextAlive ? input.ownerUserId : null),
              ptyId: input.ptyId,
              seq,
              chunkIndex: kept,
              updatedAt: nowIso,
            };
            result = next;
            return encodeStoredMetaRow(next, input.orgId, env);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    if (prunedSeqs.length > 0) {
      yield* deleteChunkFilesBestEffortEffect({
        orgId: input.orgId,
        sessionId,
        ptyId: input.ptyId,
        seqs: prunedSeqs,
        env,
      });
    }
    if (replacedHolder.oldPty) {
      yield* deleteChunkFilesBestEffortEffect({
        orgId: input.orgId,
        sessionId,
        ptyId: replacedHolder.oldPty.ptyId,
        seqs: replacedHolder.oldPty.seqs,
        env,
      });
    }
    // Post-write check: if thread was deleted while this append was in flight, clean up immediately!
    if (yield* isHostedTerminalDeletedEffect({ orgId: input.orgId, sessionId, env })) {
      yield* deleteHostedTerminalDataEffect({ orgId: input.orgId, sessionId, env }).pipe(
        Effect.orElseSucceed(() => ({ deletedMeta: false, deletedChunks: 0 }))
      );
      return null;
    }
    return result!;
  });

let terminalSaves = 0;
let terminalSavesIdle: Promise<void> = Promise.resolve();
let releaseTerminalSaves = () => {};

function beginHostedTerminalSave(): void {
  if (terminalSaves === 0) {
    terminalSavesIdle = new Promise((resolve) => {
      releaseTerminalSaves = resolve;
    });
  }
  terminalSaves += 1;
}

function endHostedTerminalSave(): void {
  terminalSaves -= 1;
  if (terminalSaves === 0) releaseTerminalSaves();
}

/** Resolves when every terminal save that has started has finished. */
export async function waitForHostedTerminalSaves(): Promise<void> {
  while (terminalSaves > 0) await terminalSavesIdle;
}

export const recordHostedTerminalClosedEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ptyId?: string | null;
  readonly reason: string | null;
  readonly exitCode?: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedTerminalRecord | null, Error> =>
  Effect.suspend(() => {
    beginHostedTerminalSave();
    return Effect.gen(function* () {
      const started = input.env ?? process.env;
      const sessionId = input.sessionId.trim();
      const path = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env: started });
      const existing = yield* Effect.tryPromise({
        try: () => readJsonObjectFile(path, started),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (!existing) return null;
      // Tests set this so a close can land while the save is still waiting.
      const delayMs = Number(process.env.CLAWQL_TEST_DELAY_TERMINAL_SAVE_MS ?? "");
      if (Number.isFinite(delayMs) && delayMs > 0) {
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, delayMs)));
      }
      const env = input.env ?? process.env;
      const nowIso = (input.now ?? new Date()).toISOString();
      const scrubbedReason = input.reason ? redactRunnerControlSecrets(input.reason) : null;
      let result: HostedTerminalRecord | null = null;
      yield* Effect.tryPromise({
        try: () =>
          updateJsonObject(
            path,
            (raw) => {
              const current = decodeStoredMetaRow(raw, input.orgId, sessionId, env);
              if (!current) return raw ?? {};
              if (input.ptyId && current.ptyId && current.ptyId !== input.ptyId) {
                result = current;
                return raw ?? encodeStoredMetaRow(current, input.orgId, env);
              }
              const next: HostedTerminalRecord = {
                ...current,
                open: false,
                alive: false,
                openedByUserId: null,
                closedReason: scrubbedReason ?? current.closedReason ?? "Terminal closed.",
                exitCode: input.exitCode ?? current.exitCode,
                updatedAt: nowIso,
              };
              result = next;
              return encodeStoredMetaRow(next, input.orgId, env);
            },
            env
          ),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return result;
    }).pipe(Effect.ensuring(Effect.sync(() => endHostedTerminalSave())));
  });

/**
 * Delete ALL hosted terminal data for a thread: every encrypted output chunk
 * under `Dashboard/agent-chat-terminal-chunks/<sessionId>/` (single prefix
 * delete in Postgres, directory cleanup on disk) AND the metadata row at
 * `Dashboard/agent-chat-terminals/<sessionId>.json`.
 */
export const deleteHostedTerminalDataEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly deletedMeta: boolean; readonly deletedChunks: number }, Error> =>
  Effect.gen(function* () {
    if (failNextDeleteAttemptsForTests > 0) {
      failNextDeleteAttemptsForTests -= 1;
      return yield* Effect.fail(new Error("Simulated terminal cleanup failure"));
    }
    const env = input.env ?? process.env;
    const sessionId = input.sessionId.trim();
    const metaPath: string = yield* terminalPathEffect({ orgId: input.orgId, sessionId, env });
    const chunksDir: string = yield* terminalChunksDirPathEffect({
      orgId: input.orgId,
      sessionId,
      env,
    });
    const probePath = join(chunksDir, "probe.json");

    let deletedChunks = 0;
    if (shouldUsePostgresJsonState(probePath, env)) {
      const home = resolveStateHome(env);
      const stateOrgId = orgIdFromStatePath(probePath, home);
      const prefix = `${relativeStatePath(chunksDir, home)}/`;
      deletedChunks = yield* Effect.tryPromise({
        try: () =>
          deletePostgresJsonObjectsByPrefix({
            orgId: stateOrgId,
            pathPrefix: prefix,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    } else {
      deletedChunks = yield* Effect.tryPromise({
        try: async () => {
          let count = 0;
          try {
            const entries = await readdir(chunksDir);
            count = entries.filter((name) => name.endsWith(".json")).length;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
            throw err;
          }
          await rm(chunksDir, { recursive: true, force: true });
          return count;
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const deletedMeta: boolean = yield* Effect.tryPromise({
      try: () => deleteJsonObjectFile(metaPath, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { deletedMeta, deletedChunks };
  });

async function listLocalCleanupMarkersInDir(
  dirPath: string,
  env: NodeJS.ProcessEnv
): Promise<PendingTerminalCleanupMarker[]> {
  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const rows: PendingTerminalCleanupMarker[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await readJsonObjectFile(join(dirPath, name), env);
      const parsed = parseCleanupMarker(raw);
      if (parsed) rows.push(parsed);
    } catch {
      continue;
    }
  }
  return rows;
}

/**
 * Retry any pending terminal deletions whose cleanup marker is still present.
 *
 * - If the thread IS marked deleted (or no longer exists in the journal):
 *   deletes terminal chunks + state and removes the marker only on success.
 * - If the thread still exists and is NOT marked deleted: NEVER deletes that
 *   thread's terminal output; removes the stale orphan marker once it is at
 *   least 5 minutes old (`HOSTED_TERMINAL_CLEANUP_ORPHAN_TTL_MS`).
 */
export const sweepPendingTerminalCleanupsEffect = (input?: {
  readonly orgId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const nowMs = (input?.now ?? new Date()).getTime();
    const filterOrg = input?.orgId?.trim() || null;
    const pending: PendingTerminalCleanupMarker[] = [];

    if (filterOrg) {
      const dirPath: string = yield* terminalCleanupDirPathEffect({ orgId: filterOrg, env });
      const probePath = join(dirPath, "probe.json");
      if (shouldUsePostgresJsonState(probePath, env)) {
        const home = resolveStateHome(env);
        const stateOrgId = orgIdFromStatePath(probePath, home);
        const prefix = `${relativeStatePath(dirPath, home)}/`;
        const rows = yield* Effect.tryPromise({
          try: () =>
            listPostgresJsonObjectsByPrefix({ orgId: stateOrgId, pathPrefix: prefix, env }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        for (const row of rows) {
          const parsed = parseCleanupMarker(row.body);
          if (parsed) pending.push(parsed);
        }
      } else {
        const localRows = yield* Effect.tryPromise({
          try: () => listLocalCleanupMarkersInDir(dirPath, env),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        pending.push(...localRows);
      }
    } else if (stateSystemDatabaseUrl(env) && shouldUseSharedCleanupIndex("acs_probe", env)) {
      const rows = yield* Effect.tryPromise({
        try: () =>
          listPostgresJsonObjectsByPrefix({
            orgId: null,
            pathPrefix: TERMINAL_CLEANUP_INDEX_PREFIX,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      for (const row of rows) {
        const parsed = parseCleanupMarker(row.body);
        if (parsed) pending.push(parsed);
      }
    } else {
      const home = resolveStateHome(env);
      const localDirs: string[] = [join(home, "Dashboard", "agent-chat-terminal-cleanup")];
      const orgDirs = yield* Effect.tryPromise({
        try: async () => {
          try {
            const entries = await readdir(join(home, "orgs"));
            return entries.map((org) =>
              join(home, "orgs", org, "Dashboard", "agent-chat-terminal-cleanup")
            );
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [] as string[];
            throw err;
          }
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      localDirs.push(...orgDirs);
      for (const dir of localDirs) {
        const localRows = yield* Effect.tryPromise({
          try: () => listLocalCleanupMarkersInDir(dir, env),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        pending.push(...localRows);
      }
    }

    const { getAgentChatSessionEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/agent-session-journal")
    );

    let cleaned = 0;
    for (const marker of pending) {
      const loaded = yield* getAgentChatSessionEffect({
        id: marker.sessionId,
        orgId: marker.orgId,
        env,
        includeDeleted: true,
      }).pipe(
        Effect.map((session) => ({ ok: true as const, session })),
        Effect.catch(() => Effect.succeed({ ok: false as const, session: null }))
      );
      if (!loaded.ok) {
        continue;
      }
      if (loaded.session && !loaded.session.deletedAt) {
        // Thread is still alive — never delete its terminal output. Remove stale orphan markers after 5 min.
        const markerMs = Date.parse(marker.deletedAt);
        if (
          !Number.isFinite(markerMs) ||
          nowMs - markerMs >= HOSTED_TERMINAL_CLEANUP_ORPHAN_TTL_MS
        ) {
          yield* clearHostedTerminalCleanupPendingEffect({
            orgId: marker.orgId,
            sessionId: marker.sessionId,
            env,
          }).pipe(Effect.orElseSucceed(() => false));
        }
        continue;
      }
      const deleted = yield* deleteHostedTerminalDataEffect({
        orgId: marker.orgId,
        sessionId: marker.sessionId,
        env,
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false))
      );
      if (!deleted) {
        // Keep marker in place so the next sweep retries cleanup.
        continue;
      }
      yield* clearHostedTerminalCleanupPendingEffect({
        orgId: marker.orgId,
        sessionId: marker.sessionId,
        env,
      }).pipe(Effect.orElseSucceed(() => false));
      cleaned += 1;
    }
    return cleaned;
  });

/**
 * Mark all hosted terminal records bound to `runnerId` as closed (e.g. when a
 * computer is revoked/disconnected). Uses the session journal index so it works
 * identically in Postgres and local file mode.
 */
export const closeHostedTerminalsForRunnerEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly reason: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const { listAgentChatSessionsEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/agent-session-journal")
    );
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env: input.env,
      includeArchived: true,
    });
    let closed = 0;
    for (const session of sessions) {
      if (session.runnerId !== input.runnerId) continue;
      const updated = yield* recordHostedTerminalClosedEffect({
        orgId: input.orgId,
        sessionId: session.id,
        reason: input.reason,
        env: input.env,
        now: input.now,
      }).pipe(Effect.orElseSucceed(() => null));
      if (updated) closed += 1;
    }
    return closed;
  });
