/**
 * T42d hosted preview browser and managed dev server over the T08/T42 runner channel.
 *
 * Security invariants:
 * - Everything runs on the customer's computer via the T08 channel. Nothing runs
 *   on Ontologiql's servers (T01 lockdown stays 100% intact).
 * - Only the thread owner may start, view, or interact with the preview browser
 *   (`actorUserId === session.createdByUserId` AND `runner.ownerUserId === actorUserId`).
 *   Being an org admin gives NO access to another member's preview; another org is
 *   refused on both sides.
 * - A thread with no paired runner still returns 409 (`hosted_execution_blocked`).
 * - Starting preview / dev server requires explicit single-use `"Allow once"` approval,
 *   with WORM audit sealed BEFORE dispatch (T45). Closing and reopening always requires
 *   a fresh approval.
 * - Preview frames are NEVER persisted to `clawql_state` or disk — only explicit
 *   Capture persists a secret-scrubbed artifact on the thread.
 */
import { randomBytes } from "node:crypto";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_PREVIEW_IDLE_CLOSED_REASON,
  RUNNER_PREVIEW_IDLE_TIMEOUT_MS,
  newControlRequestId,
  redactRunnerControlSecrets,
  type PreviewBrowserInput,
  type PreviewCaptureResult,
  type PreviewCloseResult,
  type PreviewDevServerStartResult,
  type PreviewDiscoveredPortResult,
  type PreviewStatusResult,
} from "clawql-agents";
import { Effect } from "effect";

import { DEV_SERVER_URL_REFUSED } from "@/lib/managed/live/agent-chat-dev-server";
import {
  formatVisualReplyDraft,
  journalHostedBrowserCapture,
} from "@/lib/managed/live/agent-chat-hosted-browser";
import {
  clearEphemeralPreviewFrame,
  readEphemeralPreviewFrame,
  waitForEphemeralPreviewFrame,
  type EphemeralPreviewFrame,
} from "@/lib/managed/live/agent-chat-preview-ephemeral";
import {
  deleteHostedPreviewDataEffect,
  readHostedPreviewStateEffect,
  recordHostedPreviewClosedEffect,
  recordHostedPreviewOpenEffect,
  saveHostedPreviewApprovalEffect,
  touchHostedPreviewActivityEffect,
  type HostedPreviewRecord,
} from "@/lib/managed/live/agent-chat-preview-store";
import { getAgentChatRegisteredRepositoryEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import {
  RunnerControlError,
  invokeRunnerControlEffect,
  loadSessionForRunnerControlEffect,
  requireRunnerSessionForControl,
} from "@/lib/managed/live/agent-chat-runner-control";
import {
  appendAgentChatActivity,
  mutateAgentChatJournalEffect,
  type AgentChatBrowserCapture,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  enqueueRunnerCommandEffect,
  setRunnerActiveTerminalEffect,
} from "@/lib/managed/live/runner-channel";
import {
  getRunnerRecordEffect,
  isRunnerOnline,
  type RunnerRecord,
} from "@/lib/managed/live/runners";

const HOSTED_PREVIEW_ALLOW_ONCE_MS = 15 * 60 * 1000;
const HOSTED_PREVIEW_FAST_CONTROL_POLL_MS = 20;

export type HostedPreviewActorInput = {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly env?: NodeJS.ProcessEnv;
};

export type HostedAgentChatPreviewStatus = {
  readonly available: boolean;
  readonly running: boolean;
  readonly approval: "required" | "allowed" | "rejected";
  readonly url: string | null;
  readonly title: string | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly reason: string | null;
  readonly sandboxMode: string | null;
  readonly ports: readonly PreviewDiscoveredPortResult[];
  readonly devServerRunning: boolean;
  readonly devServerPid: number | null;
  readonly hostLabel: string | null;
  readonly frameSeq: number;
};

function previewFastPollKey(sessionId: string): string {
  return `preview:${sessionId}`;
}

function resolvedPreviewIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.CLAWQL_RUNNER_PREVIEW_IDLE_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : RUNNER_PREVIEW_IDLE_TIMEOUT_MS;
}

function isPreviewIdleExpired(
  record: HostedPreviewRecord | null,
  nowMs: number,
  idleTimeoutMs: number
): boolean {
  if (!record || !record.open) return false;
  const lastMs = Date.parse(record.lastActivityAt);
  if (!Number.isFinite(lastMs)) return false;
  return nowMs - lastMs >= idleTimeoutMs;
}

