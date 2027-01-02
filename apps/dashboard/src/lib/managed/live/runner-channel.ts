/**
 * Long-poll command and event channel for a paired computer (T08).
 *
 * One folder per runner: `Dashboard/runner-channel/<runnerId>/`.
 * Commands stay until the runner acknowledges them. Events apply in order.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import { recordCrossOrgRefusalMetric } from "clawql-api";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_TERMINAL_IDLE_TIMEOUT_MS,
  RUNNER_TERMINAL_POLL_INTERVAL_MS,
  decodeSessionEnvelopeEffect,
  type ConsoleToRunnerEnvelope,
  type RunnerControlCommand,
  type RunnerToConsoleEnvelope,
  type SessionEnvelope,
} from "clawql-agents";
import {
  CONNECTION_SECRETS_ENC_PREFIX,
  agentSessionOrgAad,
  decryptConnectionSecret,
  deleteJsonObjectFile,
  deletePostgresJsonObject,
  encryptConnectionSecret,
  listPostgresJsonStatePaths,
  readJsonObjectFile,
  resolveStateHome,
  resolveStateNamespace,
  shouldUsePostgresJsonState,
  stateSystemDatabaseUrl,
  updateJsonObject,
  writeJsonObjectFileAtomic,
} from "clawql-core";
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
  isRunnerOnline,
  listRunnersEffect,
  RunnerStoreError,
  type RunnerRecord,
} from "@/lib/managed/live/runners";
import { PENDING_ORG_WIPE_TTL_MS } from "clawql-payments";
import { persistRunnerHostedCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import {
  rememberRunnerControlResultEffect,
  sweepExpiredControlResultsEffect,
} from "@/lib/managed/live/agent-chat-runner-control-store";
import {
  appendHostedTerminalOutputEffect,
  recordHostedTerminalClosedEffect,
  sweepPendingTerminalCleanupsEffect,
} from "@/lib/managed/live/agent-chat-terminal-store";
import {
  clearPreviewFrameEffect,
  rememberPreviewFrameEffect,
  sweepExpiredPreviewFramesEffect,
} from "@/lib/managed/live/agent-chat-preview-ephemeral";
import {
  readHostedPreviewStateEffect,
  recordHostedPreviewClosedEffect,
} from "@/lib/managed/live/agent-chat-preview-store";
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
export { RUNNER_TERMINAL_POLL_INTERVAL_MS };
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

type StoredQueuedCommand = QueuedCommand & {
  /** AES-256-GCM encrypted JSON of `envelope.event.command` for `control.invoke` commands. */
  readonly encryptedCommand?: string;
};

type CommandsFile = {
  readonly nextSeq: number;
  readonly commands: StoredQueuedCommand[];
  /** T42: sessionId -> ISO expiry while an interactive terminal is open (enables 50 ms polling). */
  readonly activeTerminals?: Record<string, string>;
};

function controlCommandAad(
  orgId: string,
  runnerId: string,
  commandId: string
): { readonly orgId: string; readonly accountId: string } {
  return {
    orgId: agentSessionOrgAad(orgId),
    accountId: `runner-control-command:${runnerId}:${commandId}`,
  };
}

/**
 * Encrypt `control.invoke` command payloads (typed terminal passwords, file
 * contents, paths) before persisting to `commands.json` / Postgres.
 */
function encryptQueuedCommandForStorage(
  command: QueuedCommand,
  orgId: string,
  runnerId: string,
  env: NodeJS.ProcessEnv
): StoredQueuedCommand {
  if (command.envelope.event.type !== "control.invoke") return command;
  const { command: innerCommand, ...eventMeta } = command.envelope.event;
  const encryptedCommand = encryptConnectionSecret(
    JSON.stringify(innerCommand),
    env,
    controlCommandAad(orgId, runnerId, command.commandId)
  );
  return {
    ...command,
    encryptedCommand,
    envelope: {
      ...command.envelope,
      event: eventMeta as unknown as ConsoleToRunnerEnvelope["event"],
    },
  };
}

function decryptQueuedCommandForDelivery(
  stored: StoredQueuedCommand,
  orgId: string,
  runnerId: string,
  env: NodeJS.ProcessEnv
): QueuedCommand {
  if (stored.envelope.event.type !== "control.invoke") {
    return stored;
  }
  const { encryptedCommand, ...base } = stored;
  if (
    typeof encryptedCommand === "string" &&
    encryptedCommand.startsWith(CONNECTION_SECRETS_ENC_PREFIX)
  ) {
    const plain = decryptConnectionSecret(
      encryptedCommand,
      env,
      controlCommandAad(orgId, runnerId, stored.commandId)
    );
    const parsed = JSON.parse(plain) as RunnerControlCommand;
    return {
      ...base,
      envelope: {
        ...stored.envelope,
        event: {
          ...stored.envelope.event,
          command: parsed,
        },
      },
    };
  }
  return base;
}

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

const parseActiveTerminals = (raw: unknown): Record<string, string> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && key.trim()) out[key] = value;
  }
  return out;
};

const pruneActiveTerminals = (
  active: Record<string, string> | undefined,
  nowMs: number
): Record<string, string> => {
  if (!active) return {};
  const next: Record<string, string> = {};
  for (const [sessionId, expiresAt] of Object.entries(active)) {
    const ts = Date.parse(expiresAt);
    if (Number.isFinite(ts) && ts > nowMs) {
      next[sessionId] = expiresAt;
    }
  }
  return next;
};

const hasActiveTerminalNow = (
  active: Record<string, string> | undefined,
  nowMs: number
): boolean => {
  if (!active) return false;
  for (const expiresAt of Object.values(active)) {
    const ts = Date.parse(expiresAt);
    if (Number.isFinite(ts) && ts > nowMs) return true;
  }
  return false;
};

export const runnerPollIntervalMs = (hasActiveTerminal: boolean): number =>
  hasActiveTerminal ? RUNNER_TERMINAL_POLL_INTERVAL_MS : RUNNER_POLL_INTERVAL_MS;

