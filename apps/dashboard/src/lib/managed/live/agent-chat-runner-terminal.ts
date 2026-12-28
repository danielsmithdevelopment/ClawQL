/**
 * T42 hosted interactive terminal over the T08/T42 runner control channel.
 *
 * Security invariants:
 * - Requests go through the T08/T42 channel to the runner that owns the thread.
 *   Nothing runs on Ontologiql's servers.
 * - Only the thread owner may use the terminal on Cloud (`actorUserId === session.createdByUserId`
 *   AND `runner.ownerUserId === actorUserId`). Being an org admin gives NO access
 *   to another person's terminal on Cloud.
 * - Never fall back to `session.createdByUserId` when `actorUserId` is missing.
 * - A thread with no paired runner still returns 409 (`hosted_execution_blocked`).
 * - `"Allow once"` is consumed as soon as `terminal.open` succeeds, so closing and
 *   reopening always requires a fresh approval.
 * - Approval state, live PTY metadata, and incremental encrypted output chunks
 *   are persisted in Postgres-allowlisted stores so two replicas share everything.
 */
import { randomBytes } from "node:crypto";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_TERMINAL_IDLE_CLOSED_REASON,
  RUNNER_TERMINAL_IDLE_TIMEOUT_MS,
  RUNNER_TERMINAL_INPUT_MAX_BYTES,
  newControlRequestId,
  type TerminalCloseResult,
  type TerminalInputResult,
  type TerminalSnapshotResult,
} from "clawql-agents";
import { Effect } from "effect";

import type {
  AgentChatPtySnapshot,
  AgentChatTerminalStatus,
} from "@/lib/managed/live/agent-chat-pty";
import {
  RunnerControlError,
  invokeRunnerControlEffect,
  loadSessionForRunnerControlEffect,
  requireRunnerSessionForControl,
} from "@/lib/managed/live/agent-chat-runner-control";
import {
  clearHostedTerminalCleanupPendingEffect,
  deleteHostedTerminalDataEffect,
  markHostedTerminalCleanupPendingEffect,
  readHostedTerminalChunksAfterEffect,
  readHostedTerminalStateEffect,
  recordHostedTerminalClosedEffect,
  recordHostedTerminalOpenEffect,
  recordHostedTerminalResizeEffect,
  saveHostedTerminalApprovalEffect,
  touchHostedTerminalActivityEffect,
  type HostedTerminalChunk,
  type HostedTerminalRecord,
} from "@/lib/managed/live/agent-chat-terminal-store";
import {
  appendAgentChatActivity,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  enqueueRunnerCommandEffect,
  ensureRunnerExpirySweeperStarted,
  setRunnerActiveTerminalEffect,
} from "@/lib/managed/live/runner-channel";
import {
  getRunnerRecordEffect,
  isRunnerOnline,
  type RunnerRecord,
} from "@/lib/managed/live/runners";

const HOSTED_TERMINAL_ALLOW_ONCE_MS = 15 * 60 * 1000;
const HOSTED_TERMINAL_FAST_CONTROL_POLL_MS = 15;

export type HostedTerminalActorInput = {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
};

function resolvedIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.CLAWQL_RUNNER_TERMINAL_IDLE_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : RUNNER_TERMINAL_IDLE_TIMEOUT_MS;
}

function isRecordIdleExpired(
  record: HostedTerminalRecord | null,
  nowMs: number,
  idleTimeoutMs: number
): boolean {
  if (!record || !record.open || !record.alive) return false;
  const lastMs = Date.parse(record.lastActivityAt);
  if (!Number.isFinite(lastMs)) return false;
  return nowMs - lastMs >= idleTimeoutMs;
}

function approvalStatusForActor(
  record: HostedTerminalRecord | null,
  actorUserId: string,
  nowMs: number
): AgentChatTerminalStatus["approval"] {
  // An already-open live PTY opened by this owner remains authorized until it closes.
  if (record?.open && record.alive && record.openedByUserId === actorUserId) {
    return "allowed";
  }
  const approval = record?.approval;
  if (!approval || approval.actorUserId !== actorUserId) return "required";
  const exp = Date.parse(approval.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return "required";
  if (approval.state === "reject-once") return "rejected";
  return "allowed";
}

function toPtySnapshot(
  record: HostedTerminalRecord | null,
  sessionId: string,
  chunks: readonly HostedTerminalChunk[] = [],
  latestSeq?: number
): AgentChatPtySnapshot | null {
  if (!record || !record.ptyId) return null;
  const joined = chunks.map((chunk) => chunk.data).join("");
  return {
    ptyId: record.ptyId,
    sessionId,
    cwd: record.cwd,
    cols: record.cols,
    rows: record.rows,
    alive: record.alive,
    chunks,
    scrollback: joined,
    incremental: true,
    seq: latestSeq ?? record.seq,
    closedReason: record.closedReason,
  };
}

async function journalHostedTerminal(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly detail: string;
  readonly outcome: "allowed" | "blocked";
  readonly env: NodeJS.ProcessEnv;
  readonly wormEntryId?: string | null;
}): Promise<void> {
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current) throw new Error("Session not found");
        const next = appendAgentChatActivity(current, "status", input.title, input.detail, {
          policyDecision: { outcome: input.outcome, ruleId: null },
          wormEntryId: input.wormEntryId ?? null,
        });
        return {
          sessions: sessions.map((session) => (session.id === input.sessionId ? next : session)),
          result: next,
        };
      },
    })
  );
}