function previewApprovalForActor(
  record: HostedPreviewRecord | null,
  actorUserId: string,
  nowMs: number
): "required" | "allowed" | "rejected" {
  if (record?.open && record.openedByUserId === actorUserId) {
    return "allowed";
  }
  const approval = record?.approval;
  if (!approval || approval.actorUserId !== actorUserId) return "required";
  const exp = Date.parse(approval.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return "required";
  if (approval.state === "reject-once") return "rejected";
  return "allowed";
}

async function journalHostedPreview(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly detail: string;
  readonly outcome: "allowed" | "blocked";
  readonly env: NodeJS.ProcessEnv;
  readonly wormEntryId?: string | null;
}): Promise<AgentChatSession> {
  return Effect.runPromise(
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

async function loadOwnedHostedPreviewContext(input: HostedPreviewActorInput): Promise<{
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

function assertRunnerReadyForPreview(runner: RunnerRecord | null, now: Date): RunnerRecord {
  if (!runner) {
    throw new RunnerControlError(409, "Your computer is not connected.");
  }
  if (runner.revokedAt || !isRunnerOnline(runner, now)) {
    throw new RunnerControlError(409, "Your computer is offline.");
  }
  if (runner.capabilities?.preview !== true) {
    throw new RunnerControlError(
      409,
      "Update the runner on your computer to use the preview browser."
    );
  }
  return runner;
}

async function closeServerPreviewStateForOfflineOrIdle(input: {
  readonly orgId: string;
  readonly runnerId: string;
  readonly sessionId: string;
  readonly reason: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<HostedPreviewRecord | null> {
  clearEphemeralPreviewFrame({ orgId: input.orgId, sessionId: input.sessionId });
  const closed = await Effect.runPromise(
    recordHostedPreviewClosedEffect({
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
      sessionId: previewFastPollKey(input.sessionId),
      active: false,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  return closed;
}

function toHostedPreviewStatus(input: {
  readonly available: boolean;
  readonly approval: "required" | "allowed" | "rejected";
  readonly runnerLabel: string | null;
  readonly raw: Partial<PreviewStatusResult> | null;
  readonly reason?: string | null;
}): HostedAgentChatPreviewStatus {
  return {
    available: input.available,
    running: Boolean(input.raw?.running),
    approval: input.approval,
    url: typeof input.raw?.url === "string" ? input.raw.url : null,
    title: typeof input.raw?.title === "string" ? input.raw.title : null,
    viewport:
      input.raw?.viewport &&
      typeof input.raw.viewport.width === "number" &&
      typeof input.raw.viewport.height === "number"
        ? input.raw.viewport
        : { width: 1280, height: 800 },
    reason: input.reason ?? (typeof input.raw?.reason === "string" ? input.raw.reason : null),
    sandboxMode: typeof input.raw?.sandboxMode === "string" ? input.raw.sandboxMode : null,
    ports: Array.isArray(input.raw?.ports) ? input.raw.ports : [],
    devServerRunning: input.raw?.devServerRunning === true,
    devServerPid: typeof input.raw?.devServerPid === "number" ? input.raw.devServerPid : null,
    hostLabel: input.runnerLabel,
    frameSeq: typeof input.raw?.frameSeq === "number" ? input.raw.frameSeq : 0,
  };
}

export async function readHostedAgentChatPreviewStatus(
  input: HostedPreviewActorInput
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const now = new Date();
  let state = await Effect.runPromise(
    readHostedPreviewStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  if (!runner) {
    return toHostedPreviewStatus({
      available: false,
      approval: previewApprovalForActor(state, actorUserId, now.getTime()),
      runnerLabel: null,
      raw: null,
      reason: "Your computer is not connected.",
    });
  }
  if (runner.revokedAt || !isRunnerOnline(runner, now)) {
    if (state?.open) {
      state = await closeServerPreviewStateForOfflineOrIdle({
        orgId: input.orgId,
        runnerId,
        sessionId: session.id,
        reason: "Your computer is offline.",
        env,
      });
    }
    return toHostedPreviewStatus({
      available: false,
      approval: previewApprovalForActor(state, actorUserId, now.getTime()),
      runnerLabel: runner.label,
      raw: null,
      reason: "Your computer is offline.",
    });
  }
  if (runner.capabilities?.preview !== true) {
    return toHostedPreviewStatus({
      available: false,
      approval: previewApprovalForActor(state, actorUserId, now.getTime()),
      runnerLabel: runner.label,
      raw: null,
      reason: "Update the runner on your computer to use the preview browser.",
    });
  }
  const idleMs = resolvedPreviewIdleTimeoutMs(env);
  if (isPreviewIdleExpired(state, now.getTime(), idleMs)) {
    state = await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      reason: RUNNER_PREVIEW_IDLE_CLOSED_REASON,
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
            command: { kind: "preview.close", reason: RUNNER_PREVIEW_IDLE_CLOSED_REASON },
          },
        },
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
  }
  const approval = previewApprovalForActor(state, actorUserId, now.getTime());
  if (!state?.open) {
    return toHostedPreviewStatus({
      available: true,
      approval,
      runnerLabel: runner.label,
      raw: null,
      reason: state?.closedReason ?? null,
    });
  }
  const cachedFrame = readEphemeralPreviewFrame({
    orgId: input.orgId,
    sessionId: session.id,
    actorUserId,
    runnerId,
  });
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: { kind: "preview.status", requestFrame: !cachedFrame },
      env,
      timeoutMs: 15_000,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    }).pipe(Effect.orElseSucceed(() => null))
  )) as Partial<PreviewStatusResult> | null;
  if (raw && raw.running === false && state.open) {
    await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      reason: raw.reason ?? "Preview closed.",
      env,
    });
    return toHostedPreviewStatus({
      available: true,
      approval: "required",
      runnerLabel: runner.label,
      raw,
    });
  }
  return toHostedPreviewStatus({
    available: true,
    approval,
    runnerLabel: runner.label,
    raw,
  });
}

export async function decideHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly decision: "allow-once" | "reject-once" }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const now = new Date();
  assertRunnerReadyForPreview(runner, now);
  // T45: Seal WORM audit BEFORE recording approval or dispatching.
  const worm = await Effect.runPromise(
    appendManagedAuditChainEntryEffect({
      env,
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: actorUserId,
        action: "agent_chat.preview_decision",
        outcome: `${input.decision} session=${session.id}`,
        tone: input.decision === "allow-once" ? "warn" : "ok",
      },
    })
  );
  const expiresAt = new Date(now.getTime() + HOSTED_PREVIEW_ALLOW_ONCE_MS).toISOString();
  await Effect.runPromise(
    saveHostedPreviewApprovalEffect({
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
  await journalHostedPreview({
    orgId: input.orgId,
    sessionId: session.id,
    title: input.decision === "allow-once" ? "Preview browser allowed" : "Preview browser rejected",
    detail:
      input.decision === "allow-once"
        ? "The thread owner allowed the preview browser once on their computer for this thread."
        : "The thread owner rejected the preview browser.",
    outcome: input.decision === "allow-once" ? "allowed" : "blocked",
    env,
    wormEntryId: worm.id,
  });
  if (input.decision === "reject-once") {
    clearEphemeralPreviewFrame({ orgId: input.orgId, sessionId: session.id });
    await Effect.runPromise(
      setRunnerActiveTerminalEffect({
        orgId: input.orgId,
        runnerId,
        sessionId: previewFastPollKey(session.id),
        active: false,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
    await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId,
        command: { kind: "preview.close", reason: "Preview rejected." },
        env,
        timeoutMs: 10_000,
        pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
      }).pipe(Effect.orElseSucceed(() => null))
    );
  }
  return readHostedAgentChatPreviewStatus({ ...input, env });
}

async function requireApprovedHostedPreview(
  input: HostedPreviewActorInput,
  options?: { readonly requireAlreadyOpen?: boolean }
): Promise<{
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly runnerId: string;
  readonly actorUserId: string;
  readonly runner: RunnerRecord;
  readonly state: HostedPreviewRecord | null;
}> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const now = new Date();
  if (runner && (runner.revokedAt || !isRunnerOnline(runner, now))) {
    await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      reason: "Your computer is offline.",
      env,
    });
  }
  const readyRunner = assertRunnerReadyForPreview(runner, now);
  const state = await Effect.runPromise(
    readHostedPreviewStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  if (previewApprovalForActor(state, actorUserId, now.getTime()) !== "allowed") {
    throw new RunnerControlError(
      400,
      "Approval is required before starting the preview browser or dev server."
    );
  }
  if (options?.requireAlreadyOpen && (!state?.open || state.openedByUserId !== actorUserId)) {
    throw new RunnerControlError(409, "Preview browser is not running.");
  }
  return { env, session, runnerId, actorUserId, runner: readyRunner, state };
}