const serializeCommandsFile = (
  nextSeq: number,
  commands: StoredQueuedCommand[],
  activeTerminals: Record<string, string>
): Record<string, unknown> => ({
  nextSeq,
  commands,
  ...(Object.keys(activeTerminals).length > 0 ? { activeTerminals } : {}),
});

const asCommands = (raw: Record<string, unknown> | null): CommandsFile => {
  const nextSeq = typeof raw?.nextSeq === "number" && raw.nextSeq >= 1 ? raw.nextSeq : 1;
  const commands = Array.isArray(raw?.commands) ? (raw.commands as StoredQueuedCommand[]) : [];
  const activeTerminals = parseActiveTerminals(raw?.activeTerminals);
  return { nextSeq, commands, activeTerminals };
};

const asCursor = (raw: Record<string, unknown> | null): CursorFile => {
  const sessions =
    raw?.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)
      ? (raw.sessions as Record<string, number>)
      : {};
  return { sessions };
};

const readJsonEffect = (
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<Record<string, unknown> | null, RunnerChannelError> =>
  Effect.tryPromise({
    try: () => readJsonObjectFile(path, env),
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
    if (session.status === "blocked" && session.reason === RUNNER_NO_RESPONSE) return;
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

export type WatchedRunnerDeadline = {
  readonly orgId: string;
  readonly runnerId: string;
  readonly nextExpiresAt: string;
  readonly updatedAt: string;
};

const RUNNER_WATCH_PREFIX = "Dashboard/runner-channel-watch/";

const watchedRunners = new Map<
  string,
  { orgId: string; runnerId: string; env?: NodeJS.ProcessEnv }
>();
/**
 * Tracks the last deadline written/observed in Postgres per runner so idle
 * runners polling every 300 ms skip redundant database writes completely.
 */
const lastSyncedWatchDeadline = new Map<string, string | null>();
let expireTimer: ReturnType<typeof setInterval> | null = null;
let sweeperEnv: NodeJS.ProcessEnv | undefined;

const commandTtlMs = (env: NodeJS.ProcessEnv): number => {
  const raw = Number(env.CLAWQL_RUNNER_COMMAND_TTL_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : RUNNER_COMMAND_TTL_MS;
};

const expireIntervalMs = (env: NodeJS.ProcessEnv): number => {
  const raw = Number(env.CLAWQL_RUNNER_EXPIRE_INTERVAL_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
};

function runnerWatchStorePath(runnerId: string, env: NodeJS.ProcessEnv): string {
  return join(resolveStateHome(env), "Dashboard", "runner-channel-watch", `${runnerId}.json`);
}

function shouldUseSharedRunnerWatch(
  env: NodeJS.ProcessEnv,
  runnerId = "rnr_0000000000000000"
): boolean {
  if (!stateSystemDatabaseUrl(env)) return false;
  return shouldUsePostgresJsonState(runnerWatchStorePath(runnerId, env), env);
}

function asWatchedRunnerDeadline(
  raw: Record<string, unknown> | null
): WatchedRunnerDeadline | null {
  if (!raw) return null;
  if (
    typeof raw.orgId === "string" &&
    typeof raw.runnerId === "string" &&
    typeof raw.nextExpiresAt === "string"
  ) {
    return {
      orgId: raw.orgId,
      runnerId: raw.runnerId,
      nextExpiresAt: raw.nextExpiresAt,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : raw.nextExpiresAt,
    };
  }
  return null;
}

function earliestExpirableDeadline(commands: readonly QueuedCommand[]): string | null {
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestIso: string | null = null;
  for (const command of commands) {
    if (command.persist === true) continue;
    const ts = Date.parse(command.expiresAt);
    if (Number.isFinite(ts) && ts < earliestMs) {
      earliestMs = ts;
      earliestIso = command.expiresAt;
    }
  }
  return earliestIso;
}

const syncSharedRunnerWatchEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly nextExpiresAt: string | null;
  /** True when this call mutated commands.json so Postgres must reflect the new deadline. */
  readonly force?: boolean;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!runnerIdOk(input.runnerId) || !shouldUseSharedRunnerWatch(env, input.runnerId)) return;
    const cacheKey = `${resolveStateNamespace(env)}:${input.orgId}:${input.runnerId}`;
    const hasCached = lastSyncedWatchDeadline.has(cacheKey);
    const cached = lastSyncedWatchDeadline.get(cacheKey);
    if (!input.force && hasCached && cached === input.nextExpiresAt) {
      return;
    }
    const path = runnerWatchStorePath(input.runnerId, env);
    const updatedAt = (input.now ?? new Date()).toISOString();
    yield* Effect.tryPromise({
      try: async () => {
        if (input.nextExpiresAt === null) {
          if (!input.force && !hasCached) {
            const existing = await readJsonObjectFile(path, env);
            if (!existing) {
              lastSyncedWatchDeadline.set(cacheKey, null);
              return;
            }
          }
          await deletePostgresJsonObject(path, env);
          lastSyncedWatchDeadline.set(cacheKey, null);
          return;
        }
        await writeJsonObjectFileAtomic(
          path,
          {
            orgId: input.orgId,
            runnerId: input.runnerId,
            nextExpiresAt: input.nextExpiresAt,
            updatedAt,
          },
          { env }
        );
        lastSyncedWatchDeadline.set(cacheKey, input.nextExpiresAt);
      },
      catch: (err) => (err instanceof Error ? err : new Error(String(err))),
    }).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          console.error(`[runner-channel] shared watch sync failed: ${err.message || String(err)}`);
        })
      )
    );
  });