async function loadOwnedHostedTerminalContext(input: HostedTerminalActorInput): Promise<{
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly runnerId: string;
  readonly actorUserId: string;
  readonly runner: RunnerRecord | null;
}> {
  const env = input.env ?? process.env;
  const session = await Effect.runPromise(
    loadSessionForRunnerControlEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    })
  );
  const {
    runnerId,
    session: owned,
    actorUserId,
  } = requireRunnerSessionForControl({
    session,
    actorUserId: input.actorUserId,
  });
  const runner = await Effect.runPromise(
    getRunnerRecordEffect({ orgId: input.orgId, runnerId, env }).pipe(
      Effect.mapError((err) => new RunnerControlError(503, err.message))
    )
  );
  if (runner && runner.ownerUserId !== actorUserId) {
    throw new RunnerControlError(403, "Only the thread owner may use this control.");
  }
  return { env, session: owned, runnerId, actorUserId, runner };
}

async function closeServerStateForOfflineOrIdle(input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly reason: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<HostedTerminalRecord | null> {
  const closed = await Effect.runPromise(
    recordHostedTerminalClosedEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      reason: input.reason,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId: input.runnerId,
      sessionId: input.sessionId,
      active: false,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  return closed;
}

function assertRunnerReadyForTerminal(runner: RunnerRecord | null, now: Date): RunnerRecord {
  if (!runner) {
    throw new RunnerControlError(409, "Your computer is not connected.");
  }
  if (runner.revokedAt || !isRunnerOnline(runner, now)) {
    throw new RunnerControlError(409, "Your computer is offline.");
  }
  if (runner.capabilities?.terminal !== true) {
    throw new RunnerControlError(409, "Update the runner on your computer to use the terminal.");
  }
  return runner;
}

export async function readHostedAgentChatTerminalStatus(
  input: HostedTerminalActorInput
): Promise<AgentChatTerminalStatus> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedTerminalContext(input);
  const now = new Date();
  let state = await Effect.runPromise(
    readHostedTerminalStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  if (!runner) {
    return {
      available: false,
      reason: "Your computer is not connected.",
      approval: approvalStatusForActor(state, actorUserId, now.getTime()),
      pty: null,
      hostLabel: null,
    };
  }
  if (runner.revokedAt || !isRunnerOnline(runner, now)) {
    if (state?.open || state?.alive) {
      state = await closeServerStateForOfflineOrIdle({
        orgId: input.orgId,
        runnerId,
        sessionId: session.id,
        reason: "Your computer is offline.",
        env,
      });
    }
    return {
      available: false,
      reason: "Your computer is offline.",
      approval: approvalStatusForActor(state, actorUserId, now.getTime()),
      pty: null,
      hostLabel: runner.label,
    };
  }
  if (runner.capabilities?.terminal !== true) {
    return {
      available: false,
      reason: "Update the runner on your computer to use the terminal.",
      approval: approvalStatusForActor(state, actorUserId, now.getTime()),
      pty: null,
      hostLabel: runner.label,
    };
  }
  const idleMs = resolvedIdleTimeoutMs(env);
  if (isRecordIdleExpired(state, now.getTime(), idleMs)) {
    state = await closeServerStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      reason: RUNNER_TERMINAL_IDLE_CLOSED_REASON,
      env,
    });
    await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId: input.orgId,
        runnerId,
        env,
        ttlMs: 30_000,
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: session.id,
          seq: 0,
          at: now.toISOString(),
          event: {
            type: "control.invoke",
            requestId: newControlRequestId(),
            ownerUserId: actorUserId,
            command: { kind: "terminal.close", reason: RUNNER_TERMINAL_IDLE_CLOSED_REASON },
          },
        },
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
  }
  return {
    available: true,
    reason: null,
    approval: approvalStatusForActor(state, actorUserId, now.getTime()),
    pty: state?.open ? toPtySnapshot(state, session.id) : null,
    hostLabel: runner.label,
  };
}

