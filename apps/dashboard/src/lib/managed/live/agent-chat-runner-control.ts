/**
 * T42 — dispatch hosted workspace file controls through the paired runner (T08).
 *
 * Security invariants:
 * - Only the thread owner may invoke controls (`actorUserId === session.createdByUserId`).
 *   Being an org admin gives no access to another person's thread or computer.
 * - Never fall back to `session.createdByUserId` when `actorUserId` is missing.
 * - A thread with no paired runner still returns 409 (`hosted_execution_blocked`).
 * - Queued control commands expire at the end of the wait window (`CONTROL_WAIT_TIMEOUT_MS`,
 *   90s) on both the channel and the runner so late saves never execute after timeout.
 */
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_CONTROL_WAIT_TIMEOUT_MS,
  newControlRequestId,
  type ConsoleToRunnerEnvelope,
  type ConsoleToRunnerEvent,
  type GitAcceptConfigResult,
  type RunnerControlCommand,
  type RunnerControlGitConfigRefusal,
} from "clawql-agents";
import { Effect } from "effect";

import { testRequestSignal } from "@/lib/managed/test-request-signal";

import { takeRunnerControlResultEffect } from "@/lib/managed/live/agent-chat-runner-control-store";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  normalizeAgentChatChange,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  HOSTED_EXECUTION_BLOCKED_CODE,
  HOSTED_EXECUTION_BLOCKED_MESSAGE,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import { enqueueRunnerCommandEffect, RunnerChannelError } from "@/lib/managed/live/runner-channel";
import { getRunnerRecordEffect, isRunnerOnline } from "@/lib/managed/live/runners";

export type RunnerControlErrorStatus = 400 | 403 | 404 | 409 | 503;

export class RunnerControlError extends Error {
  readonly status: RunnerControlErrorStatus;
  readonly code?: string;
  readonly gitConfigRefused?: RunnerControlGitConfigRefusal;
  constructor(
    status: RunnerControlErrorStatus,
    message: string,
    code?: string,
    gitConfigRefused?: RunnerControlGitConfigRefusal
  ) {
    super(message);
    this.name = "RunnerControlError";
    this.status = status;
    this.code = code;
    this.gitConfigRefused = gitConfigRefused;
  }
}

function parseGitConfigRefusalFromControlPayload(
  payloadJson: string | null | undefined
): RunnerControlGitConfigRefusal | null {
  if (!payloadJson) return null;
  try {
    const parsed = JSON.parse(payloadJson) as { gitConfigRefused?: unknown };
    const raw = parsed?.gitConfigRefused;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    const pendingConfigHash =
      typeof row.pendingConfigHash === "string" ? row.pendingConfigHash.trim() : "";
    if (!pendingConfigHash || !Array.isArray(row.changedSettings)) return null;
    const changedSettings = row.changedSettings
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .filter((item) => typeof item.key === "string" && item.key.trim() !== "")
      .map((item) => ({
        key: (item.key as string).trim(),
        before: typeof item.before === "string" ? item.before : null,
        after: typeof item.after === "string" ? item.after : null,
      }));
    if (changedSettings.length === 0) return null;
    return {
      reason: typeof row.reason === "string" ? row.reason : "Local git config changed.",
      pendingConfigHash,
      changedSettings,
    };
  } catch {
    return null;
  }
}

export const CONTROL_WAIT_TIMEOUT_MS = RUNNER_CONTROL_WAIT_TIMEOUT_MS;
export const RUNNER_CONTROL_DEFAULT_TIMEOUT_MS = CONTROL_WAIT_TIMEOUT_MS;
export const RUNNER_CONTROL_POLL_SCHEDULE_MS = [100, 150, 250, 350, 500] as const;

export function controlPollDelayMs(attempt: number, baseMs?: number): number {
  const index = Math.max(
    0,
    Math.min(Math.floor(attempt), RUNNER_CONTROL_POLL_SCHEDULE_MS.length - 1)
  );
  const scheduled = RUNNER_CONTROL_POLL_SCHEDULE_MS[index] ?? 500;
  if (baseMs === undefined || !Number.isFinite(baseMs) || baseMs <= 0) {
    return scheduled;
  }
  const ratio = scheduled / RUNNER_CONTROL_POLL_SCHEDULE_MS[0];
  return Math.min(500, Math.max(1, Math.round(baseMs * ratio)));
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });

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