/** List runners currently tracked for offline command expiry. */
export const listWatchedRunnersEffect = (input?: {
  readonly orgId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly WatchedRunnerDeadline[]> =>
  Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const filterOrg = input?.orgId?.trim() || null;
    if (shouldUseSharedRunnerWatch(env)) {
      const home = resolveStateHome(env);
      const paths = yield* Effect.tryPromise({
        try: () => listPostgresJsonStatePaths(env),
        catch: () => [] as string[],
      }).pipe(Effect.orElseSucceed(() => [] as string[]));
      const watchPaths = paths.filter((rel) => rel.startsWith(RUNNER_WATCH_PREFIX));
      const rows: WatchedRunnerDeadline[] = [];
      for (const rel of watchPaths) {
        const raw = yield* Effect.tryPromise({
          try: () => readJsonObjectFile(join(home, rel), env),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        const parsed = asWatchedRunnerDeadline(raw);
        if (!parsed) continue;
        if (filterOrg && parsed.orgId !== filterOrg) continue;
        rows.push(parsed);
      }
      return rows;
    }
    const local: WatchedRunnerDeadline[] = [];
    for (const row of watchedRunners.values()) {
      if (filterOrg && row.orgId !== filterOrg) continue;
      local.push({
        orgId: row.orgId,
        runnerId: row.runnerId,
        nextExpiresAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      });
    }
    return local;
  });

/** Test helper. */
export const watchedRunnerCountForTests = (): number => watchedRunners.size;

/** Test helper. */
export const resetRunnerChannelTimersForTests = (): void => {
  if (expireTimer) clearInterval(expireTimer);
  expireTimer = null;
  sweeperEnv = undefined;
  watchedRunners.clear();
  lastSyncedWatchDeadline.clear();
};

/**
 * Start the periodic offline-runner command expiry sweeper if not already active.
 * In Postgres mode, ticks sweep the shared watch store so any replica expires
 * overdue commands even if the enqueueing replica died.
 */
export const ensureRunnerExpirySweeperStarted = (env: NodeJS.ProcessEnv = process.env): void => {
  // Copy the values. A later test can put CLAWQL_HOME back, and a sweep that is
  // still writing must keep the home and database URL it started with.
  sweeperEnv = { ...env };
  if (expireTimer) return;
  expireTimer = setInterval(() => {
    const activeEnv = sweeperEnv ?? process.env;
    if (shouldUseSharedRunnerWatch(activeEnv)) {
      void Effect.runPromise(sweepExpiredRunnerCommandsEffect({ env: activeEnv })).catch(
        () => undefined
      );
      return;
    }
    for (const row of watchedRunners.values()) {
      void Effect.runPromise(
        expireRunnerCommandsEffect({ ...row, env: row.env ?? activeEnv })
      ).catch(() => undefined);
    }
    void Effect.runPromise(sweepExpiredControlResultsEffect({ env: activeEnv })).catch(
      () => undefined
    );
    void Effect.runPromise(sweepPendingTerminalCleanupsEffect({ env: activeEnv })).catch(
      () => undefined
    );
  }, expireIntervalMs(env));
  expireTimer.unref?.();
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
  ensureRunnerExpirySweeperStarted(env);
};

export const expireRunnerCommandsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    const now = input.now ?? new Date();
    const raw = yield* readJsonEffect(path, env);
    if (!raw) {
      watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
      yield* syncSharedRunnerWatchEffect({
        orgId: input.orgId,
        runnerId: input.runnerId,
        nextExpiresAt: null,
        now,
        env,
      });
      return;
    }
    const file = asCommands(raw);
    const expired = file.commands.filter(
      (command) => command.persist !== true && Date.parse(command.expiresAt) <= now.getTime()
    );
    if (expired.length === 0) {
      if (file.commands.length === 0) watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
      const nextDeadline = earliestExpirableDeadline(file.commands);
      if (!nextDeadline) {
        yield* syncSharedRunnerWatchEffect({
          orgId: input.orgId,
          runnerId: input.runnerId,
          nextExpiresAt: null,
          now,
          env,
        });
      }
      return;
    }
    let removedExpired: QueuedCommand[] = [];
    let remainingCount = 0;
    let nextDeadline: string | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            removedExpired = [];
            const latest = asCommands(current);
            const kept: QueuedCommand[] = [];
            for (const command of latest.commands) {
              if (command.persist === true || Date.parse(command.expiresAt) > now.getTime()) {
                kept.push(command);
              } else {
                removedExpired.push(command);
              }
            }
            remainingCount = kept.length;
            nextDeadline = earliestExpirableDeadline(kept);
            return serializeCommandsFile(
              latest.nextSeq,
              kept,
              pruneActiveTerminals(latest.activeTerminals, now.getTime())
            );
          },
          env
        ),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
    const failedTurnSessions = new Set(
      removedExpired
        .filter((command) => command.envelope.event.type !== "control.invoke")
        .map((command) => command.sessionId)
    );
    for (const sessionId of failedTurnSessions) {
      yield* failTurnEffect({ orgId: input.orgId, sessionId, env: input.env });
    }
    if (remainingCount === 0) watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
    yield* syncSharedRunnerWatchEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      nextExpiresAt: nextDeadline,
      force: true,
      now,
      env,
    });
  });

/**
 * Sweep overdue offline-runner commands across all watched runners (or one org).
 * In Postgres mode, reads per-runner `Dashboard/runner-channel-watch/<runnerId>.json`
 * entries so Server B expires commands enqueued by Server A even after Server A died.
 */