export async function decideHostedAgentChatTerminal(
  input: HostedTerminalActorInput & { readonly decision: "allow-once" | "reject-once" }
): Promise<AgentChatTerminalStatus> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedTerminalContext(input);
  const now = new Date();
  assertRunnerReadyForTerminal(runner, now);
  const worm = await Effect.runPromise(
    appendManagedAuditChainEntryEffect({
      env,
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: actorUserId,
        action: "agent_chat.terminal_decision",
        outcome: `${input.decision} session=${session.id}`,
        tone: input.decision === "allow-once" ? "warn" : "ok",
      },
    })
  );
  const expiresAt = new Date(now.getTime() + HOSTED_TERMINAL_ALLOW_ONCE_MS).toISOString();
  await Effect.runPromise(
    saveHostedTerminalApprovalEffect({
      orgId: input.orgId,
      sessionId: session.id,
      runnerId,
      ownerUserId: actorUserId,
      actorUserId,
      decision: input.decision,
      expiresAt,
      env,
      now,
    })
  );
  await journalHostedTerminal({
    orgId: input.orgId,
    sessionId: session.id,
    title: input.decision === "allow-once" ? "Terminal allowed" : "Terminal rejected",
    detail:
      input.decision === "allow-once"
        ? "The thread owner allowed the interactive terminal once on their computer for this thread."
        : "The thread owner rejected the interactive terminal.",
    outcome: input.decision === "allow-once" ? "allowed" : "blocked",
    env,
    wormEntryId: worm.id,
  });
  if (input.decision === "reject-once") {
    await Effect.runPromise(
      setRunnerActiveTerminalEffect({
        orgId: input.orgId,
        runnerId,
        sessionId: session.id,
        active: false,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
    await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId,
        command: { kind: "terminal.close", reason: "Terminal rejected." },
        env,
        timeoutMs: 10_000,
        pollIntervalMs: HOSTED_TERMINAL_FAST_CONTROL_POLL_MS,
      }).pipe(Effect.orElseSucceed(() => null))
    );
  }
  return readHostedAgentChatTerminalStatus({ ...input, env });
}

async function requireApprovedHostedTerminal(input: HostedTerminalActorInput): Promise<{
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly runnerId: string;
  readonly actorUserId: string;
  readonly runner: RunnerRecord;
  readonly state: HostedTerminalRecord | null;
}> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedTerminalContext(input);
  const now = new Date();
  if (runner && (runner.revokedAt || !isRunnerOnline(runner, now))) {
    await closeServerStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      reason: "Your computer is offline.",
      env,
    });
  }
  const readyRunner = assertRunnerReadyForTerminal(runner, now);
  const state = await Effect.runPromise(
    readHostedTerminalStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  if (approvalStatusForActor(state, actorUserId, now.getTime()) !== "allowed") {
    throw new RunnerControlError(400, "Approval is required before the terminal starts.");
  }
  return { env, session, runnerId, actorUserId, runner: readyRunner, state };
}

