/**
 * Ephemeral live preview frame store for T42d preview browser streams.
 *
 * Security & privacy invariants (T42d step 2 + Dec 26 review item 3):
 * - NEVER writes preview frames to `clawql_state`, server disk, or the thread journal
 *   (unless the owner explicitly clicks Capture, which uses the dedicated capture path).
 * - Multi-server Postgres mode (`CLAWQL_STATE_DATABASE_URL` set): stores at most ONE
 *   AES-256-GCM encrypted row per `(home, org_id, session_id)` in the dedicated
 *   `UNLOGGED` RLS-protected table `public.clawql_preview_frames` with a strict
 *   30-second TTL (`expires_at`), deleted immediately on close/disconnect/delete.
 * - Single-server / no-Postgres mode: stores at most ONE frame per `(orgId, sessionId)`
 *   in a bounded in-memory LRU (`MAX_EPHEMERAL_PREVIEW_SESSIONS = 200`, 30s TTL).
 * - Every read verifies `(orgId, sessionId, actorUserId, runnerId)` and `expires_at > now`.
 */
import { RUNNER_PREVIEW_FRAME_MAX_BYTES, redactRunnerControlSecrets } from "clawql-agents";
import {
  agentSessionOrgAad,
  decryptConnectionSecret,
  deletePostgresPreviewFrame,
  encryptConnectionSecret,
  purgeAllExpiredPostgresPreviewFrames,
  purgeExpiredPostgresPreviewFrames,
  readPostgresPreviewFrame,
  stateDatabaseUrl,
  stateSystemDatabaseUrl,
  upsertPostgresPreviewFrame,
} from "clawql-core";
import { Effect } from "effect";

export const MAX_EPHEMERAL_PREVIEW_SESSIONS = 200;
export const EPHEMERAL_PREVIEW_FRAME_TTL_MS = 30_000;

export type EphemeralPreviewFrame = {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly previewId: string;
  readonly frameSeq: number;
  readonly mimeType: "image/jpeg";
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
  readonly title: string | null;
  readonly receivedAtMs: number;
};

type EncryptedFramePayload = {
  readonly mimeType: "image/jpeg";
  readonly dataBase64: string;
  readonly url: string | null;
  readonly title: string | null;
};