export const sweepExpiredRunnerCommandsEffect = (input?: {
  readonly orgId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<{
  readonly checked: number;
  readonly expiredRunners: number;
  readonly expiredControlResults: number;
  readonly cleanedUpTerminals: number;
  readonly expiredPreviewFrames: number;
}> =>
  Effect.gen(function* () {
    const env = input?.env ?? process.env;
    const now = input?.now ?? new Date();
    const filterOrg = input?.orgId?.trim() || null;

    if (shouldUseSharedRunnerWatch(env)) {
      const watched = yield* listWatchedRunnersEffect({ orgId: filterOrg ?? undefined, env });
      const due = watched.filter((row) => {
        const ts = Date.parse(row.nextExpiresAt);
        return !Number.isFinite(ts) || ts <= now.getTime();
      });
      let expiredRunners = 0;
      for (const row of due) {
        const ok = yield* expireRunnerCommandsEffect({
          orgId: row.orgId,
          runnerId: row.runnerId,
          env,
          now,
        }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false))
        );
        if (ok) expiredRunners += 1;
      }
      const expiredControlResults = yield* sweepExpiredControlResultsEffect({
        orgId: filterOrg ?? undefined,
        env,
        now,
      }).pipe(Effect.orElseSucceed(() => 0));
      const cleanedUpTerminals = yield* sweepPendingTerminalCleanupsEffect({
        orgId: filterOrg ?? undefined,
        env,
        now,
      }).pipe(Effect.orElseSucceed(() => 0));
      const expiredPreviewFrames = yield* sweepExpiredPreviewFramesEffect({
        orgId: filterOrg ?? undefined,
        nowMs: now.getTime(),
        env,
      }).pipe(Effect.orElseSucceed(() => 0));
      return {
        checked: watched.length,
        expiredRunners,
        expiredControlResults,
        cleanedUpTerminals,
        expiredPreviewFrames,
      };
    }

    let checked = 0;
    let expiredRunners = 0;
    for (const row of [...watchedRunners.values()]) {
      if (filterOrg && row.orgId !== filterOrg) continue;
      checked += 1;
      const ok = yield* expireRunnerCommandsEffect({
        orgId: row.orgId,
        runnerId: row.runnerId,
        env: row.env ?? env,
        now,
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false))
      );
      if (ok) expiredRunners += 1;
    }
    const expiredControlResults = yield* sweepExpiredControlResultsEffect({
      orgId: filterOrg ?? undefined,
      env,
      now,
    }).pipe(Effect.orElseSucceed(() => 0));
    const cleanedUpTerminals = yield* sweepPendingTerminalCleanupsEffect({
      orgId: filterOrg ?? undefined,
      env,
      now,
    }).pipe(Effect.orElseSucceed(() => 0));
    const expiredPreviewFrames = yield* sweepExpiredPreviewFramesEffect({
      orgId: filterOrg ?? undefined,
      nowMs: now.getTime(),
      env,
    }).pipe(Effect.orElseSucceed(() => 0));
    return {
      checked,
      expiredRunners,
      expiredControlResults,
      cleanedUpTerminals,
      expiredPreviewFrames,
    };
  });

export const expireRunnerCommandsForSessionEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<AgentChatSession, RunnerChannelError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (shouldUseSharedRunnerWatch(env)) {
      ensureRunnerExpirySweeperStarted(env);
    }
    const runnerId = input.session.runnerId?.trim() ?? "";
    if (!runnerId) return input.session;
    yield* expireRunnerCommandsEffect({
      orgId: input.orgId,
      runnerId,
      env: input.env,
      now: input.now,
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
    const env = input.env ?? process.env;
    yield* expireRunnerCommandsEffect(input);
    const uniqueSessionIds = new Set(input.envelopes.map((env) => env.sessionId));
    for (const sessionId of uniqueSessionIds) {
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
    }
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    const now = input.now ?? new Date();
    const effectiveTtlMs =
      input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : commandTtlMs(input.env ?? process.env);
    let queued: QueuedCommand[] = [];
    let full = false;
    let nextDeadline: string | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            queued = [];
            full = false;
            const file = asCommands(current);
            full = file.commands.length + input.envelopes.length > RUNNER_COMMAND_LIMIT;
            const liveTerminals = pruneActiveTerminals(file.activeTerminals, now.getTime());
            if (full) {
              nextDeadline = earliestExpirableDeadline(file.commands);
              return serializeCommandsFile(file.nextSeq, file.commands, liveTerminals);
            }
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
            const storedQueued = queued.map((row) =>
              encryptQueuedCommandForStorage(row, input.orgId, input.runnerId, env)
            );
            const nextCommands = [...file.commands, ...storedQueued];
            nextDeadline = earliestExpirableDeadline(nextCommands);
            return serializeCommandsFile(file.nextSeq + queued.length, nextCommands, liveTerminals);
          },
          env
        ),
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
    yield* syncSharedRunnerWatchEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      nextExpiresAt: nextDeadline,
      now,
      env,
    });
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

function resolvedTerminalFastPollTtlMs(env: NodeJS.ProcessEnv, ttlMs?: number): number {
  if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0) return ttlMs;
  const raw = Number(env.CLAWQL_RUNNER_TERMINAL_IDLE_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : RUNNER_TERMINAL_IDLE_TIMEOUT_MS;
}

export const setRunnerActiveTerminalEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly active: boolean;
  readonly ttlMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const path = yield* channelPathEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      file: "commands.json",
      env,
    });
    const ttlMs = resolvedTerminalFastPollTtlMs(env, input.ttlMs);
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const latest = asCommands(current);
            const live = pruneActiveTerminals(latest.activeTerminals, now.getTime());
            if (input.active) {
              live[input.sessionId] = new Date(now.getTime() + ttlMs).toISOString();
            } else {
              delete live[input.sessionId];
            }
            return serializeCommandsFile(latest.nextSeq, latest.commands, live);
          },
          env
        ).then(() => undefined),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
  });

export const clearRunnerActiveTerminalsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* channelPathEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      file: "commands.json",
      env,
    });
    const existing = yield* readJsonEffect(path, env);
    if (!existing) return;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const latest = asCommands(current);
            return serializeCommandsFile(latest.nextSeq, latest.commands, {});
          },
          env
        ).then(() => undefined),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
  });

/**
 * Extend fast-polling expiry on active terminal output when at least 10% of the
 * window has elapsed, avoiding redundant writes on rapid 50 ms bursts.
 */
const extendRunnerActiveTerminalIfNeededEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, RunnerChannelError> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const ttlMs = resolvedTerminalFastPollTtlMs(env);
    const path = yield* channelPathEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      file: "commands.json",
      env,
    });
    const raw = yield* readJsonEffect(path, env);
    const file = asCommands(raw);
    const currentExpiry = file.activeTerminals?.[input.sessionId];
    if (!currentExpiry) return;
    const expMs = Date.parse(currentExpiry);
    if (Number.isFinite(expMs) && expMs - now.getTime() > ttlMs * 0.9) {
      return;
    }
    yield* setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      sessionId: input.sessionId,
      active: true,
      ttlMs,
      env,
      now,
    });
  });

function withDeliveryTtlRemaining(command: QueuedCommand, nowMs: number): QueuedCommand {
  if (command.envelope.event.type !== "control.invoke") return command;
  const expiresMs = Date.parse(command.expiresAt);
  const ttlRemainingMs = Number.isFinite(expiresMs) ? Math.max(0, expiresMs - nowMs) : 0;
  return {
    ...command,
    envelope: {
      ...command.envelope,
      event: {
        ...command.envelope.event,
        ttlRemainingMs,
      },
    },
  };
}

export const acknowledgeAndListRunnerCommandsWithStateEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly ack: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<
  { readonly commands: readonly QueuedCommand[]; readonly hasActiveTerminal: boolean },
  RunnerChannelError
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    if (shouldUseSharedRunnerWatch(env)) {
      ensureRunnerExpirySweeperStarted(env);
    }
    const path = yield* channelPathEffect({ ...input, file: "commands.json" });
    let raw = yield* readJsonEffect(path, env);
    let file = asCommands(raw);
    const hasExpired = file.commands.some(
      (command) => command.persist !== true && Date.parse(command.expiresAt) <= nowMs
    );
    if (hasExpired) {
      yield* expireRunnerCommandsEffect({ ...input, now });
      raw = yield* readJsonEffect(path, env);
      file = asCommands(raw);
    } else if (file.commands.length === 0) {
      watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
      yield* syncSharedRunnerWatchEffect({
        orgId: input.orgId,
        runnerId: input.runnerId,
        nextExpiresAt: null,
        now,
        env,
      });
    }
    const notExpired = (command: QueuedCommand): boolean =>
      command.persist === true || Date.parse(command.expiresAt) > nowMs;
    if (input.ack != null && Number.isFinite(input.ack)) {
      const ack = input.ack;
      if (file.commands.some((command) => command.seq <= ack)) {
        let remaining: QueuedCommand[] = [];
        let nextDeadline: string | null = null;
        let hasTerminal = false;
        yield* Effect.tryPromise({
          try: () =>
            updateJsonObject(
              path,
              (current) => {
                const latest = asCommands(current);
                remaining = latest.commands.filter((command) => command.seq > ack);
                nextDeadline = earliestExpirableDeadline(remaining);
                const liveTerminals = pruneActiveTerminals(latest.activeTerminals, now.getTime());
                hasTerminal = Object.keys(liveTerminals).length > 0;
                return serializeCommandsFile(latest.nextSeq, remaining, liveTerminals);
              },
              env
            ),
          catch: () =>
            new RunnerChannelError({
              status: 503,
              body: { error: "The channel is temporarily unavailable" },
            }),
        });
        const activeRemaining = yield* Effect.try({
          try: () =>
            remaining
              .filter(notExpired)
              .map((command) =>
                withDeliveryTtlRemaining(
                  decryptQueuedCommandForDelivery(command, input.orgId, input.runnerId, env),
                  nowMs
                )
              ),
          catch: () =>
            new RunnerChannelError({
              status: 503,
              body: { error: "The channel is temporarily unavailable" },
            }),
        });
        if (activeRemaining.length === 0) watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
        yield* syncSharedRunnerWatchEffect({
          orgId: input.orgId,
          runnerId: input.runnerId,
          nextExpiresAt: nextDeadline,
          force: true,
          now,
          env,
        });
        return { commands: activeRemaining, hasActiveTerminal: hasTerminal };
      }
    }
    const active = yield* Effect.try({
      try: () =>
        file.commands
          .filter(notExpired)
          .map((command) =>
            withDeliveryTtlRemaining(
              decryptQueuedCommandForDelivery(command, input.orgId, input.runnerId, env),
              nowMs
            )
          ),
      catch: () =>
        new RunnerChannelError({
          status: 503,
          body: { error: "The channel is temporarily unavailable" },
        }),
    });
    if (active.length === 0) {
      watchedRunners.delete(`${input.orgId}:${input.runnerId}`);
    }
    return {
      commands: active,
      hasActiveTerminal: hasActiveTerminalNow(file.activeTerminals, now.getTime()),
    };
  });

