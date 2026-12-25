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

import { applyRunnerEnvelopeToSession } from "@/lib/managed/live/agent-chat-turn/recovery";
import { saveSession } from "@/lib/managed/live/agent-chat-turn/save";
import {
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  clearAgentChatPartialEffect,
  noteAgentChatDeltaEffect,
} from "@/lib/managed/live/runner-channel-partials";
import { authenticateRunnerTokenEffect, type RunnerRecord } from "@/lib/managed/live/runners";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { RunnerRecord as RunnerCapabilities } from "@/lib/managed/live/runner-types";

export const RUNNER_COMMAND_TTL_MS = 10 * 60 * 1000;
export const RUNNER_COMMAND_LIMIT = 200;
export const RUNNER_EVENT_MAX_BYTES = 256 * 1024;
export const RUNNER_REQUEST_MAX_BYTES = 1024 * 1024;
export const RUNNER_POLL_WAIT_MS = 25_000;
export const RUNNER_POLL_INTERVAL_MS = 300;
export const RUNNER_NO_RESPONSE = "Your computer did not respond.";

export class RunnerChannelError extends Data.TaggedError("RunnerChannelError")<{
  readonly status: 400 | 401 | 403 | 409 | 413;
  readonly body: Record<string, unknown>;
}> {}

type QueuedCommand = {
  readonly seq: number;
  readonly commandId: string;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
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
      () => new RunnerChannelError({ status: 400, body: { error: "Unknown computer" } })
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
      new RunnerChannelError({ status: 400, body: { error: "Could not read the channel" } }),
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

export const expireRunnerCommandsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    const now = input.now ?? new Date();
    const expired: string[] = [];
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current) => {
          const file = asCommands(current);
          const kept: QueuedCommand[] = [];
          for (const command of file.commands) {
            if (Date.parse(command.expiresAt) <= now.getTime()) expired.push(command.sessionId);
            else kept.push(command);
          }
          return { nextSeq: file.nextSeq, commands: kept };
        }),
      catch: () =>
        new RunnerChannelError({ status: 400, body: { error: "Could not update the channel" } }),
    });
    for (const sessionId of new Set(expired)) {
      yield* failTurnEffect({ orgId: input.orgId, sessionId, env: input.env });
    }
  });

export const enqueueRunnerCommandEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly envelope: ConsoleToRunnerEnvelope;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<QueuedCommand, RunnerChannelError> =>
  Effect.gen(function* () {
    yield* expireRunnerCommandsEffect(input);
    const session = yield* getAgentChatSessionEffect({
      id: input.envelope.sessionId,
      orgId: input.orgId,
      env: input.env,
    }).pipe(
      Effect.mapError(() => new RunnerChannelError({ status: 403, body: { error: "Forbidden" } }))
    );
    if (!session || session.runnerId !== input.runnerId) {
      return yield* Effect.fail(
        new RunnerChannelError({ status: 403, body: { error: "Forbidden" } })
      );
    }
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    const now = input.now ?? new Date();
    let queued: QueuedCommand | null = null;
    let full = false;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(path, (current) => {
          const file = asCommands(current);
          full = file.commands.length >= RUNNER_COMMAND_LIMIT;
          if (full) return { nextSeq: file.nextSeq, commands: file.commands };
          queued = {
            seq: file.nextSeq,
            commandId: `cmd_${randomBytes(8).toString("hex")}`,
            sessionId: input.envelope.sessionId,
            createdAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + RUNNER_COMMAND_TTL_MS).toISOString(),
            envelope: { ...input.envelope, seq: file.nextSeq },
          };
          return { nextSeq: file.nextSeq + 1, commands: [...file.commands, queued] };
        }),
      catch: () =>
        new RunnerChannelError({ status: 400, body: { error: "Could not queue the command" } }),
    });
    if (full || !queued) {
      return yield* Effect.fail(
        new RunnerChannelError({ status: 400, body: { error: "Too many waiting commands" } })
      );
    }
    return queued;
  });

export const acknowledgeAndListRunnerCommandsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly ack: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<readonly QueuedCommand[], RunnerChannelError> =>
  Effect.gen(function* () {
    yield* expireRunnerCommandsEffect(input);
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    if (input.ack != null && Number.isFinite(input.ack)) {
      const ack = input.ack;
      yield* Effect.tryPromise({
        try: () =>
          updateJsonObject(path, (current) => {
            const file = asCommands(current);
            return {
              nextSeq: file.nextSeq,
              commands: file.commands.filter((command) => command.seq > ack),
            };
          }),
        catch: () =>
          new RunnerChannelError({ status: 400, body: { error: "Could not update the channel" } }),
      });
    }
    const raw = yield* readJsonEffect(path);
    return asCommands(raw).commands;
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
      while (true) {
        const auth = await Effect.runPromise(
          authenticateRunnerTokenEffect({ token: input.token, env, touch: false })
        ).catch(() => null);
        if (!auth) {
          throw new RunnerChannelError({ status: 401, body: { error: "Pairing failed" } });
        }
        const commands = await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId: auth.orgId,
            runnerId: auth.runner.id,
            ack: input.ack,
            env,
          })
        );
        if (commands.length > 0 || Date.now() >= deadline) {
          await Effect.runPromise(
            authenticateRunnerTokenEffect({ token: input.token, env, touch: true })
          ).catch(() => {
            throw new RunnerChannelError({ status: 401, body: { error: "Pairing failed" } });
          });
          return commands;
        }
        await sleep(RUNNER_POLL_INTERVAL_MS);
      }
    },
    catch: (cause) =>
      cause instanceof RunnerChannelError
        ? cause
        : new RunnerChannelError({ status: 401, body: { error: "Pairing failed" } }),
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
      }).pipe(Effect.orElseSucceed(() => null));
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
      const last = cursor.sessions[envelope.sessionId] ?? 0;
      if (envelope.seq <= last) continue;
      if (envelope.seq !== last + 1) {
        return { ok: false as const, expectedSeq: last + 1 };
      }
      yield* applyOneEventEffect({
        orgId: input.orgId,
        session,
        envelope,
        env: input.env,
      });
      const path = yield* channelPathEffect({
        orgId: input.orgId,
        runnerId: input.runner.id,
        file: "events-cursor.json",
      });
      yield* Effect.tryPromise({
        try: () =>
          updateJsonObject(path, (current) => {
            const file = asCursor(current);
            return { sessions: { ...file.sessions, [envelope.sessionId]: envelope.seq } };
          }),
        catch: () =>
          new RunnerChannelError({ status: 400, body: { error: "Could not update the channel" } }),
      });
      applied += 1;
    }
    return { ok: true as const, applied };
  });

const applyOneEventEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly envelope: SessionEnvelope;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    if (input.envelope.direction !== "runner_to_console") return;
    const event = input.envelope.event;
    if (event.type === "message.delta") {
      yield* noteAgentChatDeltaEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        messageId: event.id,
        textDelta: event.textDelta,
        env: input.env,
      }).pipe(
        Effect.mapError(
          () => new RunnerChannelError({ status: 400, body: { error: "Could not save the reply" } })
        )
      );
      return;
    }
    const latest = yield* getAgentChatSessionEffect({
      id: input.session.id,
      orgId: input.orgId,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => input.session));
    const next = applyRunnerEnvelopeToSession(latest ?? input.session, input.envelope);
    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, input.env ?? process.env, next),
      catch: () =>
        new RunnerChannelError({ status: 400, body: { error: "Could not save the reply" } }),
    });
    if (event.type === "message.append") {
      yield* clearAgentChatPartialEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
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
  return {
    agents,
    projects,
    sandbox: row.sandbox,
    localModel,
    runnerVersion: row.runnerVersion.slice(0, 40),
    protocolVersion: row.protocolVersion,
  };
};

export const bearerRunnerToken = (req: Request): string => {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? "";
};
