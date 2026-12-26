/**
 * Long-poll command and event channel for a paired computer (T08).
 *
 * One folder per runner: `Dashboard/runner-channel/<runnerId>/`.
 * Commands stay until the runner acknowledges them. Events apply in order.
 */
import { randomBytes } from "node:crypto";

import {
  decodeSessionEnvelopeEffect,
  type ConsoleToRunnerEnvelope,
  type RunnerToConsoleEnvelope,
  type SessionEnvelope,
} from "clawql-agents";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Data, Effect } from "effect";

import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { applyRunnerEnvelopeToSession } from "@/lib/managed/live/agent-chat-turn/recovery";
import { saveSession } from "@/lib/managed/live/agent-chat-turn/save";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  clearAgentChatPartialEffect,
  flushAgentChatPartialEffect,
  noteAgentChatDeltaEffect,
  readAgentChatPartialEffect,
} from "@/lib/managed/live/runner-channel-partials";
import {
  authenticateRunnerTokenEffect,
  RunnerStoreError,
  type RunnerRecord,
} from "@/lib/managed/live/runners";
import { rememberRunnerControlResultEffect } from "@/lib/managed/live/agent-chat-runner-control-store";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { RunnerRecord as RunnerCapabilities } from "@/lib/managed/live/runner-types";

export const RUNNER_COMMAND_TTL_MS = 10 * 60 * 1000;
export const RUNNER_COMMAND_LIMIT = 200;
export const RUNNER_EVENT_MAX_BYTES = 256 * 1024;
export const RUNNER_REQUEST_MAX_BYTES = 1024 * 1024;
export const RUNNER_HELLO_MAX_BYTES = 64 * 1024;
export const RUNNER_HELLO_MAX_ITEMS = 100;
export const RUNNER_POLL_WAIT_MS = 25_000;
export const RUNNER_POLL_INTERVAL_MS = 300;
export const RUNNER_NO_RESPONSE = "Your computer did not respond.";
export const RUNNER_AUTH_UNAVAILABLE = "Authentication is temporarily unavailable";

export class RunnerChannelError extends Data.TaggedError("RunnerChannelError")<{
  readonly status: 400 | 401 | 403 | 409 | 413 | 503;
  readonly body: Record<string, unknown>;
}> {}

export const runnerAuthFailure = (error: unknown): RunnerChannelError => {
  if (error instanceof RunnerStoreError && error.reason === "pairing_failed") {
    return new RunnerChannelError({ status: 401, body: { error: "Pairing failed" } });
  }
  return new RunnerChannelError({ status: 503, body: { error: RUNNER_AUTH_UNAVAILABLE } });
};

export async function readRunnerRequestBody(
  req: Request,
  maxBytes: number
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false }> {
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, text: "" };
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return { ok: false };
    }
    chunks.push(next.value);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

type QueuedCommand = {
  readonly seq: number;
  readonly commandId: string;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly persist?: boolean;
  readonly envelope: ConsoleToRunnerEnvelope;
};

type CommandsFile = {
  readonly nextSeq: number;
  readonly commands: QueuedCommand[];
};

type CursorFile = {
  readonly sessions: Record<string, number>;
};

const runnerIdOk = (runnerId: string): boolean => /^rnr_[0-9a-f]{16}$/.test(runnerId);

const channelPathEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly file: "commands.json" | "events-cursor.json";
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, RunnerChannelError> => {
  if (!runnerIdOk(input.runnerId)) {
    return Effect.fail(
      new RunnerChannelError({ status: 400, body: { error: "Unknown computer" } })
    );
  }
  return resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "runner-channel", input.runnerId, input.file],
    env: input.env,
  }).pipe(
    Effect.mapError(
      () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        })
    )
  );
};

const asCommands = (raw: Record<string, unknown> | null): CommandsFile => {
  const nextSeq = typeof raw?.nextSeq === "number" && raw.nextSeq >= 1 ? raw.nextSeq : 1;
  const commands = Array.isArray(raw?.commands) ? (raw.commands as QueuedCommand[]) : [];
  return { nextSeq, commands };
};

const asCursor = (raw: Record<string, unknown> | null): CursorFile => {
  const sessions =
    raw?.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)
      ? (raw.sessions as Record<string, number>)
      : {};
  return { sessions };
};