export async function openHostedAgentChatTerminal(
  input: HostedTerminalActorInput & { readonly cols?: number; readonly rows?: number }
): Promise<AgentChatPtySnapshot> {
  const { env, session, runnerId, actorUserId, state } = await requireApprovedHostedTerminal(input);
  const alreadyOpen = Boolean(state?.open && state.alive && state.openedByUserId === actorUserId);
  if (!alreadyOpen) {
    // Seal before the runner starts a PTY. A failed seal must not open the shell.
    const worm = await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: `aud_${randomBytes(8).toString("hex")}`,
          orgId: input.orgId,
          time: clockTime(),
          actor: actorUserId,
          action: "agent_chat.terminal",
          outcome: `About to start a PTY on paired computer ${runnerId} for session ${session.id}`,
          tone: "warn",
        },
      })
    );
    await journalHostedTerminal({
      orgId: input.orgId,
      sessionId: session.id,
      title: "Terminal session starting",
      detail:
        "Interactive terminal starting on your paired computer inside this thread's worktree.",
      outcome: "allowed",
      env,
      wormEntryId: worm.id,
    });
  }
  // Enable 50 ms runner command polling before opening so the very first keystrokes are fast.
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      active: true,
      ttlMs: resolvedIdleTimeoutMs(env),
      env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "terminal.open",
        ...(input.cols !== undefined ? { cols: input.cols } : {}),
        ...(input.rows !== undefined ? { rows: input.rows } : {}),
      },
      env,
      pollIntervalMs: HOSTED_TERMINAL_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<TerminalSnapshotResult> | null;
  if (!raw || typeof raw.ptyId !== "string" || typeof raw.scrollback !== "string") {
    throw new RunnerControlError(503, "Runner did not return a terminal snapshot.");
  }
  const snapshot: TerminalSnapshotResult = {
    ptyId: raw.ptyId,
    sessionId: session.id,
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    cols: typeof raw.cols === "number" ? raw.cols : (input.cols ?? 80),
    rows: typeof raw.rows === "number" ? raw.rows : (input.rows ?? 24),
    alive: raw.alive !== false,
    scrollback: raw.scrollback,
    seq: typeof raw.seq === "number" ? raw.seq : 0,
  };
  // Consume "Allow once" as soon as terminal.open succeeds so closing & reopening requires fresh approval.
  const saved = await Effect.runPromise(
    recordHostedTerminalOpenEffect({
      orgId: input.orgId,
      sessionId: session.id,
      runnerId,
      ownerUserId: actorUserId,
      snapshot,
      consumeApproval: true,
      env,
    })
  );
  if (!saved) {
    throw new RunnerControlError(404, "Session not found");
  }
  const hydrated = await Effect.runPromise(
    readHostedTerminalChunksAfterEffect({
      orgId: input.orgId,
      sessionId: session.id,
      afterSeq: 0,
      env,
    })
  );
  return toPtySnapshot(
    hydrated?.record ?? saved,
    session.id,
    hydrated?.chunks ?? [],
    hydrated?.latestSeq ?? saved.seq
  )!;
}

export async function writeHostedAgentChatTerminalInput(
  input: HostedTerminalActorInput & { readonly data: string }
): Promise<AgentChatPtySnapshot> {
  if (Buffer.byteLength(input.data, "utf8") > RUNNER_TERMINAL_INPUT_MAX_BYTES) {
    throw new RunnerControlError(
      400,
      `Terminal input is too large. The limit is ${RUNNER_TERMINAL_INPUT_MAX_BYTES} bytes.`
    );
  }
  const { env, session, runnerId, actorUserId, state } = await requireApprovedHostedTerminal(input);
  const idleMs = resolvedIdleTimeoutMs(env);
  if (isRecordIdleExpired(state, Date.now(), idleMs)) {
    await closeServerStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      reason: RUNNER_TERMINAL_IDLE_CLOSED_REASON,
      env,
    });
    throw new RunnerControlError(409, RUNNER_TERMINAL_IDLE_CLOSED_REASON);
  }
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: { kind: "terminal.input", data: input.data },
      env,
      pollIntervalMs: HOSTED_TERMINAL_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<TerminalInputResult> | null;
  const now = new Date();
  // Extend both the 30-minute idle deadline and the 50 ms fast-polling window on every input.
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      active: true,
      ttlMs: idleMs,
      env,
      now,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  await Effect.runPromise(
    touchHostedTerminalActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env,
      now,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  const latest = await Effect.runPromise(
    readHostedTerminalStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  const snap = toPtySnapshot(latest, session.id);
  if (snap) return snap;
  return {
    ptyId: typeof raw?.ptyId === "string" ? raw.ptyId : "",
    sessionId: session.id,
    cwd: "",
    cols: 80,
    rows: 24,
    alive: raw?.alive !== false,
    chunks: [],
    scrollback: "",
    incremental: true,
    seq: typeof raw?.seq === "number" ? raw.seq : 0,
    closedReason: null,
  };
}

export async function resizeHostedAgentChatTerminal(
  input: HostedTerminalActorInput & { readonly cols: number; readonly rows: number }
): Promise<AgentChatPtySnapshot> {
  const { env, session, runnerId, actorUserId } = await requireApprovedHostedTerminal(input);
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: { kind: "terminal.resize", cols: input.cols, rows: input.rows },
      env,
      pollIntervalMs: HOSTED_TERMINAL_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<TerminalSnapshotResult> | null;
  const ptyId = typeof raw?.ptyId === "string" ? raw.ptyId : "";
  const cols = typeof raw?.cols === "number" ? raw.cols : input.cols;
  const rows = typeof raw?.rows === "number" ? raw.rows : input.rows;
  const now = new Date();
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      active: true,
      ttlMs: resolvedIdleTimeoutMs(env),
      env,
      now,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  const updated = await Effect.runPromise(
    recordHostedTerminalResizeEffect({
      orgId: input.orgId,
      sessionId: session.id,
      ptyId,
      cols,
      rows,
      env,
      now,
    })
  );
  const snap = toPtySnapshot(updated, session.id);
  if (snap) return snap;
  return {
    ptyId,
    sessionId: session.id,
    cwd: typeof raw?.cwd === "string" ? raw.cwd : "",
    cols,
    rows,
    alive: raw?.alive !== false,
    chunks: [],
    scrollback: "",
    incremental: true,
    seq: typeof raw?.seq === "number" ? raw.seq : 0,
    closedReason: null,
  };
}

export async function readHostedAgentChatTerminalScrollback(
  input: HostedTerminalActorInput & { readonly afterSeq?: number }
): Promise<AgentChatPtySnapshot> {
  const { env, session, runnerId, state } = await requireApprovedHostedTerminal(input);
  if (!state || !state.ptyId) {
    throw new RunnerControlError(409, "No live terminal for this session.");
  }
  const idleMs = resolvedIdleTimeoutMs(env);
  if (isRecordIdleExpired(state, Date.now(), idleMs)) {
    const closed = await closeServerStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      reason: RUNNER_TERMINAL_IDLE_CLOSED_REASON,
      env,
    });
    return toPtySnapshot(closed ?? state, session.id)!;
  }
  const delta = await Effect.runPromise(
    readHostedTerminalChunksAfterEffect({
      orgId: input.orgId,
      sessionId: session.id,
      afterSeq: input.afterSeq ?? 0,
      env,
    })
  );
  if (!delta) {
    throw new RunnerControlError(409, "No live terminal for this session.");
  }
  return toPtySnapshot(delta.record, session.id, delta.chunks, delta.latestSeq)!;
}

