/**
 * Partial assistant text for a runner turn (T08).
 *
 * Deltas land here instead of rewriting the session journal. The file is
 * cleared when `message.append` delivers the full text.
 */
import { readJsonObjectFile, shouldUsePostgresJsonState, updateJsonObject } from "clawql-core";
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

function rawSeqOf(raw: Record<string, unknown> | null): number {
  return typeof raw?.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : 0;
}

function asPartial(raw: Record<string, unknown> | null): AgentChatPartial | null {
  if (!raw || raw.cleared === true) return null;
  if (typeof raw.text !== "string" || typeof raw.messageId !== "string") return null;
  if (typeof raw.sessionId !== "string") return null;
  return {
    sessionId: raw.sessionId,
    messageId: raw.messageId,
    text: raw.text,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
    seq: rawSeqOf(raw),
  };
}

async function writePartialFile(path: string, partial: AgentChatPartial): Promise<void> {
  await updateJsonObject(path, (current) => {
    const currentSeq = rawSeqOf(current);
    if (current && partial.seq <= currentSeq) return current;
    return { ...partial };
  });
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
    });
    const stored = asPartial(raw);
    if (shouldUsePostgresJsonState(path, input.env)) {
      return stored;
    }
    const key = `${input.orgId}:${input.sessionId}`;
    const memory = pending.get(key) ?? null;
    if (raw?.cleared === true && memory && rawSeqOf(raw) >= memory.seq) {
      pending.delete(key);
      lastWriteAt.delete(key);
      return null;
    }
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
    if (shouldUsePostgresJsonState(path, input.env)) {
      let outcome: "applied" | "duplicate" = "applied";
      yield* Effect.tryPromise({
        try: () =>
          updateJsonObject(path, (current) => {
            const storedSeq = rawSeqOf(current);
            if (input.seq <= storedSeq) {
              outcome = "duplicate";
              return (
                current ?? {
                  sessionId: input.sessionId,
                  cleared: true,
                  text: "",
                  messageId: "",
                  seq: storedSeq,
                }
              );
            }
            const previous = asPartial(current);
            const same = previous?.messageId === input.messageId;
            outcome = "applied";
            return {
              sessionId: input.sessionId,
              messageId: input.messageId,
              text: `${same ? (previous?.text ?? "") : ""}${input.textDelta}`,
              updatedAt: (input.now ?? new Date()).toISOString(),
              seq: input.seq,
            };
          }).then(() => undefined),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return outcome;
    }
    const storedRaw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orElseSucceed(() => null));
    const storedSeq = rawSeqOf(storedRaw);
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
      try: () => writePartialFile(path, next),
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
    const targetSeq = input.seq ?? 0;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current) => {
          const currentSeq = rawSeqOf(current);
          if (current && targetSeq > 0 && currentSeq > targetSeq) return current;
          return {
            sessionId: input.sessionId,
            cleared: true,
            text: "",
            messageId: "",
            seq: Math.max(currentSeq, targetSeq),
          };
        }).then(() => undefined),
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