export async function startHostedAgentChatPreview(
  input: HostedPreviewActorInput & {
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
  }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, runnerId, actorUserId, runner, state } =
    await requireApprovedHostedPreview(input);
  const alreadyOpen = Boolean(state?.open && state.openedByUserId === actorUserId);
  if (!alreadyOpen) {
    // T45: Seal WORM audit BEFORE dispatching preview.start to the runner.
    const worm = await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: `aud_${randomBytes(8).toString("hex")}`,
          orgId: input.orgId,
          time: clockTime(),
          actor: actorUserId,
          action: "agent_chat.preview.start",
          outcome: `About to start preview browser on paired computer ${runnerId} for session ${session.id}`,
          tone: "warn",
        },
      })
    );
    await journalHostedPreview({
      orgId: input.orgId,
      sessionId: session.id,
      title: "Preview browser starting",
      detail:
        "Preview browser starting on your computer with a fresh empty profile and loopback-only access.",
      outcome: "allowed",
      env,
      wormEntryId: worm.id,
    });
  }
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: previewFastPollKey(session.id),
      active: true,
      ttlMs: resolvedPreviewIdleTimeoutMs(env),
      env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "preview.start",
        ...(input.viewportWidth !== undefined ? { viewportWidth: input.viewportWidth } : {}),
        ...(input.viewportHeight !== undefined ? { viewportHeight: input.viewportHeight } : {}),
      },
      env,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<PreviewStatusResult> | null;
  if (!raw || raw.running !== true) {
    throw new RunnerControlError(
      503,
      typeof raw?.reason === "string" && raw.reason.trim()
        ? raw.reason.trim()
        : "The preview browser is unavailable on your computer."
    );
  }
  // Consume single-use allow-once approval upon successful start.
  await Effect.runPromise(
    recordHostedPreviewOpenEffect({
      orgId: input.orgId,
      sessionId: session.id,
      runnerId,
      ownerUserId: actorUserId,
      openedByUserId: actorUserId,
      previewId: typeof raw.previewId === "string" ? raw.previewId : null,
      devServerRunning: raw.devServerRunning === true,
      env,
    })
  );
  return toHostedPreviewStatus({
    available: true,
    approval: "allowed",
    runnerLabel: runner.label,
    raw,
  });
}