type FrameWaiter = {
  readonly resolve: (frame: EphemeralPreviewFrame | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly minFrameSeq: number;
  readonly ownerUserId: string;
  readonly runnerId?: string;
};

const frames = new Map<string, EphemeralPreviewFrame>();
const waiters = new Map<string, Set<FrameWaiter>>();

function frameKey(orgId: string, sessionId: string): string {
  return `${orgId}:${sessionId}`;
}

function previewFrameAad(
  orgId: string,
  sessionId: string,
  ownerUserId: string
): { readonly orgId: string; readonly accountId: string } {
  return {
    orgId: agentSessionOrgAad(orgId),
    accountId: `preview-frame:${sessionId}:${ownerUserId}`,
  };
}

export function shouldUsePostgresPreviewFrames(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(stateDatabaseUrl(env));
}

function isExpired(entry: EphemeralPreviewFrame, nowMs: number): boolean {
  return nowMs - entry.receivedAtMs >= EPHEMERAL_PREVIEW_FRAME_TTL_MS;
}

function pruneExpired(nowMs: number): void {
  for (const [key, entry] of frames) {
    if (isExpired(entry, nowMs)) {
      frames.delete(key);
    }
  }
}

function evictLruIfFull(): void {
  while (frames.size >= MAX_EPHEMERAL_PREVIEW_SESSIONS) {
    const oldest = frames.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    frames.delete(oldest);
  }
}

function notifyWaiters(key: string, entry: EphemeralPreviewFrame): void {
  const pending = waiters.get(key);
  if (!pending || pending.size === 0) return;
  for (const waiter of [...pending]) {
    if (
      waiter.ownerUserId === entry.ownerUserId &&
      (!waiter.runnerId || waiter.runnerId === entry.runnerId) &&
      entry.frameSeq >= waiter.minFrameSeq
    ) {
      clearTimeout(waiter.timer);
      pending.delete(waiter);
      waiter.resolve(entry);
    }
  }
  if (pending.size === 0) waiters.delete(key);
}

export function rememberEphemeralPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly previewId: string;
  readonly frameSeq: number;
  readonly mimeType: "image/jpeg";
  readonly dataBase64: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
  readonly title: string | null;
  readonly nowMs?: number;
}): boolean {
  const owner = input.ownerUserId.trim();
  if (!owner || !input.orgId.trim() || !input.sessionId.trim() || !input.runnerId.trim()) {
    return false;
  }
  const bytes = Buffer.from(input.dataBase64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > RUNNER_PREVIEW_FRAME_MAX_BYTES) {
    return false;
  }
  const now = input.nowMs ?? Date.now();
  pruneExpired(now);
  const key = frameKey(input.orgId, input.sessionId);
  if (!frames.has(key)) {
    evictLruIfFull();
  } else {
    frames.delete(key);
  }
  const entry: EphemeralPreviewFrame = {
    orgId: input.orgId,
    sessionId: input.sessionId,
    runnerId: input.runnerId,
    ownerUserId: owner,
    previewId: input.previewId,
    frameSeq: input.frameSeq,
    mimeType: "image/jpeg",
    bytes,
    sha256: input.sha256,
    width: input.width,
    height: input.height,
    url: input.url ? redactRunnerControlSecrets(input.url).slice(0, 2048) : null,
    title: input.title ? redactRunnerControlSecrets(input.title).slice(0, 200) : null,
    receivedAtMs: now,
  };
  frames.set(key, entry);
  notifyWaiters(key, entry);
  return true;
}

export function readEphemeralPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly runnerId?: string;
  readonly nowMs?: number;
}): EphemeralPreviewFrame | null {
  const actor = input.actorUserId.trim();
  if (!actor) return null;
  const key = frameKey(input.orgId, input.sessionId);
  const entry = frames.get(key);
  if (!entry) return null;
  const now = input.nowMs ?? Date.now();
  if (isExpired(entry, now)) {
    frames.delete(key);
    return null;
  }
  if (entry.orgId !== input.orgId || entry.ownerUserId !== actor) {
    return null;
  }
  if (input.runnerId && entry.runnerId !== input.runnerId) {
    return null;
  }
  frames.delete(key);
  frames.set(key, entry);
  return entry;
}

export function clearEphemeralPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
}): void {
  const key = frameKey(input.orgId, input.sessionId);
  frames.delete(key);
  const pending = waiters.get(key);
  if (pending) {
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    waiters.delete(key);
  }
}

/**
 * Store the newest live preview frame.
 * - With Postgres configured: AES-GCM encrypts and upserts the single row in the
 *   UNLOGGED `public.clawql_preview_frames` table (TTL 30s, never `clawql_state`).
 * - Without Postgres: stores in the bounded in-memory LRU cache (TTL 30s).
 */
