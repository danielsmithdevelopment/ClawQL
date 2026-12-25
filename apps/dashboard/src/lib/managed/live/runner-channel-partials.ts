/**
 * Partial assistant text for a runner turn (T08).
 *
 * Deltas land here instead of rewriting the session journal. The file is
 * cleared when `message.append` delivers the full text.
 */
import { readJsonObjectFile, updateJsonObject, writeJsonObjectFileAtomic } from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const PARTIAL_WRITE_MIN_MS = 250;

export type AgentChatPartial = {
  readonly sessionId: string;
  readonly messageId: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly seq: number;
};

const lastWriteAt = new Map<string, number>();
const pending = new Map<string, AgentChatPartial>();
const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const flushPaths = new Map<string, string>();

const partialPathEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-chat-partials", `${input.sessionId}.json`],
    env: input.env,
  }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)));

function asPartial(raw: Record<string, unknown> | null): AgentChatPartial | null {
  if (!raw || raw.cleared === true) return null;
  if (typeof raw.text !== "string" || typeof raw.messageId !== "string") return null;
  if (typeof raw.sessionId !== "string") return null;
  return {
    sessionId: raw.sessionId,
    messageId: raw.messageId,
    text: raw.text,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
    seq: typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : 0,
  };
}

async function writePartialFile(path: string, partial: AgentChatPartial): Promise<void> {
  await writeJsonObjectFileAtomic(path, { ...partial });
}

function schedulePartialFlush(key: string, path: string): void {
  if (flushTimers.has(key)) return;
  flushPaths.set(key, path);
  const timer = setTimeout(() => {
    flushTimers.delete(key);
    const latest = pending.get(key);
    const target = flushPaths.get(key);
    if (!latest || !target) return;
    void writePartialFile(target, latest)
      .then(() => {
        lastWriteAt.set(key, Date.now());
      })
      .catch(() => undefined);
  }, PARTIAL_WRITE_MIN_MS);
  timer.unref?.();
  flushTimers.set(key, timer);
}

export const readAgentChatPartialEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatPartial | null, Error> =>
  Effect.gen(function* () {
    const path = yield* partialPathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orElseSucceed(() => null));
    const stored = asPartial(raw);
    const memory = pending.get(`${input.orgId}:${input.sessionId}`) ?? null;
    if (memory && (!stored || memory.seq >= stored.seq)) return memory;
    return stored;
  });

export const noteAgentChatDeltaEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly textDelta: string;
  readonly seq: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<"applied" | "duplicate", Error> =>
  Effect.gen(function* () {
    const key = `${input.orgId}:${input.sessionId}`;
    const path = yield* partialPathEffect(input);
    const storedRaw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orElseSucceed(() => null));
    const storedSeq =
      typeof storedRaw?.seq === "number" && Number.isFinite(storedRaw.seq) ? storedRaw.seq : 0;
    const previous = pending.get(key) ?? asPartial(storedRaw);
    if (input.seq <= Math.max(previous?.seq ?? 0, storedSeq)) return "duplicate" as const;
    const same = previous?.messageId === input.messageId;
    const next: AgentChatPartial = {
      sessionId: input.sessionId,
      messageId: input.messageId,
      text: `${same ? (previous?.text ?? "") : ""}${input.textDelta}`,
      updatedAt: (input.now ?? new Date()).toISOString(),
      seq: input.seq,
    };
    pending.set(key, next);
    const nowMs = (input.now ?? new Date()).getTime();
    const wroteAt = lastWriteAt.get(key) ?? 0;
    if (nowMs - wroteAt < PARTIAL_WRITE_MIN_MS && wroteAt > 0) {
      schedulePartialFlush(key, path);
      return "applied" as const;
    }
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current) => {
          const stored = asPartial(current);
          if (stored && next.seq <= stored.seq) return current ?? { ...next };
          return { ...next };
        }).then(() => undefined),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    lastWriteAt.set(key, nowMs);
    return "applied" as const;
  });

export const clearAgentChatPartialEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly seq?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const key = `${input.orgId}:${input.sessionId}`;
    pending.delete(key);
    lastWriteAt.delete(key);
    const timer = flushTimers.get(key);
    if (timer) clearTimeout(timer);
    flushTimers.delete(key);
    flushPaths.delete(key);
    const path = yield* partialPathEffect(input);
    yield* Effect.tryPromise({
      try: () =>
        writeJsonObjectFileAtomic(path, {
          sessionId: input.sessionId,
          cleared: true,
          text: "",
          messageId: "",
          seq: input.seq ?? 0,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/** Test helper. */
export const resetAgentChatPartialsForTests = (): void => {
  for (const timer of flushTimers.values()) clearTimeout(timer);
  lastWriteAt.clear();
  pending.clear();
  flushTimers.clear();
  flushPaths.clear();
};