export async function closeHostedAgentChatTerminal(
  input: HostedTerminalActorInput & { readonly reason?: string }
): Promise<TerminalCloseResult> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedTerminalContext(input);
  const reason = input.reason?.trim() || "Terminal closed.";
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      active: false,
      env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  let ptyId: string | null = null;
  if (
    runner &&
    !runner.revokedAt &&
    isRunnerOnline(runner, new Date()) &&
    runner.capabilities?.terminal === true
  ) {
    const result = (await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId,
        command: { kind: "terminal.close", reason },
        env,
        timeoutMs: 15_000,
        pollIntervalMs: HOSTED_TERMINAL_FAST_CONTROL_POLL_MS,
      }).pipe(Effect.orElseSucceed(() => null))
    )) as Partial<TerminalCloseResult> | null;
    ptyId = typeof result?.ptyId === "string" ? result.ptyId : null;
  }
  const closed = await Effect.runPromise(
    recordHostedTerminalClosedEffect({
      orgId: input.orgId,
      sessionId: session.id,
      ptyId,
      reason,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  return { closed: true, ptyId: ptyId ?? closed?.ptyId ?? null };
}

/**
 * Best-effort close used by thread archive/delete lifecycle hooks on Cloud.
 * Marks the server terminal state closed, turns off 50 ms fast polling, and
 * enqueues `terminal.close` if the runner is online.
 */
export const closeHostedAgentChatTerminalBestEffortEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly reason: string;
  readonly enqueueCloseCommand?: boolean;
  /** Delete all stored terminal chunks and metadata (used when a thread is deleted). */
  readonly deleteData?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const runnerId = input.session.runnerId?.trim() ?? "";
    const ownerUserId = input.session.createdByUserId?.trim() ?? "";
    if (input.deleteData === true) {
      // Ensure durable cleanup marker exists BEFORE deleting chunks so any failure
      // or concurrent in-flight write is cleanly retried/cleaned by the periodic sweep.
      yield* markHostedTerminalCleanupPendingEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        runnerId: runnerId || null,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined));
      const deleted = yield* deleteHostedTerminalDataEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        env,
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false))
      );
      if (deleted) {
        yield* clearHostedTerminalCleanupPendingEffect({
          orgId: input.orgId,
          sessionId: input.session.id,
          env,
        }).pipe(Effect.orElseSucceed(() => false));
      } else {
        // Leave cleanup marker in place and ensure the periodic sweeper retries it.
        ensureRunnerExpirySweeperStarted(env);
      }
    } else {
      yield* recordHostedTerminalClosedEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        reason: input.reason,
        env,
      }).pipe(Effect.orElseSucceed(() => null));
    }
    if (!runnerId) return;
    yield* setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: input.session.id,
      active: false,
      env,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (input.enqueueCloseCommand === true && ownerUserId) {
      yield* enqueueRunnerCommandEffect({
        orgId: input.orgId,
        runnerId,
        env,
        ttlMs: 30_000,
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: input.session.id,
          seq: 0,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: newControlRequestId(),
            ownerUserId,
            command: { kind: "terminal.close", reason: input.reason },
          },
        },
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
  });
