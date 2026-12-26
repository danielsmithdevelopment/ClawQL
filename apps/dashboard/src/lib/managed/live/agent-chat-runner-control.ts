/**
 * T42 — route rewind, diffs, files, and PR push through the paired runner (T08).
 */
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  newControlRequestId,
  type ConsoleToRunnerEnvelope,
  type ConsoleToRunnerEvent,
} from "clawql-agents";
import { Effect } from "effect";

import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import {
  enqueueRunnerCommandEffect,
  RunnerChannelError,
  type RunnerRecord,
} from "@/lib/managed/live/runner-channel";
import {
  getRunnerRecordEffect,
  isRunnerOnline,
} from "@/lib/managed/live/runners";
import {
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { readControlResultEffect } from "@/lib/managed/live/agent-chat-runner-control-store";

export class RunnerControlError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "RunnerControlError";
    this.status = status;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const commandEnvelope = (
  sessionId: string,
  event: ConsoleToRunnerEvent
): ConsoleToRunnerEnvelope => ({
  protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  direction: "console_to_runner",
  sessionId,
  seq: 0,
  at: new Date().toISOString(),
  event,
});

export const requireRunnerSessionForControl = (input: {
  readonly session: AgentChatSession | null;
  readonly actorUserId: string;
}): { readonly runnerId: string; readonly session: AgentChatSession } => {
  if (!input.session) {
    throw new RunnerControlError(404, "Session not found");
  }
  const owner = input.session.createdByUserId?.trim() ?? "";
  if (!owner || owner !== input.actorUserId.trim()) {
    throw new RunnerControlError(403, "Only the thread owner may use this control.");
  }
  const runnerId = input.session.runnerId?.trim() ?? "";
  if (!runnerId) {
    throw new RunnerControlError(409, "This thread has no paired computer.");
  }
  return { runnerId, session: input.session };
};

export const invokeRunnerControlEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly actorUserId: string;
  readonly command: Extract<ConsoleToRunnerEvent, { type: "control.invoke" }>["command"];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}): Effect.Effect<unknown, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!isHostedExecutionBlocked(env)) {
      return yield* Effect.fail(new Error("Runner control is for hosted mode only."));
    }
    const { runnerId } = requireRunnerSessionForControl({
      session: input.session,
      actorUserId: input.actorUserId,
    });
    const runner = yield* getRunnerRecordEffect({ orgId: input.orgId, runnerId, env }).pipe(
      Effect.mapError((e) => new RunnerControlError(503, e.message))
    );
    if (!runner || !isRunnerOnline(runner)) {
      return yield* Effect.fail(new RunnerControlError(409, "Your computer is offline."));
    }
  const requestId = newControlRequestId();
    yield* enqueueRunnerCommandEffect({
      orgId: input.orgId,
      runnerId,
      env,
      envelope: commandEnvelope(input.session.id, {
        type: "control.invoke",
        requestId,
        ownerUserId: input.actorUserId.trim(),
        command: input.command,
      }),
    }).pipe(
      Effect.mapError((err: RunnerChannelError) => new RunnerControlError(err.status, String(err.body.error ?? "Could not reach your computer")))
    );
    const deadline = Date.now() + (input.timeoutMs ?? 90_000);
    while (Date.now() < deadline) {
      const row = yield* readControlResultEffect({
        orgId: input.orgId,
        runnerId,
        requestId,
        env,
      });
      if (row) {
        if (!row.ok) {
          return yield* Effect.fail(new Error(row.error ?? "Control failed on your computer."));
        }
        if (row.payloadJson) {
          try {
            return JSON.parse(row.payloadJson) as unknown;
          } catch {
            return yield* Effect.fail(new Error("Invalid response from your computer."));
          }
        }
        return null;
      }
      yield* Effect.promise(() => sleep(300));
    }
    return yield* Effect.fail(new Error("Your computer did not respond."));
  });

export const loadSessionForRunnerControlEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession | null, Error> =>
  getAgentChatSessionEffect({
    id: input.sessionId,
    orgId: input.orgId,
    env: input.env,
  });