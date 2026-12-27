/**
 * Strictly in-memory ephemeral frame cache for T42d preview browser streams.
 *
 * Security & privacy invariants (T42d step 2):
 * - Preview frames are NEVER stored on disk, NEVER written to `clawql_state`,
 *   and NEVER appended to the session journal (unless the person explicitly
 *   clicks Capture, which uses the dedicated capture path).
 * - Strictly bounded in-memory LRU (`MAX_EPHEMERAL_PREVIEW_SESSIONS`), short
 *   TTL (`EPHEMERAL_PREVIEW_FRAME_TTL_MS`), and hard 256 KiB byte cap.
 * - Every read verifies `(orgId, sessionId, actorUserId, runnerId)` so another
 *   member, org admin, or org can never read someone else's live preview frame.
 */
import { RUNNER_PREVIEW_FRAME_MAX_BYTES, redactRunnerControlSecrets } from "clawql-agents";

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

  const pending = waiters.get(key);
  if (pending && pending.size > 0) {
    for (const waiter of [...pending]) {
      if (
        waiter.ownerUserId === owner &&
        (!waiter.runnerId || waiter.runnerId === input.runnerId) &&
        entry.frameSeq >= waiter.minFrameSeq
      ) {
        clearTimeout(waiter.timer);
        pending.delete(waiter);
        waiter.resolve(entry);
      }
    }
    if (pending.size === 0) waiters.delete(key);
  }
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
  // Touch LRU
  frames.delete(key);
  frames.set(key, entry);
  return entry;
}

export function waitForEphemeralPreviewFrame(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly runnerId?: string;
  readonly minFrameSeq?: number;
  readonly timeoutMs?: number;
}): Promise<EphemeralPreviewFrame | null> {
  const minFrameSeq = input.minFrameSeq ?? 1;
  const existing = readEphemeralPreviewFrame(input);
  if (existing && existing.frameSeq >= minFrameSeq) {
    return Promise.resolve(existing);
  }
  const actor = input.actorUserId.trim();
  if (!actor) return Promise.resolve(null);
  const key = frameKey(input.orgId, input.sessionId);
  const timeoutMs = Math.max(50, Math.min(5_000, input.timeoutMs ?? 2_000));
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