const readJsonEffect = (
  path: string
): Effect.Effect<Record<string, unknown> | null, RunnerChannelError> =>
  Effect.tryPromise({
    try: () => readJsonObjectFile(path),
    catch: () =>
      new RunnerChannelError({
        status: 503,
        body: { error: "The channel is temporarily unavailable" },
      }),
  });

export const bindAgentChatSessionToRunnerEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly projectId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!session) return yield* Effect.fail(new Error("Session not found"));
    return yield* Effect.tryPromise({
      try: () =>
        saveSession(input.orgId, input.env ?? process.env, {
          ...session,
          runnerId: input.runnerId,
          projectId: input.projectId ?? session.projectId ?? null,
          updatedAt: new Date().toISOString(),
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

const sessionBoundToRunner = (
  session: AgentChatSession | null,
  runner: RunnerRecord
): session is AgentChatSession =>
  Boolean(
    session &&
    session.runnerId === runner.id &&
    session.createdByUserId &&
    session.createdByUserId === runner.ownerUserId
  );

const failTurnEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!session || session.status === "done") return;
    yield* Effect.tryPromise({
      try: () =>
        saveSession(input.orgId, input.env ?? process.env, {
          ...session,
          status: "blocked",
          reason: RUNNER_NO_RESPONSE,
          updatedAt: new Date().toISOString(),
        }),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
  }).pipe(Effect.orElseSucceed(() => undefined));

const watchedRunners = new Map<
  string,
  { orgId: string; runnerId: string; env?: NodeJS.ProcessEnv }
>();
let expireTimer: ReturnType<typeof setInterval> | null = null;

const commandTtlMs = (env: NodeJS.ProcessEnv): number => {
  const raw = Number(env.CLAWQL_RUNNER_COMMAND_TTL_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : RUNNER_COMMAND_TTL_MS;
};

const expireIntervalMs = (env: NodeJS.ProcessEnv): number => {
  const raw = Number(env.CLAWQL_RUNNER_EXPIRE_INTERVAL_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
};

/** Test helper. */
export const watchedRunnerCountForTests = (): number => watchedRunners.size;

/** Test helper. */
export const resetRunnerChannelTimersForTests = (): void => {
  if (expireTimer) clearInterval(expireTimer);
  expireTimer = null;
  watchedRunners.clear();
};

const watchRunnerCommands = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): void => {
  const env = input.env ?? process.env;
  watchedRunners.set(`${input.orgId}:${input.runnerId}`, {
    orgId: input.orgId,
    runnerId: input.runnerId,
    env: input.env,
  });
  if (expireTimer) return;
  expireTimer = setInterval(() => {
    for (const row of watchedRunners.values()) {
      void Effect.runPromise(expireRunnerCommandsEffect(row)).catch(() => undefined);
    }
  }, expireIntervalMs(env));
  expireTimer.unref?.();
};

export const expireRunnerCommandsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    const now = input.now ?? new Date();
    const raw = yield* readJsonEffect(path);
    if (!raw) return;
    const file = asCommands(raw);
    const expired = file.commands.filter(
      (command) => command.persist !== true && Date.parse(command.expiresAt) <= now.getTime()
    );
    if (expired.length === 0) {
      if (file.commands.length === 0) watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
      return;
    }
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current) => {
          const latest = asCommands(current);
          return {
            nextSeq: latest.nextSeq,
            commands: latest.commands.filter(
              (command) => command.persist === true || Date.parse(command.expiresAt) > now.getTime()
            ),
          };
        }),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
    const failedTurnSessions = new Set(
      expired
        .filter((command) => command.envelope.event.type !== "control.invoke")
        .map((command) => command.sessionId)
    );
    for (const sessionId of failedTurnSessions) {
      yield* failTurnEffect({ orgId: input.orgId, sessionId, env: input.env });
    }
    const remaining = asCommands(yield* readJsonEffect(path));
    if (remaining.commands.length === 0) watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
  });

export const expireRunnerCommandsForSessionEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, RunnerChannelError> =>
  Effect.gen(function* () {
    const runnerId = input.session.runnerId?.trim() ?? "";
    if (!runnerId) return input.session;
    yield* expireRunnerCommandsEffect({
      orgId: input.orgId,
      runnerId,
      env: input.env,
    });
    const loaded = yield* getAgentChatSessionEffect({
      id: input.session.id,
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => input.session));
    return loaded ?? input.session;
  });

