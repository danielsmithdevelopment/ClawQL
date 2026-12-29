/**
 * Shared per-turn signals for cloud-model streaming across dashboard replicas.
 * Small records avoid decrypting the full session journal on every stop poll.
 */
import {
  deleteJsonObjectFile,
  readJsonObjectFile,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

/** How long without a heartbeat before another replica treats the turn as dead. */
export const CLOUD_TURN_HEARTBEAT_STALE_MS = 45_000;
/** Heartbeat write interval while a turn is streaming (including provider think time). */
export const CLOUD_TURN_HEARTBEAT_WRITE_MS = 5_000;

export type AgentChatCloudTurnSignal = {
  readonly sessionId: string;
  readonly heartbeatAt: string;
  readonly turnStopRequestedAt?: string | null;
};

const recordPathEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    env: input.env,
    segments: ["Dashboard", "agent-chat-cloud-turn", `${input.sessionId}.json`],
  }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)));

function asRecord(
  raw: Record<string, unknown> | null,
  sessionId: string
): AgentChatCloudTurnSignal | null {
  if (!raw || raw.cleared === true) return null;
  const heartbeatAt = typeof raw.heartbeatAt === "string" ? raw.heartbeatAt.trim() : "";
  if (!heartbeatAt) return null;
  return {
    sessionId,
    heartbeatAt,
    turnStopRequestedAt:
      typeof raw.turnStopRequestedAt === "string" ? raw.turnStopRequestedAt : null,
  };
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function cloudTurnHeartbeatFresh(
  record: AgentChatCloudTurnSignal | null,
  nowMs = Date.now()
): boolean {
  if (!record?.heartbeatAt) return false;
  const at = Date.parse(record.heartbeatAt);
  if (!Number.isFinite(at)) return false;
  return nowMs - at <= CLOUD_TURN_HEARTBEAT_STALE_MS;
}

export const readCloudTurnSignalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatCloudTurnSignal | null, never> =>
  Effect.gen(function* () {
    const path = yield* recordPathEffect(input).pipe(Effect.orElseSucceed(() => ""));
    if (!path) return null;
    const raw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    return asRecord(raw, input.sessionId);
  });

/**
 * First heartbeat of a turn; also forgets a stop request left by an earlier turn.
 * Write it before the thread is saved as `working`. Another replica that reads a
 * working thread with no heartbeat marks the turn as lost in a restart.
 */
export const startCloudTurnSignalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* recordPathEffect(input);
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          () => ({
            sessionId: input.sessionId,
            heartbeatAt: new Date().toISOString(),
            turnStopRequestedAt: null,
          }),
          input.env
        ),
      catch: toError,
    });
  });

export const touchCloudTurnHeartbeatEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* recordPathEffect(input);
    const now = new Date().toISOString();
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => ({
            sessionId: input.sessionId,
            heartbeatAt: now,
            turnStopRequestedAt:
              typeof current?.turnStopRequestedAt === "string" ? current.turnStopRequestedAt : null,
          }),
          input.env
        ),
      catch: toError,
    });
  });

export const setCloudTurnStopRequestedEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly at?: string;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* recordPathEffect(input);
    const now = input.at ?? new Date().toISOString();
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => ({
            sessionId: input.sessionId,
            heartbeatAt: typeof current?.heartbeatAt === "string" ? current.heartbeatAt : now,
            turnStopRequestedAt: now,
          }),
          input.env
        ),
      catch: toError,
    });
  });

export const clearCloudTurnSignalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const path = yield* recordPathEffect(input).pipe(Effect.orElseSucceed(() => ""));
    if (!path) return;
    yield* Effect.tryPromise({
      try: () =>
        writeJsonObjectFileAtomic(path, { cleared: true }, { env: input.env ?? process.env }),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

/**
 * Permanently delete `Dashboard/agent-chat-cloud-turn/<sessionId>.json` in both
 * Postgres `clawql_state` and file mode (T35 Decision 8).
 */
export const deleteCloudTurnSignalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* recordPathEffect(input);
    const env = input.env ?? process.env;
    yield* Effect.tryPromise({
      try: () => deleteJsonObjectFile(path, env).then(() => undefined),
      catch: toError,
    });
  });