function requiredRunnerCapability(command: RunnerControlCommand): {
  readonly key: "files" | "terminal" | "preview" | "rewind" | "diffs" | "pullRequests";
  readonly label: string;
} | null {
  switch (command.kind) {
    case "checkpoint.preview":
    case "checkpoint.rewind":
      return { key: "rewind", label: "rewind" };
    case "workspace.diff":
      return { key: "diffs", label: "workspace diffs" };
    case "pull_request.prepare":
    case "pull_request.push":
      return { key: "pullRequests", label: "pull requests" };
    case "terminal.open":
    case "terminal.input":
    case "terminal.resize":
    case "terminal.close":
      return { key: "terminal", label: "the terminal" };
    case "preview.status":
    case "preview.start":
    case "preview.dev_server.start":
    case "preview.navigate":
    case "preview.input":
    case "preview.resize":
    case "preview.capture":
    case "preview.close":
      return { key: "preview", label: "the preview browser" };
    case "workspace.files.list":
    case "workspace.file.read":
    case "workspace.file.write":
      return { key: "files", label: "workspace files" };
    case "git.accept_config":
      return null;
  }
}

function runnerErrorStatus(message: string): RunnerControlErrorStatus {
  if (/only the thread owner/i.test(message)) return 403;
  if (
    /changed since|stop the turn|session_not_loaded|no longer exists|command_expired|command_changed|terminal_closed|preview_closed/i.test(
      message
    )
  ) {
    return 409;
  }
  return 400;
}

export const requireRunnerSessionForControl = (input: {
  readonly session: AgentChatSession | null;
  readonly actorUserId: string;
}): {
  readonly runnerId: string;
  readonly session: AgentChatSession;
  readonly actorUserId: string;
} => {
  if (!input.session || input.session.deletedAt) {
    throw new RunnerControlError(404, "Session not found");
  }
  const actorUserId = input.actorUserId.trim();
  const owner = input.session.createdByUserId?.trim() ?? "";
  if (!actorUserId || !owner || owner !== actorUserId) {
    throw new RunnerControlError(403, "Only the thread owner may use this control.");
  }
  const runnerId = input.session.runnerId?.trim() ?? "";
  if (!runnerId) {
    throw new RunnerControlError(
      409,
      HOSTED_EXECUTION_BLOCKED_MESSAGE,
      HOSTED_EXECUTION_BLOCKED_CODE
    );
  }
  return { runnerId, session: input.session, actorUserId };
};

export const invokeRunnerControlEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession | null;
  readonly actorUserId: string;
  readonly command: RunnerControlCommand;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}): Effect.Effect<unknown, RunnerControlError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!isHostedExecutionBlocked(env)) {
      return yield* Effect.fail(
        new RunnerControlError(400, "Runner control is for hosted mode only.")
      );
    }
    const { runnerId, session, actorUserId } = yield* Effect.try({
      try: () =>
        requireRunnerSessionForControl({
          session: input.session,
          actorUserId: input.actorUserId,
        }),
      catch: (cause) =>
        cause instanceof RunnerControlError
          ? cause
          : new RunnerControlError(400, cause instanceof Error ? cause.message : String(cause)),
    });
    const runner = yield* getRunnerRecordEffect({ orgId: input.orgId, runnerId, env }).pipe(
      Effect.mapError((err) => new RunnerControlError(503, err.message))
    );
    if (!runner) {
      return yield* Effect.fail(new RunnerControlError(409, "Your computer is not connected."));
    }
    if (runner.ownerUserId !== actorUserId) {
      return yield* Effect.fail(
        new RunnerControlError(403, "Only the thread owner may use this control.")
      );
    }
    if (runner.revokedAt || !isRunnerOnline(runner, new Date())) {
      return yield* Effect.fail(new RunnerControlError(409, "Your computer is offline."));
    }
    const cap = requiredRunnerCapability(input.command);
    if (cap && runner.capabilities?.[cap.key] !== true) {
      return yield* Effect.fail(
        new RunnerControlError(409, `Update the runner on your computer to use ${cap.label}.`)
      );
    }
    const timeoutMs = input.timeoutMs ?? CONTROL_WAIT_TIMEOUT_MS;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + timeoutMs).toISOString();
    const requestId = newControlRequestId();
    yield* enqueueRunnerCommandEffect({
      orgId: input.orgId,
      runnerId,
      env,
      now,
      ttlMs: timeoutMs,
      envelope: commandEnvelope(session.id, {
        type: "control.invoke",
        requestId,
        ownerUserId: actorUserId,
        expiresAt,
        ttlRemainingMs: timeoutMs,
        command: input.command,
      }),
    }).pipe(
      Effect.mapError((err: RunnerChannelError) => {
        const status: RunnerControlErrorStatus =
          err.status === 400 || err.status === 403 || err.status === 409 || err.status === 503
            ? err.status
            : 503;
        return new RunnerControlError(
          status,
          String(err.body.error ?? "Could not reach your computer")
        );
      })
    );
    const deadline = now.getTime() + timeoutMs;
    let attempt = 0;
    const signal = testRequestSignal.getStore();
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return yield* Effect.fail(new RunnerControlError(409, "The request ended."));
      }
      const row = yield* takeRunnerControlResultEffect({
        orgId: input.orgId,
        runnerId,
        requestId,
        env,
      }).pipe(Effect.mapError((err) => new RunnerControlError(503, err.message)));
      if (row) {
        if (!row.ok) {
          const message = row.error ?? "Control failed on your computer.";
          const gitConfigRefused = parseGitConfigRefusalFromControlPayload(row.payloadJson);
          if (gitConfigRefused) {
            yield* mutateAgentChatJournalEffect({
              orgId: input.orgId,
              env,
              mutate: (sessions) => {
                const current = sessions.find((s) => s.id === session.id);
                if (!current) return { sessions, result: null };
                const next: AgentChatSession = {
                  ...current,
                  pendingGitConfigChange: {
                    reason: gitConfigRefused.reason,
                    pendingConfigHash: gitConfigRefused.pendingConfigHash,
                    changedSettings: gitConfigRefused.changedSettings,
                    detectedAt: new Date().toISOString(),
                  },
                  updatedAt: new Date().toISOString(),
                };
                return {
                  sessions: replaceAgentChatSession(sessions, next),
                  result: next,
                };
              },
            }).pipe(Effect.orElseSucceed(() => null));
            return yield* Effect.fail(
              new RunnerControlError(409, message, "git_config_refused", gitConfigRefused)
            );
          }
          return yield* Effect.fail(new RunnerControlError(runnerErrorStatus(message), message));
        }
        if (row.payloadJson) {
          return yield* Effect.try({
            try: () => JSON.parse(row.payloadJson as string) as unknown,
            catch: () => new RunnerControlError(503, "Invalid response from your computer."),
          });
        }
        return null;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const delayMs = Math.min(controlPollDelayMs(attempt, input.pollIntervalMs), remaining);
      attempt += 1;
      yield* Effect.promise(() => sleep(delayMs, signal));
    }
    return yield* Effect.fail(new RunnerControlError(409, "Your computer did not respond."));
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

export const acceptAgentChatGitConfigEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly expectedConfigHash: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}): Effect.Effect<
  {
    readonly session: AgentChatSession;
    readonly acceptedKeys: readonly string[];
    readonly configHash: string;
  },
  RunnerControlError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const expectedConfigHash = input.expectedConfigHash.trim();
    if (!expectedConfigHash) {
      return yield* Effect.fail(
        new RunnerControlError(400, "expectedConfigHash is required to accept git config changes.")
      );
    }
    const session = yield* loadSessionForRunnerControlEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    }).pipe(Effect.mapError((err) => new RunnerControlError(503, err.message)));

    const raw = (yield* invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId: input.actorUserId,
      command: {
        kind: "git.accept_config",
        expectedConfigHash,
      },
      env,
      timeoutMs: input.timeoutMs,
      pollIntervalMs: input.pollIntervalMs,
    })) as Partial<GitAcceptConfigResult> | null;

    const acceptedKeys = Array.isArray(raw?.acceptedKeys)
      ? raw.acceptedKeys.filter((item): item is string => typeof item === "string" && Boolean(item))
      : [];
    const configHash =
      typeof raw?.configHash === "string" && raw.configHash.trim()
        ? raw.configHash.trim()
        : expectedConfigHash;
    const refreshedChanges = Array.isArray(raw?.changes)
      ? raw.changes.map((row) =>
          normalizeAgentChatChange({
            path: row.path,
            status: row.status,
            diff: row.diff,
            authoredBy: "agent",
          })
        )
      : null;

    const updated = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === input.sessionId);
        if (!current) return { sessions, result: null };
        const detail =
          acceptedKeys.length > 0
            ? `Thread owner accepted local git config changes (${acceptedKeys.join(", ")}).`
            : "Thread owner accepted the updated local git config.";
        const withActivity = appendAgentChatActivity(
          current,
          "status",
          "Git config change accepted",
          detail
        );
        const next: AgentChatSession = {
          ...withActivity,
          pendingGitConfigChange: null,
          ...(refreshedChanges !== null ? { changes: refreshedChanges } : {}),
          updatedAt: new Date().toISOString(),
        };
        return {
          sessions: replaceAgentChatSession(sessions, next),
          result: next,
        };
      },
    }).pipe(Effect.mapError((err) => new RunnerControlError(503, err.message)));

    if (!updated) {
      return yield* Effect.fail(new RunnerControlError(404, "Session not found"));
    }
    return { session: updated, acceptedKeys, configHash };
  });

export async function acceptAgentChatGitConfig(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly expectedConfigHash: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}): Promise<{
  readonly session: AgentChatSession;
  readonly acceptedKeys: readonly string[];
  readonly configHash: string;
}> {
  return Effect.runPromise(acceptAgentChatGitConfigEffect(input));
}
