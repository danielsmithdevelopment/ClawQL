/**
 * Partial assistant text for a runner turn (T08).
 *
 * Deltas land here instead of rewriting the session journal. The file is
 * deleted when `message.append` delivers the full text.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const PARTIAL_WRITE_MIN_MS = 250;

export type AgentChatPartial = {
  readonly sessionId: string;
  readonly messageId: string;
  readonly text: string;
  readonly updatedAt: string;
};

const lastWriteAt = new Map<string, number>();
const pending = new Map<string, AgentChatPartial>();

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

async function writePartialFile(path: string, partial: AgentChatPartial): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(partial)}\n`, "utf8");
}

export const readAgentChatPartialEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatPartial | null, Error> =>
  Effect.gen(function* () {
    const path = yield* partialPathEffect(input);
    const raw = yield* Effect.tryPromise({
      try: () => readFile(path, "utf8"),
      catch: () => new Error("missing"),
    }).pipe(Effect.orElseSucceed(() => null));
    if (!raw) return pending.get(`${input.orgId}:${input.sessionId}`) ?? null;
    try {
      const parsed = JSON.parse(raw) as AgentChatPartial;
      if (typeof parsed.text !== "string" || typeof parsed.messageId !== "string") return null;
      return parsed;
    } catch {
      return null;
    }
  });

export const noteAgentChatDeltaEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly textDelta: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const key = `${input.orgId}:${input.sessionId}`;
    const path = yield* partialPathEffect(input);
    const previous = pending.get(key) ?? (yield* readAgentChatPartialEffect(input));
    const same = previous?.messageId === input.messageId;
    const next: AgentChatPartial = {
      sessionId: input.sessionId,
      messageId: input.messageId,
      text: `${same ? (previous?.text ?? "") : ""}${input.textDelta}`,
      updatedAt: (input.now ?? new Date()).toISOString(),
    };
    pending.set(key, next);
    const nowMs = (input.now ?? new Date()).getTime();
    const wroteAt = lastWriteAt.get(key) ?? 0;
    if (nowMs - wroteAt < PARTIAL_WRITE_MIN_MS && wroteAt > 0) return;
    yield* Effect.tryPromise({
      try: () => writePartialFile(path, next),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    lastWriteAt.set(key, nowMs);
  });

export const clearAgentChatPartialEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const key = `${input.orgId}:${input.sessionId}`;
    pending.delete(key);
    lastWriteAt.delete(key);
    const path = yield* partialPathEffect(input);
    yield* Effect.tryPromise({
      try: () => rm(path, { force: true }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/** Test helper. */
export const resetAgentChatPartialsForTests = (): void => {
  lastWriteAt.clear();
  pending.clear();
};