export const rememberPreviewFrameEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly previewId: string;
  readonly frameSeq: number;
  readonly mimeType: "image/jpeg";
  readonly dataBase64: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
  readonly title: string | null;
  readonly nowMs?: number;
  readonly ttlMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const owner = input.ownerUserId.trim();
    if (!owner || !input.orgId.trim() || !input.sessionId.trim() || !input.runnerId.trim()) {
      return false;
    }
    const bytes = Buffer.from(input.dataBase64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > RUNNER_PREVIEW_FRAME_MAX_BYTES) {
      return false;
    }
    const safeUrl = input.url ? redactRunnerControlSecrets(input.url).slice(0, 2048) : null;
    const safeTitle = input.title ? redactRunnerControlSecrets(input.title).slice(0, 200) : null;
    if (shouldUsePostgresPreviewFrames(env)) {
      const payload: EncryptedFramePayload = {
        mimeType: "image/jpeg",
        dataBase64: input.dataBase64,
        url: safeUrl,
        title: safeTitle,
      };
      const encryptedPayload = encryptConnectionSecret(
        JSON.stringify(payload),
        env,
        previewFrameAad(input.orgId, input.sessionId, owner)
      );
      yield* Effect.tryPromise({
        try: () =>
          upsertPostgresPreviewFrame({
            orgId: input.orgId,
            sessionId: input.sessionId,
            runnerId: input.runnerId,
            ownerUserId: owner,
            previewId: input.previewId,
            frameSeq: input.frameSeq,
            sha256: input.sha256,
            width: input.width,
            height: input.height,
            encryptedPayload,
            ttlMs: input.ttlMs ?? EPHEMERAL_PREVIEW_FRAME_TTL_MS,
            nowMs: input.nowMs,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      // Notify any same-process waiters without keeping stale RAM copies ahead of Postgres.
      notifyWaiters(frameKey(input.orgId, input.sessionId), {
        orgId: input.orgId,
        sessionId: input.sessionId,
        runnerId: input.runnerId,
        ownerUserId: owner,
        previewId: input.previewId,
        frameSeq: input.frameSeq,
        mimeType: "image/jpeg",
        bytes,
        sha256: input.sha256,
        width: input.width,
        height: input.height,
        url: safeUrl,
        title: safeTitle,
        receivedAtMs: input.nowMs ?? Date.now(),
      });
      return true;
    }
    return rememberEphemeralPreviewFrame({
      ...input,
      url: safeUrl,
      title: safeTitle,
    });
  });

/**
 * Read the newest non-expired live preview frame for `(orgId, sessionId, actorUserId)`.
 */
export const readPreviewFrameEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly runnerId?: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<EphemeralPreviewFrame | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const actor = input.actorUserId.trim();
    if (!actor) return null;
    if (shouldUsePostgresPreviewFrames(env)) {
      const row = yield* Effect.tryPromise({
        try: () =>
          readPostgresPreviewFrame({
            orgId: input.orgId,
            sessionId: input.sessionId,
            ownerUserId: actor,
            runnerId: input.runnerId,
            nowMs: input.nowMs,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (!row) return null;
      const decrypted = yield* Effect.try({
        try: () =>
          JSON.parse(
            decryptConnectionSecret(
              row.encryptedPayload,
              env,
              previewFrameAad(input.orgId, input.sessionId, actor)
            )
          ) as EncryptedFramePayload,
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const bytes = Buffer.from(decrypted.dataBase64, "base64");
      if (bytes.byteLength === 0 || bytes.byteLength > RUNNER_PREVIEW_FRAME_MAX_BYTES) {
        return null;
      }
      const receivedAtMs = Date.parse(row.updatedAt);
      return {
        orgId: row.orgId,
        sessionId: row.sessionId,
        runnerId: row.runnerId,
        ownerUserId: row.ownerUserId,
        previewId: row.previewId,
        frameSeq: row.frameSeq,
        mimeType: "image/jpeg",
        bytes,
        sha256: row.sha256,
        width: row.width,
        height: row.height,
        url: decrypted.url ?? null,
        title: decrypted.title ?? null,
        receivedAtMs: Number.isFinite(receivedAtMs) ? receivedAtMs : Date.now(),
      };
    }
    return readEphemeralPreviewFrame(input);
  });

export const clearPreviewFrameEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    clearEphemeralPreviewFrame({ orgId: input.orgId, sessionId: input.sessionId });
    if (shouldUsePostgresPreviewFrames(env)) {
      yield* Effect.tryPromise({
        try: () =>
          deletePostgresPreviewFrame({
            orgId: input.orgId,
            sessionId: input.sessionId,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
  });

export const purgeExpiredPreviewFramesEffect = (input: {
  readonly orgId: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.nowMs ?? Date.now();
    pruneExpired(now);
    if (shouldUsePostgresPreviewFrames(env)) {
      return yield* Effect.tryPromise({
        try: () =>
          purgeExpiredPostgresPreviewFrames({
            orgId: input.orgId,
            nowMs: now,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
    return 0;
  });

/**
 * Periodic sweeper entry point (wired into `sweepExpiredRunnerCommandsEffect`).
 * Purges expired (>30s) rows in `public.clawql_preview_frames` for one org or
 * across ALL orgs when `orgId` is omitted, plus expired in-memory frames.
 */
export const sweepExpiredPreviewFramesEffect = (input?: {
  readonly orgId?: string;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const now = input?.nowMs ?? Date.now();
    let prunedMem = 0;
    for (const [key, entry] of frames) {
      if (isExpired(entry, now)) {
        frames.delete(key);
        prunedMem += 1;
      }
    }
    if (!shouldUsePostgresPreviewFrames(env)) {
      return prunedMem;
    }
    const orgId = input?.orgId?.trim();
    if (orgId) {
      const deleted = yield* Effect.tryPromise({
        try: () => purgeExpiredPostgresPreviewFrames({ orgId, nowMs: now, env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return deleted + prunedMem;
    }
    if (stateSystemDatabaseUrl(env)) {
      const deleted = yield* Effect.tryPromise({
        try: () => purgeAllExpiredPostgresPreviewFrames({ nowMs: now, env }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return deleted + prunedMem;
    }
    return prunedMem;
  });

export function waitForEphemeralPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly runnerId?: string;
  readonly minFrameSeq?: number;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<EphemeralPreviewFrame | null> {
  const env = input.env ?? process.env;
  const minFrameSeq = input.minFrameSeq ?? 1;
  const timeoutMs = Math.max(50, Math.min(5_000, input.timeoutMs ?? 2_000));
  if (shouldUsePostgresPreviewFrames(env)) {
    return (async () => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = await Effect.runPromise(
          readPreviewFrameEffect({
            orgId: input.orgId,
            sessionId: input.sessionId,
            actorUserId: input.actorUserId,
            runnerId: input.runnerId,
            env,
          }).pipe(Effect.orElseSucceed(() => null))
        );
        if (found && found.frameSeq >= minFrameSeq) return found;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return Effect.runPromise(
        readPreviewFrameEffect({
          orgId: input.orgId,
          sessionId: input.sessionId,
          actorUserId: input.actorUserId,
          runnerId: input.runnerId,
          env,
        }).pipe(Effect.orElseSucceed(() => null))
      );
    })();
  }

  const existing = readEphemeralPreviewFrame(input);
  if (existing && existing.frameSeq >= minFrameSeq) {
    return Promise.resolve(existing);
  }
  const actor = input.actorUserId.trim();
  if (!actor) return Promise.resolve(null);
  const key = frameKey(input.orgId, input.sessionId);
  return new Promise<EphemeralPreviewFrame | null>((resolve) => {
    let bucket = waiters.get(key);
    if (!bucket) {
      bucket = new Set();
      waiters.set(key, bucket);
    }
    const waiter: FrameWaiter = {
      resolve,
      minFrameSeq,
      ownerUserId: actor,
      runnerId: input.runnerId,
      timer: setTimeout(() => {
        bucket?.delete(waiter);
        if (bucket && bucket.size === 0) waiters.delete(key);
        resolve(readEphemeralPreviewFrame(input));
      }, timeoutMs),
    };
    waiter.timer.unref?.();
    bucket.add(waiter);
  });
}

/** @internal test helper */
export function resetEphemeralPreviewFramesForTests(): void {
  for (const pending of waiters.values()) {
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }
  waiters.clear();
  frames.clear();
}

/** @internal test helper */
export function ephemeralPreviewFrameCountForTests(): number {
  return frames.size;
}