export const enqueueRunnerCommandsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly envelopes: readonly ConsoleToRunnerEnvelope[];
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly persist?: boolean;
  /** Override per-command expiry window (e.g. 90s for synchronous control calls). */
  readonly ttlMs?: number;
}): Effect.Effect<readonly QueuedCommand[], RunnerChannelError> =>
  Effect.gen(function* () {
    if (input.envelopes.length === 0) return [];
    yield* expireRunnerCommandsEffect(input);
    const sessionId = input.envelopes[0]!.sessionId;
    const session = yield* getAgentChatSessionEffect({
      id: sessionId,
      orgId: input.orgId,
      env: input.env,
      includeDeleted: true,
    }).pipe(
      Effect.mapError(
        () =>
          new RunnerChannelError({
            status: 503,
            body: { error: "The channel is temporarily unavailable" },
          })
      )
    );
    if (!session || session.runnerId !== input.runnerId) {
      return yield* Effect.fail(
        new RunnerChannelError({ status: 403, body: { error: "Forbidden" } })
      );
    }
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    const now = input.now ?? new Date();
    const effectiveTtlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : commandTtlMs(input.env ?? process.env);
    let queued: QueuedCommand[] = [];
    let full = false;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current) => {
          const file = asCommands(current);
          full = file.commands.length + input.envelopes.length > RUNNER_COMMAND_LIMIT;
          if (full) return { nextSeq: file.nextSeq, commands: file.commands };
          queued = input.envelopes.map((envelope, index) => ({
            seq: file.nextSeq + index,
            commandId: `cmd_${randomBytes(8).toString("hex")}`,
            sessionId: envelope.sessionId,
            createdAt: now.toISOString(),
            expiresAt: input.persist
              ? "9999-12-31T00:00:00.000Z"
              : new Date(now.getTime() + effectiveTtlMs).toISOString(),
            persist: input.persist === true,
            envelope: { ...envelope, seq: file.nextSeq + index },
          }));
          return {
            nextSeq: file.nextSeq + queued.length,
            commands: [...file.commands, ...queued],
          };
        }),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
    if (full || queued.length !== input.envelopes.length) {
      return yield* Effect.fail(
        new RunnerChannelError({ status: 400, body: { error: "Too many waiting commands" } })
      );
    }
    watchRunnerCommands(input);
    return queued;
  });

export const enqueueRunnerCommandEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly envelope: ConsoleToRunnerEnvelope;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  /** Thread cleanup stays queued until the computer picks it up. */
  readonly persist?: boolean;
  /** Override per-command expiry window (e.g. 90s for synchronous control calls). */
  readonly ttlMs?: number;
}): Effect.Effect<QueuedCommand, RunnerChannelError> =>
  enqueueRunnerCommandsEffect({
    orgId: input.orgId,
    runnerId: input.runnerId,
    envelopes: [input.envelope],
    env: input.env,
    now: input.now,
    persist: input.persist,
    ttlMs: input.ttlMs,
  }).pipe(
    Effect.flatMap((rows) =>
      rows[0]
        ? Effect.succeed(rows[0])
        : Effect.fail(
            new RunnerChannelError({ status: 400, body: { error: "Too many waiting commands" } })
          )
    )
  );

export const acknowledgeAndListRunnerCommandsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly ack: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<readonly QueuedCommand[], RunnerChannelError> =>
  Effect.gen(function* () {
    const now = input.now ?? new Date();
    yield* expireRunnerCommandsEffect({ ...input, now });
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    const raw = yield* readJsonEffect(path);
    const file = asCommands(raw);
    const notExpired = (command: QueuedCommand): boolean =>
      command.persist === true || Date.parse(command.expiresAt) > now.getTime();
    if (input.ack != null && Number.isFinite(input.ack)) {
      const ack = input.ack;
      if (file.commands.some((command) => command.seq <= ack)) {
        yield* Effect.tryPromise({
          try: () =>
            updateJsonObject(path, (current) => {
              const latest = asCommands(current);
              return {
                nextSeq: latest.nextSeq,
                commands: latest.commands.filter((command) => command.seq > ack),
              };
            }),
          catch: () =>
            new RunnerChannelError({
              status: 503,
              body: { error: "The channel is temporarily unavailable" },
            }),
        });
        const updated = yield* readJsonEffect(path);
        const remaining = asCommands(updated).commands.filter(notExpired);
        if (remaining.length === 0) watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
        return remaining;
      }
    }
    const active = file.commands.filter(notExpired);
    if (active.length === 0) watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
    return active;
  });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const waitForRunnerCommandsEffect = (input: {
  readonly token: string;
  readonly ack: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly waitMs?: number;
}): Effect.Effect<readonly QueuedCommand[], RunnerChannelError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const waitMs =
        input.waitMs ?? Number(env.CLAWQL_RUNNER_COMMAND_WAIT_MS ?? RUNNER_POLL_WAIT_MS);
      const deadline = Date.now() + (Number.isFinite(waitMs) ? waitMs : RUNNER_POLL_WAIT_MS);
      let ack = input.ack;
      while (true) {
        const authExit = await Effect.runPromiseExit(
          authenticateRunnerTokenEffect({ token: input.token, env, touch: false })
        );
        if (authExit._tag === "Failure") {
          throw runnerAuthFailure(firstEffectFailureError(authExit.cause));
        }
        const auth = authExit.value;
        const commands = await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId: auth.orgId,
            runnerId: auth.runner.id,
            ack,
            env,
          })
        );
        ack = null;
        if (commands.length > 0 || Date.now() >= deadline) {
          const touchExit = await Effect.runPromiseExit(
            authenticateRunnerTokenEffect({ token: input.token, env, touch: true })
          );
          if (touchExit._tag === "Failure") {
            throw runnerAuthFailure(firstEffectFailureError(touchExit.cause));
          }
          const { drainHostedQueuedPromptsForRunnerEffect } = await import(
            "@/lib/managed/live/agent-chat-turn/hosted-runner-turn"
          );
          await Effect.runPromise(
            drainHostedQueuedPromptsForRunnerEffect({
              orgId: touchExit.value.orgId,
              runnerId: touchExit.value.runner.id,
              env,
            })
          ).catch(() => undefined);
          return commands;
        }
        await sleep(RUNNER_POLL_INTERVAL_MS);
      }
    },
    catch: (cause) => (cause instanceof RunnerChannelError ? cause : runnerAuthFailure(cause)),
  });

const readCursorEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<CursorFile, RunnerChannelError> =>
  Effect.gen(function* () {
    const path = yield* channelPathEffect({ ...input, file: "events-cursor.json" });
    return asCursor(yield* readJsonEffect(path));
  });

export type ApplyRunnerEventsResult =
  | { readonly ok: true; readonly applied: number }
  | { readonly ok: false; readonly expectedSeq: number };