export async function startHostedAgentChatDevServer(
  input: HostedPreviewActorInput & {
    readonly actor: string;
    readonly url?: string | null;
    readonly command?: string | null;
  }
): Promise<{
  readonly session: AgentChatSession;
  readonly ports: readonly PreviewDiscoveredPortResult[];
  readonly pid: number | null;
}> {
  if (typeof input.url === "string" && input.url.trim()) {
    throw new RunnerControlError(
      400,
      "A typed URL does not start a managed dev server.",
      DEV_SERVER_URL_REFUSED
    );
  }
  // Client-supplied commands are ignored; org repository record is the only source (ADR 0023).
  void input.command;
  const { env, session, runnerId, actorUserId, state } = await requireApprovedHostedPreview(input);
  const repositoryId = session.repository?.repositoryId?.trim();
  if (!repositoryId) {
    throw new RunnerControlError(400, "This thread has no registered repository start command.");
  }
  const registered = await Effect.runPromise(
    getAgentChatRegisteredRepositoryEffect({
      orgId: input.orgId,
      repositoryId,
      env,
    }).pipe(Effect.mapError((err) => new RunnerControlError(503, err.message)))
  );
  const storedCommand = registered?.startCommand?.trim() ?? "";
  if (!storedCommand) {
    throw new RunnerControlError(400, "No start command is stored for this repository.");
  }

  // T45: Seal WORM audit BEFORE dispatching dev server start to the runner.
  const worm = await Effect.runPromise(
    appendManagedAuditChainEntryEffect({
      env,
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actor,
        action: "agent_chat.dev_server.start",
        outcome:
          `About to start managed dev server on paired computer ${runnerId}: ${storedCommand}`.slice(
            0,
            500
          ),
        tone: "warn",
      },
    })
  );
  await journalHostedPreview({
    orgId: input.orgId,
    sessionId: session.id,
    title: "Managed dev server start",
    detail: storedCommand,
    outcome: "allowed",
    env,
    wormEntryId: worm.id,
  });

  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: previewFastPollKey(session.id),
      active: true,
      ttlMs: resolvedPreviewIdleTimeoutMs(env),
      env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );

  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "preview.dev_server.start",
        command: storedCommand,
      },
      env,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<PreviewDevServerStartResult> | null;
  const ports = Array.isArray(raw?.ports) ? raw.ports : [];
  const pid = typeof raw?.pid === "number" ? raw.pid : null;

  // Consume single-use allow-once approval on start (keeps open=true if already open, or marks open).
  await Effect.runPromise(
    recordHostedPreviewOpenEffect({
      orgId: input.orgId,
      sessionId: session.id,
      runnerId,
      ownerUserId: actorUserId,
      openedByUserId: actorUserId,
      previewId: state?.previewId ?? null,
      devServerRunning: true,
      env,
    })
  );

  const updated = await journalHostedPreview({
    orgId: input.orgId,
    sessionId: session.id,
    title: "Managed dev server started",
    detail: pid ? `pid ${pid} on your computer` : storedCommand,
    outcome: "allowed",
    env,
    wormEntryId: worm.id,
  });
  return { session: updated, ports, pid };
}