export const acknowledgeAndListRunnerCommandsEffect = (input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly ack: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<readonly QueuedCommand[], RunnerChannelError> =>
  acknowledgeAndListRunnerCommandsWithStateEffect(input).pipe(Effect.map((row) => row.commands));

export type PendingOrgWipeRecord = {
  readonly version: 1;
  readonly runnerId: string;
  readonly orgId: string;
  readonly tokenHash: string;
  readonly seq: number;
  readonly commandId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly envelope: ConsoleToRunnerEnvelope;
};

export type OrgComputerNotification = {
  readonly runnerId: string;
  readonly label: string;
};

export type ScheduleOrgPurgeRunnersResult = {
  readonly onlineComputersNotified: readonly OrgComputerNotification[];
  readonly offlineComputersNotifiedOnReconnect: readonly OrgComputerNotification[];
};

function pendingOrgWipePath(runnerId: string, env: NodeJS.ProcessEnv): string {
  return join(resolveStateHome(env), "Dashboard", "runner-pending-org-wipe", `${runnerId}.json`);
}

function parseRunnerTokenForWipe(
  token: string
): { readonly orgId: string; readonly runnerId: string; readonly hashHex: string } | null {
  const presented = token.trim();
  if (!presented.startsWith("clrnr_")) return null;
  const rest = presented.slice("clrnr_".length);
  const first = rest.indexOf(".");
  if (first <= 0) return null;
  const second = rest.indexOf(".", first + 1);
  if (second <= first + 1 || second === rest.length - 1) return null;
  const runnerId = rest.slice(first + 1, second);
  if (!runnerIdOk(runnerId)) return null;
  try {
    const orgId = Buffer.from(rest.slice(0, first), "base64url").toString("utf8").trim();
    if (!orgId) return null;
    const hashHex = createHash("sha256").update(presented, "utf8").digest("hex");
    return { orgId, runnerId, hashHex };
  } catch {
    return null;
  }
}

function timingSafeHexEqual(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  if (left.length !== 32 || right.length !== 32 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function asPendingOrgWipeRecord(raw: Record<string, unknown> | null): PendingOrgWipeRecord | null {
  if (!raw || raw.version !== 1) return null;
  if (
    typeof raw.runnerId !== "string" ||
    typeof raw.orgId !== "string" ||
    typeof raw.tokenHash !== "string" ||
    typeof raw.commandId !== "string" ||
    typeof raw.seq !== "number" ||
    !raw.envelope ||
    typeof raw.envelope !== "object"
  ) {
    return null;
  }
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString();
  const createdMs = Date.parse(createdAt);
  const expiresAt =
    typeof raw.expiresAt === "string"
      ? raw.expiresAt
      : new Date(
          (Number.isFinite(createdMs) ? createdMs : Date.now()) + PENDING_ORG_WIPE_TTL_MS
        ).toISOString();
  return {
    version: 1,
    runnerId: raw.runnerId,
    orgId: raw.orgId,
    tokenHash: raw.tokenHash,
    seq: raw.seq,
    commandId: raw.commandId,
    createdAt,
    expiresAt,
    envelope: raw.envelope as ConsoleToRunnerEnvelope,
  };
}

/**
 * Persist a durable system-scoped pending wipe command (`Dashboard/runner-pending-org-wipe/<runnerId>.json`)
 * with 12-month TTL so both online and offline computers receive `org.purge_local` even after the org is deleted (T35 step 4).
 */
export const recordPendingOrgWipeEffect = (input: {
  readonly orgId: string;
  readonly runner: RunnerRecord;
  readonly reason?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<PendingOrgWipeRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (!runnerIdOk(input.runner.id)) {
      return yield* Effect.fail(new Error(`Invalid runner id: ${input.runner.id}`));
    }
    const nowDate = input.now ?? new Date();
    const nowIso = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + PENDING_ORG_WIPE_TTL_MS).toISOString();
    const seq = 1;
    const envelope: ConsoleToRunnerEnvelope = {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "console_to_runner",
      sessionId: "__org_purge__",
      seq,
      at: nowIso,
      event: {
        type: "org.purge_local",
        orgId: input.orgId,
        reason: input.reason ?? "Organization deleted.",
      },
    };
    const record: PendingOrgWipeRecord = {
      version: 1,
      runnerId: input.runner.id,
      orgId: input.orgId,
      tokenHash: input.runner.tokenHash,
      seq,
      commandId: `cmd_wipe_${randomBytes(8).toString("hex")}`,
      createdAt: nowIso,
      expiresAt,
      envelope,
    };
    const path = pendingOrgWipePath(input.runner.id, env);
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, record, { env, mode: 0o600 }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return record;
  });

/**
 * Verify a revoked/deleted-org runner bearer token against its pending wipe
 * record (`Dashboard/runner-pending-org-wipe/<runnerId>.json`). Returns the
 * pending record iff the token hash matches and the 12-month TTL has not expired;
 * otherwise `null`.
 */
export const authenticatePendingOrgWipeTokenEffect = (input: {
  readonly token: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): Effect.Effect<PendingOrgWipeRecord | null, never> =>
  Effect.promise(async () => {
    const env = input.env ?? process.env;
    const nowMs = input.nowMs ?? Date.now();
    const parsed = parseRunnerTokenForWipe(input.token);
    if (!parsed) return null;
    try {
      const wipePath = pendingOrgWipePath(parsed.runnerId, env);
      const raw = await readJsonObjectFile(wipePath, env);
      const record = asPendingOrgWipeRecord(raw);
      if (!record) return null;
      if (record.orgId.toLowerCase() !== parsed.orgId.toLowerCase()) return null;
      if (!timingSafeHexEqual(record.tokenHash, parsed.hashHex)) return null;
      const expMs = Date.parse(record.expiresAt);
      if (Number.isFinite(expMs) && nowMs >= expMs) return null;
      // Clean legacy already-saved pending wipe records carrying `label`.
      if (raw && "label" in raw) {
        await writeJsonObjectFileAtomic(wipePath, record, { env, mode: 0o600 }).catch(
          () => undefined
        );
      }
      return record;
    } catch {
      return null;
    }
  });

export const clearPendingOrgWipeEffect = (input: {
  readonly runnerId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, never> =>
  Effect.promise(async () => {
    if (!runnerIdOk(input.runnerId)) return false;
    const env = input.env ?? process.env;
    try {
      return await deleteJsonObjectFile(pendingOrgWipePath(input.runnerId, env), env);
    } catch {
      return false;
    }
  });

/**
 * Before revoking runners during org deletion, inspect every paired non-revoked
 * computer, enqueue `org.purge_local` for online computers, and persist a
 * durable pending wipe record so offline computers receive `org.purge_local`
 * immediately on next reconnect (T35 step 4).
 */
export const scheduleOrgPurgeForRunnersEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<ScheduleOrgPurgeRunnersResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const runners = yield* listRunnersEffect({ orgId: input.orgId, env }).pipe(
      Effect.mapError((err) => new Error(err.message))
    );
    const onlineComputersNotified: OrgComputerNotification[] = [];
    const offlineComputersNotifiedOnReconnect: OrgComputerNotification[] = [];

    for (const runner of runners) {
      const online = isRunnerOnline(runner, now);
      const pending = yield* recordPendingOrgWipeEffect({
        orgId: input.orgId,
        runner,
        reason: "Organization deleted.",
        env,
        now,
      });

      if (online) {
        const path = yield* channelPathEffect({
          orgId: input.orgId,
          runnerId: runner.id,
          file: "commands.json",
          env,
        }).pipe(Effect.catch(() => Effect.succeed("")));
        if (path) {
          yield* Effect.tryPromise({
            try: () =>
              updateJsonObject(
                path,
                (current) => {
                  const file = asCommands(current);
                  const nextSeq = file.nextSeq;
                  const queued: StoredQueuedCommand = {
                    seq: nextSeq,
                    commandId: pending.commandId,
                    sessionId: pending.envelope.sessionId,
                    createdAt: pending.createdAt,
                    expiresAt: "9999-12-31T00:00:00.000Z",
                    persist: true,
                    envelope: { ...pending.envelope, seq: nextSeq },
                  };
                  return serializeCommandsFile(
                    nextSeq + 1,
                    [...file.commands, queued],
                    pruneActiveTerminals(file.activeTerminals, now.getTime())
                  );
                },
                env
              ).then(() => undefined),
            catch: () => undefined,
          }).pipe(Effect.catch(() => Effect.void));
        }
        onlineComputersNotified.push({ runnerId: runner.id, label: runner.label });
      } else {
        offlineComputersNotifiedOnReconnect.push({ runnerId: runner.id, label: runner.label });
      }
    }

    return {
      onlineComputersNotified,
      offlineComputersNotifiedOnReconnect,
    };
  });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const RUNNER_POLL_REAUTH_INTERVAL_MS = 2_000;
const RUNNER_LAST_SEEN_TOUCH_INTERVAL_MS = 15_000;

export const waitForRunnerCommandsEffect = (input: {
  readonly token: string;
  readonly ack: number | null;
  /** Exact `commandId` confirmed by the runner after executing `org.purge_local` (never infer from numeric `ack`). */
  readonly wipedCommandId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly waitMs?: number;
  /**
   * The request's abort signal. A computer that stopped mid-poll must not be marked
   * as seen when the poll ends, or it stays "online" for the poll plus the online window.
   */
  readonly signal?: AbortSignal;
  /** Test hook: observe each poll interval chosen (50 ms with open terminal vs 300 ms idle). */
  readonly onPollDelay?: (delayMs: number) => void;
}): Effect.Effect<readonly QueuedCommand[], RunnerChannelError> =>
  Effect.tryPromise({
    try: async () => {
      const env = input.env ?? process.env;
      const wipedCommandId = input.wipedCommandId?.trim() || null;
      if (wipedCommandId) {
        const pendingWipe = await Effect.runPromise(
          authenticatePendingOrgWipeTokenEffect({ token: input.token, env })
        );
        if (pendingWipe && pendingWipe.commandId === wipedCommandId) {
          await Effect.runPromise(
            clearPendingOrgWipeEffect({ runnerId: pendingWipe.runnerId, env })
          );
          throw new RunnerChannelError({ status: 401, body: { error: "Pairing failed" } });
        }
      }
      const waitMs =
        input.waitMs ?? Number(env.CLAWQL_RUNNER_COMMAND_WAIT_MS ?? RUNNER_POLL_WAIT_MS);
      const effectiveWaitMs = Number.isFinite(waitMs) ? waitMs : RUNNER_POLL_WAIT_MS;
      const deadline = Date.now() + effectiveWaitMs;
      let ack = input.ack;
      let auth: { readonly orgId: string; readonly runner: RunnerRecord } | null = null;
      let lastAuthAt = 0;

      const deliverPendingWipeIfPresent = async (): Promise<readonly QueuedCommand[] | null> => {
        const pendingWipe = await Effect.runPromise(
          authenticatePendingOrgWipeTokenEffect({ token: input.token, env })
        );
        if (!pendingWipe) return null;
        // Review Fix 2: NEVER clear a pending wipe from numeric `ack` (an online runner
        // may already have ack = 40!). Clear ONLY when exact `wipedCommandId` matches above.
        const deliveredSeq = Math.max((ack ?? 0) + 1, pendingWipe.seq);
        return [
          {
            seq: deliveredSeq,
            commandId: pendingWipe.commandId,
            sessionId: pendingWipe.envelope.sessionId,
            createdAt: pendingWipe.createdAt,
            expiresAt: "9999-12-31T00:00:00.000Z",
            persist: true,
            envelope: { ...pendingWipe.envelope, seq: deliveredSeq },
          },
        ];
      };

      while (true) {
        // Unacknowledged commands stay queued, so the next poll still gets them.
        if (input.signal?.aborted) return [];
        const nowMs = Date.now();
        if (!auth || nowMs - lastAuthAt >= RUNNER_POLL_REAUTH_INTERVAL_MS) {
          const authExit = await Effect.runPromiseExit(
            authenticateRunnerTokenEffect({ token: input.token, env, touch: false })
          );
          if (authExit._tag === "Failure") {
            const wipeCommands = await deliverPendingWipeIfPresent();
            if (wipeCommands) return wipeCommands;
            throw runnerAuthFailure(firstEffectFailureError(authExit.cause));
          }
          auth = authExit.value;
          lastAuthAt = nowMs;
        }
        const { commands, hasActiveTerminal } = await Effect.runPromise(
          acknowledgeAndListRunnerCommandsWithStateEffect({
            orgId: auth.orgId,
            runnerId: auth.runner.id,
            ack,
            env,
          })
        );
        ack = null;
        if (commands.length > 0 || Date.now() >= deadline) {
          const lastSeenMs = auth.runner.lastSeenAt ? Date.parse(auth.runner.lastSeenAt) : 0;
          const needsTouch =
            !Number.isFinite(lastSeenMs) ||
            Date.now() - lastSeenMs >= RUNNER_LAST_SEEN_TOUCH_INTERVAL_MS;
          const finishAuthExit = await Effect.runPromiseExit(
            authenticateRunnerTokenEffect({ token: input.token, env, touch: needsTouch })
          );
          if (finishAuthExit._tag === "Failure") {
            const wipeCommands = await deliverPendingWipeIfPresent();
            if (wipeCommands) return wipeCommands;
            throw runnerAuthFailure(firstEffectFailureError(finishAuthExit.cause));
          }
          if (commands.length > 0 || needsTouch) {
            const { drainHostedQueuedPromptsForRunnerEffect } =
              await import("@/lib/managed/live/agent-chat-turn/hosted-runner-turn");
            await Effect.runPromise(
              drainHostedQueuedPromptsForRunnerEffect({
                orgId: finishAuthExit.value.orgId,
                runnerId: finishAuthExit.value.runner.id,
                env,
              })
            ).catch(() => undefined);
          }
          return commands;
        }
        const delayMs = runnerPollIntervalMs(hasActiveTerminal);
        input.onPollDelay?.(delayMs);
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) continue;
        await sleep(Math.min(delayMs, remainingMs));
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
    return asCursor(yield* readJsonEffect(path, input.env ?? process.env));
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
        recordCrossOrgRefusalMetric("runner");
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
        updateJsonObject(
          path,
          (current) => {
            const file = asCursor(current);
            const previous = file.sessions[input.sessionId] ?? 0;
            return {
              sessions: {
                ...file.sessions,
                [input.sessionId]: Math.max(previous, input.seq),
              },
            };
          },
          input.env ?? process.env
        ),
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
      ensureRunnerExpirySweeperStarted(input.env ?? process.env);
      return;
    }
    if (event.type === "checkpoint.created") {
      yield* persistRunnerHostedCheckpointEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        checkpointId: event.checkpointId,
        messageId: event.messageId,
        changesTruncated: event.changesTruncated,
        untrackedTruncated: event.untrackedTruncated,
        skippedPaths: event.skippedPaths,
        at: input.envelope.at,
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
      // Do not return: let applyRunnerEnvelopeToSession update session.checkpointRef too if needed.
    }
    if (event.type === "terminal.output") {
      if (input.session.deletedAt) return;
      yield* appendHostedTerminalOutputEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        runnerId: input.runnerId,
        ownerUserId: input.session.createdByUserId ?? "",
        ptyId: event.ptyId,
        data: event.data,
        seq: event.seq,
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
      yield* extendRunnerActiveTerminalIfNeededEffect({
        orgId: input.orgId,
        runnerId: input.runnerId,
        sessionId: input.session.id,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
      return;
    }
    if (event.type === "terminal.closed") {
      if (!input.session.deletedAt) {
        yield* recordHostedTerminalClosedEffect({
          orgId: input.orgId,
          sessionId: input.session.id,
          ptyId: event.ptyId,
          reason: event.reason,
          exitCode: event.exitCode,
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
      }
      yield* setRunnerActiveTerminalEffect({
        orgId: input.orgId,
        runnerId: input.runnerId,
        sessionId: input.session.id,
        active: false,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
      return;
    }
    if (event.type === "preview.frame") {
      if (input.session.deletedAt) return;
      const previewState = yield* readHostedPreviewStateEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => null));
      if (
        !previewState ||
        !previewState.browser.open ||
        (previewState.browser.previewId && previewState.browser.previewId !== event.previewId)
      ) {
        return;
      }
      // Ephemeral live delivery ONLY (UNLOGGED clawql_preview_frames or RAM LRU — never clawql_state/disk/journal).
      yield* rememberPreviewFrameEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        runnerId: input.runnerId,
        ownerUserId: input.session.createdByUserId ?? "",
        previewId: event.previewId,
        frameSeq: event.frameSeq,
        mimeType: event.mimeType,
        dataBase64: event.dataBase64,
        sha256: event.sha256,
        width: event.width,
        height: event.height,
        url: event.url,
        title: event.title,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => false));
      yield* extendRunnerActiveTerminalIfNeededEffect({
        orgId: input.orgId,
        runnerId: input.runnerId,
        sessionId: `preview:${input.session.id}`,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
      return;
    }
    if (event.type === "preview.closed") {
      yield* clearPreviewFrameEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!input.session.deletedAt) {
        yield* recordHostedPreviewClosedEffect({
          orgId: input.orgId,
          sessionId: input.session.id,
          target: "browser",
          previewId: event.previewId,
          reason: event.reason,
          env: input.env,
        }).pipe(Effect.orElseSucceed(() => null));
      }
      yield* setRunnerActiveTerminalEffect({
        orgId: input.orgId,
        runnerId: input.runnerId,
        sessionId: `preview:${input.session.id}`,
        active: false,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined));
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
    const applyTo = (current: AgentChatSession): AgentChatSession => {
      let next = applyRunnerEnvelopeToSession(current, input.envelope);
      if (current.deletedAt) {
        next = {
          ...next,
          deletedAt: current.deletedAt,
          archivedAt: current.archivedAt,
          status: current.status,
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
        current.pendingPermission?.delivery === "sent" &&
        event.status !== "waiting_approval"
      ) {
        next = {
          ...next,
          pendingPermission: null,
          lastPermissionDecision: current.lastPermissionDecision,
        };
      }
      return next;
    };
    yield* Effect.tryPromise({
      try: () =>
        saveSession(
          input.orgId,
          input.env ?? process.env,
          applyTo(latest ?? input.session),
          false,
          input.envelope.seq,
          applyTo
        ),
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
  const terminal = optionalBool("terminal");
  const preview = optionalBool("preview");
  const rewind = optionalBool("rewind");
  const diffs = optionalBool("diffs");
  const pullRequests = optionalBool("pullRequests");
  if (
    files === null ||
    terminal === null ||
    preview === null ||
    rewind === null ||
    diffs === null ||
    pullRequests === null
  ) {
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
    ...(terminal !== undefined ? { terminal } : {}),
    ...(preview !== undefined ? { preview } : {}),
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