export const applyRunnerEventsEffect = (input: {
  readonly orgId: string;
  readonly runner: RunnerRecord;
  readonly envelopes: readonly unknown[];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ApplyRunnerEventsResult, RunnerChannelError> =>
  Effect.gen(function* () {
    let applied = 0;
    const flushPartials = new Set<string>();
    for (const raw of input.envelopes) {
      const encoded = JSON.stringify(raw);
      if (Buffer.byteLength(encoded, "utf8") > RUNNER_EVENT_MAX_BYTES) {
        return yield* Effect.fail(
          new RunnerChannelError({ status: 413, body: { error: "Event is too large" } })
        );
      }
      const decoded = yield* decodeSessionEnvelopeEffect(raw).pipe(
        Effect.mapError(
          () => new RunnerChannelError({ status: 400, body: { error: "Invalid event" } })
        )
      );
      if (decoded.direction !== "runner_to_console") {
        return yield* Effect.fail(
          new RunnerChannelError({ status: 400, body: { error: "Invalid event" } })
        );
      }
      const envelope = decoded as RunnerToConsoleEnvelope;
      const session = yield* getAgentChatSessionEffect({
        id: envelope.sessionId,
        orgId: input.orgId,
        env: input.env,
        includeDeleted: true,
      }).pipe(
        Effect.mapError(
          () =>
            new RunnerChannelError({
              status: 503,
              body: { error: "The channel is temporarily unavailable" },
            })
        )
      );
      if (!sessionBoundToRunner(session, input.runner)) {
        return yield* Effect.fail(
          new RunnerChannelError({ status: 403, body: { error: "Forbidden" } })
        );
      }
      const cursor = yield* readCursorEffect({
        orgId: input.orgId,
        runnerId: input.runner.id,
        env: input.env,
      });
      const partial = yield* readAgentChatPartialEffect({
        orgId: input.orgId,
        sessionId: envelope.sessionId,
        env: input.env,
      }).pipe(
        Effect.mapError(
          () =>
            new RunnerChannelError({
              status: 503,
              body: { error: "The channel is temporarily unavailable" },
            })
        )
      );
      const last = Math.max(
        cursor.sessions[envelope.sessionId] ?? 0,
        session.runnerEventSeq ?? 0,
        partial?.seq ?? 0
      );
      if (envelope.seq <= last) {
        if ((cursor.sessions[envelope.sessionId] ?? 0) < envelope.seq) {
          yield* writeCursorEffect({
            orgId: input.orgId,
            runnerId: input.runner.id,
            sessionId: envelope.sessionId,
            seq: envelope.seq,
            env: input.env,
          });
        }
        continue;
      }
      if (envelope.seq !== last + 1) {
        return { ok: false as const, expectedSeq: last + 1 };
      }
      yield* applyOneEventEffect({
        orgId: input.orgId,
        runnerId: input.runner.id,
        session,
        envelope,
        env: input.env,
      });
      if (decoded.event.type === "message.delta") {
        flushPartials.add(envelope.sessionId);
      }
      if (crashAfterRunnerEventApplyForTests) {
        crashAfterRunnerEventApplyForTests = false;
        return yield* Effect.fail(
          new RunnerChannelError({
            status: 503,
            body: { error: "The channel is temporarily unavailable" },
          })
        );
      }
      yield* writeCursorEffect({
        orgId: input.orgId,
        runnerId: input.runner.id,
        sessionId: envelope.sessionId,
        seq: envelope.seq,
        env: input.env,
      });
      const idleEvent =
        envelope.event.type === "session.status" && envelope.event.status === "idle";
      if (crashBeforeDrainHostedQueueForTests && idleEvent) {
        crashBeforeDrainHostedQueueForTests = false;
        return yield* Effect.fail(
          new RunnerChannelError({
            status: 503,
            body: { error: "The channel is temporarily unavailable" },
          })
        );
      }
      yield* drainRunnerIdleQueuedPromptsEffect({
        orgId: input.orgId,
        runnerId: input.runner.id,
        sessionId: envelope.sessionId,
        event: envelope.event,
        env: input.env,
      });
      applied += 1;
    }
    for (const sessionId of flushPartials) {
      yield* flushAgentChatPartialEffect({
        orgId: input.orgId,
        sessionId,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
    return { ok: true as const, applied };
  });

let crashAfterRunnerEventApplyForTests = false;
let crashBeforeDrainHostedQueueForTests = false;

/** Test helper: fail after the event is saved and before the cursor is written. */
export const crashRunnerEventAfterApplyForTests = (): void => {
  crashAfterRunnerEventApplyForTests = true;
};

/** Test helper: fail after the idle cursor is saved and before the queued follow-up sends. */
export const crashRunnerBeforeDrainHostedQueueForTests = (): void => {
  crashBeforeDrainHostedQueueForTests = true;
};

const drainRunnerIdleQueuedPromptsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly event: SessionEnvelope["event"];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    if (input.event.type !== "session.status" || input.event.status !== "idle") return;
    const { drainHostedQueuedPromptEffect } = yield* Effect.promise(
      () => import("@/lib/managed/live/agent-chat-turn/hosted-runner-turn")
    );
    yield* drainHostedQueuedPromptEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

const writeCursorEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    const path = yield* channelPathEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      file: "events-cursor.json",
      env: input.env,
    });
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current) => {
          const file = asCursor(current);
          const previous = file.sessions[input.sessionId] ?? 0;
          return {
            sessions: {
              ...file.sessions,
              [input.sessionId]: Math.max(previous, input.seq),
            },
          };
        }),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
  });

const applyOneEventEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly session: AgentChatSession;
  readonly envelope: SessionEnvelope;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    if (input.envelope.direction !== "runner_to_console") return;
    const event = input.envelope.event;
    if (event.type === "control.result") {
      yield* rememberRunnerControlResultEffect({
        orgId: input.orgId,
        row: {
          requestId: event.requestId,
          runnerId: input.runnerId,
          sessionId: input.session.id,
          at: input.envelope.at,
          ok: event.ok,
          error: event.error,
          payloadJson: event.payloadJson,
        },
        env: input.env,
      }).pipe(
        Effect.mapError(
          () =>
            new RunnerChannelError({
              status: 503,
              body: { error: "The channel is temporarily unavailable" },
            })
        )
      );
      return;
    }
    if (event.type === "message.delta") {
      yield* noteAgentChatDeltaEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        messageId: event.id,
        textDelta: event.textDelta,
        seq: input.envelope.seq,
        env: input.env,
      }).pipe(
        Effect.mapError(
          () =>
            new RunnerChannelError({
              status: 503,
              body: { error: "The channel is temporarily unavailable" },
            })
        )
      );
      return;
    }
    const latest = yield* getAgentChatSessionEffect({
      id: input.session.id,
      orgId: input.orgId,
      env: input.env,
      includeDeleted: true,
    }).pipe(Effect.orElseSucceed(() => input.session));
    let next = applyRunnerEnvelopeToSession(latest ?? input.session, input.envelope);
    if (latest?.deletedAt) {
      next = {
        ...next,
        deletedAt: latest.deletedAt,
        archivedAt: latest.archivedAt,
        status: latest.status,
      };
      if (event.type === "session.error" && event.code === "worktree_cleanup_failed") {
        next = appendAgentChatActivity(
          next,
          "status",
          "Folder could not be removed",
          "The folder could not be removed."
        );
      }
    }
    if (
      event.type === "session.status" &&
      latest?.pendingPermission?.delivery === "sent" &&
      event.status !== "waiting_approval"
    ) {
      next = {
        ...next,
        pendingPermission: null,
        lastPermissionDecision: latest.lastPermissionDecision,
      };
    }
    yield* Effect.tryPromise({
      try: () =>
        saveSession(input.orgId, input.env ?? process.env, next, false, input.envelope.seq),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
    if (event.type === "message.append") {
      yield* clearAgentChatPartialEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        seq: input.envelope.seq,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
  });

export const parseRunnerCapabilities = (
  raw: unknown
): NonNullable<RunnerCapabilities["capabilities"]> | null => {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (!Array.isArray(row.agents) || !Array.isArray(row.projects)) return null;
  if (row.agents.length > RUNNER_HELLO_MAX_ITEMS || row.projects.length > RUNNER_HELLO_MAX_ITEMS) {
    return null;
  }
  if (row.sandbox !== "seatbelt" && row.sandbox !== "none") return null;
  if (typeof row.runnerVersion !== "string" || typeof row.protocolVersion !== "number") return null;
  const agents = [];
  for (const item of row.agents) {
    if (!item || typeof item !== "object") return null;
    const agent = item as Record<string, unknown>;
    if (typeof agent.id !== "string" || typeof agent.label !== "string") return null;
    if (typeof agent.available !== "boolean") return null;
    agents.push({
      id: agent.id.slice(0, 80),
      label: agent.label.slice(0, 80),
      available: agent.available,
      reason: typeof agent.reason === "string" ? agent.reason.slice(0, 200) : null,
    });
  }
  const projects = [];
  for (const item of row.projects) {
    if (!item || typeof item !== "object") return null;
    const project = item as Record<string, unknown>;
    if (typeof project.id !== "string" || typeof project.name !== "string") return null;
    projects.push({ id: project.id.slice(0, 80), name: project.name.slice(0, 80) });
  }
  let localModel: NonNullable<RunnerCapabilities["capabilities"]>["localModel"] = null;
  if (row.localModel != null) {
    if (typeof row.localModel !== "object") return null;
    const model = row.localModel as Record<string, unknown>;
    if (
      typeof model.httpsUrl !== "string" ||
      typeof model.modelId !== "string" ||
      typeof model.ready !== "boolean"
    ) {
      return null;
    }
    localModel = {
      httpsUrl: model.httpsUrl.slice(0, 300),
      modelId: model.modelId.slice(0, 120),
      ready: model.ready,
    };
  }
  const optionalBool = (key: string): boolean | undefined | null => {
    const val = row[key];
    if (val === undefined) return undefined;
    if (typeof val !== "boolean") return null;
    return val;
  };
  const files = optionalBool("files");
  const rewind = optionalBool("rewind");
  const diffs = optionalBool("diffs");
  const pullRequests = optionalBool("pullRequests");
  if (files === null || rewind === null || diffs === null || pullRequests === null) {
    return null;
  }
  return {
    agents,
    projects,
    sandbox: row.sandbox,
    localModel,
    runnerVersion: row.runnerVersion.slice(0, 40),
    protocolVersion: row.protocolVersion,
    ...(files !== undefined ? { files } : {}),
    ...(rewind !== undefined ? { rewind } : {}),
    ...(diffs !== undefined ? { diffs } : {}),
    ...(pullRequests !== undefined ? { pullRequests } : {}),
  };
};

export const bearerRunnerToken = (req: Request): string => {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? "";
};