export async function navigateHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly url?: string; readonly port?: number }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, actorUserId, runner } = await requireApprovedHostedPreview(input, {
    requireAlreadyOpen: true,
  });
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "preview.navigate",
        ...(typeof input.url === "string" && input.url.trim() ? { url: input.url.trim() } : {}),
        ...(typeof input.port === "number" && Number.isFinite(input.port)
          ? { port: input.port }
          : {}),
      },
      env,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<PreviewStatusResult> | null;
  await Effect.runPromise(
    touchHostedPreviewActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  return toHostedPreviewStatus({
    available: true,
    approval: "allowed",
    runnerLabel: runner.label,
    raw,
  });
}

export async function inputHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly input: PreviewBrowserInput }
): Promise<{ readonly ok: true; readonly status: HostedAgentChatPreviewStatus }> {
  const { env, session, actorUserId, runner } = await requireApprovedHostedPreview(input, {
    requireAlreadyOpen: true,
  });
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "preview.input",
        input: input.input,
      },
      env,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    })
  )) as { readonly ok?: boolean; readonly status?: Partial<PreviewStatusResult> } | null;
  await Effect.runPromise(
    touchHostedPreviewActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  return {
    ok: true,
    status: toHostedPreviewStatus({
      available: true,
      approval: "allowed",
      runnerLabel: runner.label,
      raw: raw?.status ?? null,
    }),
  };
}

export async function resizeHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly width: number; readonly height: number }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, actorUserId, runner } = await requireApprovedHostedPreview(input, {
    requireAlreadyOpen: true,
  });
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "preview.resize",
        width: input.width,
        height: input.height,
      },
      env,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<PreviewStatusResult> | null;
  await Effect.runPromise(
    touchHostedPreviewActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  return toHostedPreviewStatus({
    available: true,
    approval: "allowed",
    runnerLabel: runner.label,
    raw,
  });
}

export async function captureHostedAgentChatPreview(
  input: HostedPreviewActorInput & {
    readonly x?: number;
    readonly y?: number;
    readonly frameWidth?: number;
    readonly frameHeight?: number;
  }
): Promise<{
  readonly session: AgentChatSession;
  readonly capture: AgentChatBrowserCapture;
  readonly draft: string;
}> {
  const { env, session, actorUserId } = await requireApprovedHostedPreview(input, {
    requireAlreadyOpen: true,
  });
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "preview.capture",
        ...(typeof input.x === "number" && Number.isFinite(input.x) ? { x: input.x } : {}),
        ...(typeof input.y === "number" && Number.isFinite(input.y) ? { y: input.y } : {}),
        ...(typeof input.frameWidth === "number" && Number.isFinite(input.frameWidth)
          ? { frameWidth: input.frameWidth }
          : {}),
        ...(typeof input.frameHeight === "number" && Number.isFinite(input.frameHeight)
          ? { frameHeight: input.frameHeight }
          : {}),
      },
      env,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<PreviewCaptureResult> | null;
  if (!raw || typeof raw.html !== "string" || !raw.html) {
    throw new RunnerControlError(400, "Capture did not record page details.");
  }
  const scrubbedCapture = {
    url: redactRunnerControlSecrets(typeof raw.url === "string" ? raw.url : "about:blank").slice(
      0,
      2048
    ),
    selector: redactRunnerControlSecrets(
      typeof raw.selector === "string" ? raw.selector : "document"
    ).slice(0, 500),
    html: redactRunnerControlSecrets(raw.html).slice(0, 20_000),
    css: redactRunnerControlSecrets(typeof raw.css === "string" ? raw.css : "").slice(0, 8_000),
    pngBase64: typeof raw.pngBase64 === "string" ? raw.pngBase64.slice(0, 400_000) : "",
  };
  const journaled = await journalHostedBrowserCapture({
    orgId: input.orgId,
    sessionId: session.id,
    capture: scrubbedCapture,
    env,
  });
  await Effect.runPromise(
    touchHostedPreviewActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  return {
    session: journaled.session,
    capture: journaled.capture,
    draft: formatVisualReplyDraft(journaled.capture),
  };
}

export async function readHostedAgentChatPreviewFrame(
  input: HostedPreviewActorInput & { readonly ifNoneMatch?: string | null }
): Promise<
  | {
      readonly kind: "not_modified";
      readonly sha256: string;
      readonly frameSeq: number;
      readonly url: string | null;
    }
  | { readonly kind: "frame"; readonly frame: EphemeralPreviewFrame }
> {
  const { env, session, runnerId, actorUserId } = await requireApprovedHostedPreview(input, {
    requireAlreadyOpen: true,
  });
  let frame = readEphemeralPreviewFrame({
    orgId: input.orgId,
    sessionId: session.id,
    actorUserId,
    runnerId,
  });
  if (!frame) {
    // Ephemeral cache is cold (e.g. fresh tab or server start) — ask runner to push current frame.
    const waiter = waitForEphemeralPreviewFrame({
      orgId: input.orgId,
      sessionId: session.id,
      actorUserId,
      runnerId,
      timeoutMs: 3_000,
    });
    await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId,
        command: { kind: "preview.status", requestFrame: true },
        env,
        timeoutMs: 10_000,
        pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
      }).pipe(Effect.orElseSucceed(() => null))
    );
    frame = await waiter;
  }
  if (!frame) {
    throw new RunnerControlError(503, "No preview frame is available yet.");
  }
  const cleanEtag = input.ifNoneMatch?.trim().replace(/^W\//, "").replace(/^"|"$/g, "") ?? "";
  if (cleanEtag && cleanEtag === frame.sha256) {
    return {
      kind: "not_modified",
      sha256: frame.sha256,
      frameSeq: frame.frameSeq,
      url: frame.url,
    };
  }
  return { kind: "frame", frame };
}

export async function closeHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly reason?: string }
): Promise<PreviewCloseResult> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const reason = input.reason?.trim() || "Preview closed.";
  clearEphemeralPreviewFrame({ orgId: input.orgId, sessionId: session.id });
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: previewFastPollKey(session.id),
      active: false,
      env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );
  let result: PreviewCloseResult = { closed: false, previewId: null, devServerStopped: false };
  if (
    runner &&
    !runner.revokedAt &&
    isRunnerOnline(runner, new Date()) &&
    runner.capabilities?.preview === true
  ) {
    const raw = (await Effect.runPromise(
      invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId,
        command: { kind: "preview.close", reason },
        env,
        timeoutMs: 15_000,
        pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
      }).pipe(Effect.orElseSucceed(() => null))
    )) as Partial<PreviewCloseResult> | null;
    if (raw) {
      result = {
        closed: Boolean(raw.closed),
        previewId: typeof raw.previewId === "string" ? raw.previewId : null,
        devServerStopped: Boolean(raw.devServerStopped),
      };
    }
  }
  await Effect.runPromise(
    recordHostedPreviewClosedEffect({
      orgId: input.orgId,
      sessionId: session.id,
      reason,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  return result;
}

/** Best-effort server + runner cleanup when a thread is archived or soft-deleted. */
export const closeHostedAgentChatPreviewBestEffortEffect = (input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly reason: string;
  readonly enqueueCloseCommand?: boolean;
  readonly deleteData?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    clearEphemeralPreviewFrame({ orgId: input.orgId, sessionId: input.session.id });
    const runnerId = input.session.runnerId?.trim() ?? "";
    if (runnerId) {
      yield* setRunnerActiveTerminalEffect({
        orgId: input.orgId,
        runnerId,
        sessionId: previewFastPollKey(input.session.id),
        active: false,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (input.enqueueCloseCommand !== false) {
        const ownerUserId = input.session.createdByUserId?.trim() ?? "";
        if (ownerUserId) {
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
                command: { kind: "preview.close", reason: input.reason },
              },
            },
          }).pipe(Effect.orElseSucceed(() => undefined));
        }
      }
    }
    if (input.deleteData) {
      yield* deleteHostedPreviewDataEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined));
    } else {
      yield* recordHostedPreviewClosedEffect({
        orgId: input.orgId,
        sessionId: input.session.id,
        reason: input.reason,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
  });
