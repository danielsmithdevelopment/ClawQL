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
 * - Preview browser (`target: "browser"`) and managed dev server (`target: "dev_server"`)
 *   have SEPARATE single-use `"Allow once"` approvals and SEPARATE 30-minute idle timers.
 *   Approving one NEVER allows the other, even while the other is running!
 * - Dev server approval pins the SHA-256 `commandHash` of the exact org-stored `startCommand`
 *   shown to the owner. If the stored command changes before start, BOTH server and runner
 *   refuse (`409 command_changed`).
 * - WORM audit is sealed BEFORE saving approval or dispatching start (T45).
 * - Preview frames live ONLY in `public.clawql_preview_frames` (UNLOGGED, encrypted, 30s TTL)
 *   or in-memory LRU — NEVER in `clawql_state`, server disk, or thread journal unless
 *   explicitly captured (preserving real image MIME type `image/png` or `image/jpeg`).
 */
import { randomBytes } from "node:crypto";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_DEV_SERVER_IDLE_CLOSED_REASON,
  RUNNER_PREVIEW_IDLE_CLOSED_REASON,
  RUNNER_PREVIEW_IDLE_TIMEOUT_MS,
  RUNNER_PREVIEW_WATCHER_PAUSE_MS,
  hashPreviewStartCommand,
  newControlRequestId,
  redactRunnerControlSecrets,
  type PreviewBrowserInput,
  type PreviewCaptureMimeType,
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
  clearPreviewFrameEffect,
  readPreviewFrameEffect,
  waitForEphemeralPreviewFrame,
  type EphemeralPreviewFrame,
} from "@/lib/managed/live/agent-chat-preview-ephemeral";
import {
  clearHostedPreviewDevServerApprovalEffect,
  consumeHostedPreviewBrowserApprovalForStartEffect,
  consumeHostedPreviewDevServerApprovalForStartEffect,
  deleteHostedPreviewDataEffect,
  readHostedPreviewStateEffect,
  recordHostedPreviewBrowserOpenEffect,
  recordHostedPreviewClosedEffect,
  recordHostedPreviewDevServerStartEffect,
  saveHostedPreviewBrowserApprovalEffect,
  saveHostedPreviewDevServerApprovalEffect,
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
  ensureRunnerExpirySweeperStarted,
  setRunnerActiveTerminalEffect,
} from "@/lib/managed/live/runner-channel";
import {
  getRunnerRecordEffect,
  isRunnerOnline,
  type RunnerRecord,
} from "@/lib/managed/live/runners";

const HOSTED_PREVIEW_ALLOW_ONCE_MS = 15 * 60 * 1000;
const HOSTED_PREVIEW_FAST_CONTROL_POLL_MS = 20;

export type HostedPreviewApprovalTarget = "browser" | "dev_server";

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
  /** Backwards-compatible alias for `browserApproval`. */
  readonly approval: "required" | "allowed" | "rejected";
  readonly browserApproval: "required" | "allowed" | "rejected";
  readonly devServerApproval: "required" | "allowed" | "rejected";
  /** Exact org-stored repository start command shown in the dev server approval prompt. */
  readonly storedStartCommand: string | null;
  readonly storedStartCommandHash: string | null;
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
  readonly browser: {
    readonly open: boolean;
    readonly url: string | null;
    readonly paused: boolean;
    readonly startedAt: string | null;
    readonly lastActivityAt: string | null;
    readonly idleDeadlineAt: string | null;
  };
  readonly devServer: {
    readonly running: boolean;
    readonly pid: number | null;
    readonly port: number | null;
    readonly commandHash: string | null;
    readonly startedAt: string | null;
    readonly lastActivityAt: string | null;
    readonly idleDeadlineAt: string | null;
  };
};

function previewFastPollKey(sessionId: string): string {
  return `preview:${sessionId}`;
}

function resolvedPreviewIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.CLAWQL_RUNNER_PREVIEW_IDLE_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : RUNNER_PREVIEW_IDLE_TIMEOUT_MS;
}

function isTimestampIdleExpired(
  lastActivityAt: string | null | undefined,
  nowMs: number,
  idleTimeoutMs: number
): boolean {
  if (!lastActivityAt) return false;
  const lastMs = Date.parse(lastActivityAt);
  if (!Number.isFinite(lastMs)) return false;
  return nowMs - lastMs >= idleTimeoutMs;
}

function browserApprovalForActor(
  record: HostedPreviewRecord | null,
  actorUserId: string,
  nowMs: number
): "required" | "allowed" | "rejected" {
  if (record?.browser.open && record.browser.openedByUserId === actorUserId) {
    return "allowed";
  }
  const approval = record?.browserApproval;
  if (!approval || approval.actorUserId !== actorUserId) return "required";
  const exp = Date.parse(approval.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return "required";
  if (approval.state === "reject-once") return "rejected";
  return "allowed";
}

function devServerApprovalForActor(
  record: HostedPreviewRecord | null,
  actorUserId: string,
  currentCommandHash: string | null,
  nowMs: number
): "required" | "allowed" | "rejected" {
  const approval = record?.devServerApproval;
  if (!approval || approval.actorUserId !== actorUserId) return "required";
  const exp = Date.parse(approval.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return "required";
  if (approval.state === "reject-once") return "rejected";
  if (!currentCommandHash || approval.commandHash !== currentCommandHash) {
    return "required";
  }
  return "allowed";
}

async function resolveOrgStoredStartCommand(input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env: NodeJS.ProcessEnv;
}): Promise<{ readonly command: string; readonly commandHash: string } | null> {
  const repositoryId = input.session.repository?.repositoryId?.trim();
  if (!repositoryId) return null;
  const registered = await Effect.runPromise(
    getAgentChatRegisteredRepositoryEffect({
      orgId: input.orgId,
      repositoryId,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  const command = registered?.startCommand?.trim() ?? "";
  if (!command) return null;
  return { command, commandHash: hashPreviewStartCommand(command) };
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
  readonly target: "all" | "browser" | "dev_server";
  readonly reason: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<HostedPreviewRecord | null> {
  if (input.target === "all" || input.target === "browser") {
    await Effect.runPromise(
      clearPreviewFrameEffect({
        orgId: input.orgId,
        sessionId: input.sessionId,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
  }
  const closed = await Effect.runPromise(
    recordHostedPreviewClosedEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      target: input.target,
      reason: input.reason,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  if (!closed?.browser.open) {
    await Effect.runPromise(
      setRunnerActiveTerminalEffect({
        orgId: input.orgId,
        runnerId: input.runnerId,
        sessionId: previewFastPollKey(input.sessionId),
        active: false,
        env: input.env,
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
  }
  return closed;
}

function toHostedPreviewStatus(input: {
  readonly available: boolean;
  readonly browserApproval: "required" | "allowed" | "rejected";
  readonly devServerApproval: "required" | "allowed" | "rejected";
  readonly storedCommand: { readonly command: string; readonly commandHash: string } | null;
  readonly state: HostedPreviewRecord | null;
  readonly runnerLabel: string | null;
  readonly raw: Partial<PreviewStatusResult> | null;
  readonly reason?: string | null;
}): HostedAgentChatPreviewStatus {
  const browserOpen = Boolean(input.raw?.browser?.open ?? input.raw?.running ?? false);
  const devServerRunning = Boolean(
    input.raw?.devServer?.running ??
    input.raw?.devServerRunning ??
    input.state?.devServer.running ??
    false
  );
  const browserUrl = typeof input.raw?.url === "string" ? input.raw.url : null;
  return {
    available: input.available,
    running: browserOpen,
    approval: input.browserApproval,
    browserApproval: input.browserApproval,
    devServerApproval: input.devServerApproval,
    storedStartCommand: input.storedCommand?.command ?? null,
    storedStartCommandHash: input.storedCommand?.commandHash ?? null,
    url: browserUrl,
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
    devServerRunning,
    devServerPid:
      typeof input.raw?.devServer?.pid === "number"
        ? input.raw.devServer.pid
        : typeof input.raw?.devServerPid === "number"
          ? input.raw.devServerPid
          : (input.state?.devServer.pid ?? null),
    hostLabel: input.runnerLabel,
    frameSeq: typeof input.raw?.frameSeq === "number" ? input.raw.frameSeq : 0,
    browser: {
      open: browserOpen,
      url: browserUrl,
      paused: input.raw?.browser?.paused === true,
      startedAt: input.raw?.browser?.startedAt ?? input.state?.browser.startedAt ?? null,
      lastActivityAt:
        input.raw?.browser?.lastActivityAt ?? input.state?.browser.lastActivityAt ?? null,
      idleDeadlineAt:
        input.raw?.browser?.idleDeadlineAt ?? input.state?.browser.idleDeadlineAt ?? null,
    },
    devServer: {
      running: devServerRunning,
      pid:
        typeof input.raw?.devServer?.pid === "number"
          ? input.raw.devServer.pid
          : (input.state?.devServer.pid ?? null),
      port:
        typeof input.raw?.devServer?.port === "number"
          ? input.raw.devServer.port
          : (input.state?.devServer.port ?? null),
      commandHash: input.raw?.devServer?.commandHash ?? input.state?.devServer.commandHash ?? null,
      startedAt: input.raw?.devServer?.startedAt ?? input.state?.devServer.startedAt ?? null,
      lastActivityAt:
        input.raw?.devServer?.lastActivityAt ?? input.state?.devServer.lastActivityAt ?? null,
      idleDeadlineAt:
        input.raw?.devServer?.idleDeadlineAt ?? input.state?.devServer.idleDeadlineAt ?? null,
    },
  };
}

export async function readHostedAgentChatPreviewStatus(
  input: HostedPreviewActorInput
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const now = new Date();
  const storedCommand = await resolveOrgStoredStartCommand({ orgId: input.orgId, session, env });
  let state = await Effect.runPromise(
    readHostedPreviewStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  if (!runner) {
    return toHostedPreviewStatus({
      available: false,
      browserApproval: browserApprovalForActor(state, actorUserId, now.getTime()),
      devServerApproval: devServerApprovalForActor(
        state,
        actorUserId,
        storedCommand?.commandHash ?? null,
        now.getTime()
      ),
      storedCommand,
      state,
      runnerLabel: null,
      raw: null,
      reason: "Your computer is not connected.",
    });
  }
  if (runner.revokedAt || !isRunnerOnline(runner, now)) {
    if (state?.browser.open || state?.devServer.running) {
      state = await closeServerPreviewStateForOfflineOrIdle({
        orgId: input.orgId,
        runnerId,
        sessionId: session.id,
        target: "all",
        reason: "Your computer is offline.",
        env,
      });
    }
    return toHostedPreviewStatus({
      available: false,
      browserApproval: browserApprovalForActor(state, actorUserId, now.getTime()),
      devServerApproval: devServerApprovalForActor(
        state,
        actorUserId,
        storedCommand?.commandHash ?? null,
        now.getTime()
      ),
      storedCommand,
      state,
      runnerLabel: runner.label,
      raw: null,
      reason: "Your computer is offline.",
    });
  }
  if (runner.capabilities?.preview !== true) {
    return toHostedPreviewStatus({
      available: false,
      browserApproval: browserApprovalForActor(state, actorUserId, now.getTime()),
      devServerApproval: devServerApprovalForActor(
        state,
        actorUserId,
        storedCommand?.commandHash ?? null,
        now.getTime()
      ),
      storedCommand,
      state,
      runnerLabel: runner.label,
      raw: null,
      reason: "Update the runner on your computer to use the preview browser.",
    });
  }

  // Item 5: Check browser idle timer and dev server idle timer INDEPENDENTLY!
  const idleMs = resolvedPreviewIdleTimeoutMs(env);
  if (
    state?.browser.open &&
    isTimestampIdleExpired(state.browser.lastActivityAt, now.getTime(), idleMs)
  ) {
    state = await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      target: "browser",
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
            command: {
              kind: "preview.close",
              target: "browser",
              reason: RUNNER_PREVIEW_IDLE_CLOSED_REASON,
            },
          },
        },
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
  }
  if (
    state?.devServer.running &&
    isTimestampIdleExpired(state.devServer.lastActivityAt, now.getTime(), idleMs)
  ) {
    state = await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      target: "dev_server",
      reason: RUNNER_DEV_SERVER_IDLE_CLOSED_REASON,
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
            command: {
              kind: "preview.close",
              target: "dev_server",
              reason: RUNNER_DEV_SERVER_IDLE_CLOSED_REASON,
            },
          },
        },
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
  }

  const browserApproval = browserApprovalForActor(state, actorUserId, now.getTime());
  const devServerApproval = devServerApprovalForActor(
    state,
    actorUserId,
    storedCommand?.commandHash ?? null,
    now.getTime()
  );

  // Only poll the runner when either browser OR dev server is active on this session.
  if (!state?.browser.open && !state?.devServer.running) {
    return toHostedPreviewStatus({
      available: true,
      browserApproval,
      devServerApproval,
      storedCommand,
      state,
      runnerLabel: runner.label,
      raw: null,
      reason: state?.browser.closedReason ?? null,
    });
  }

  const cachedFrame = state.browser.open
    ? await Effect.runPromise(
        readPreviewFrameEffect({
          orgId: input.orgId,
          sessionId: session.id,
          actorUserId,
          runnerId,
          env,
        }).pipe(Effect.orElseSucceed(() => null))
      )
    : null;

  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: { kind: "preview.status", requestFrame: state.browser.open && !cachedFrame },
      env,
      timeoutMs: 15_000,
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    }).pipe(Effect.orElseSucceed(() => null))
  )) as Partial<PreviewStatusResult> | null;

  // Reconcile browser and devServer INDEPENDENTLY (never let closed browser wipe a running devServer!).
  if (raw && state.browser.open && raw.browser?.open === false && raw.running === false) {
    state = await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      target: "browser",
      reason: raw.reason ?? "Preview closed.",
      env,
    });
  }
  if (
    raw &&
    state?.devServer.running &&
    raw.devServer?.running === false &&
    raw.devServerRunning === false
  ) {
    state = await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      target: "dev_server",
      reason: "Managed dev server stopped.",
      env,
    });
  }

  return toHostedPreviewStatus({
    available: true,
    browserApproval: browserApprovalForActor(state, actorUserId, now.getTime()),
    devServerApproval: devServerApprovalForActor(
      state,
      actorUserId,
      storedCommand?.commandHash ?? null,
      now.getTime()
    ),
    storedCommand,
    state,
    runnerLabel: runner.label,
    raw,
  });
}

export async function decideHostedAgentChatPreview(
  input: HostedPreviewActorInput & {
    readonly decision: "allow-once" | "reject-once";
    readonly target?: HostedPreviewApprovalTarget;
    readonly expectedCommandHash?: string;
  }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const now = new Date();
  assertRunnerReadyForPreview(runner, now);
  const target: HostedPreviewApprovalTarget =
    input.target === "dev_server" ? "dev_server" : "browser";
  const expiresAt = new Date(now.getTime() + HOSTED_PREVIEW_ALLOW_ONCE_MS).toISOString();

  if (target === "dev_server") {
    const stored = await resolveOrgStoredStartCommand({ orgId: input.orgId, session, env });
    if (!stored) {
      throw new RunnerControlError(400, "No start command is stored for this repository.");
    }
    const providedHash = input.expectedCommandHash?.trim().toLowerCase() ?? "";
    if (input.decision === "allow-once" && !providedHash) {
      throw new RunnerControlError(
        400,
        "expectedCommandHash is required to approve starting the stored dev server.",
        "command_hash_required"
      );
    }
    if (providedHash && providedHash !== stored.commandHash) {
      throw new RunnerControlError(
        409,
        "The stored start command changed before approval. Review the updated command and try again.",
        "command_changed"
      );
    }
    // T45: Seal WORM audit BEFORE saving dev server approval!
    const worm = await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        env,
        entry: {
          id: `aud_${randomBytes(8).toString("hex")}`,
          orgId: input.orgId,
          time: clockTime(),
          actor: actorUserId,
          action: "agent_chat.dev_server_decision",
          outcome:
            `${input.decision} session=${session.id} cmdHash=${stored.commandHash.slice(0, 12)} cmd=${stored.command}`.slice(
              0,
              500
            ),
          tone: input.decision === "allow-once" ? "warn" : "ok",
        },
      })
    );
    await Effect.runPromise(
      saveHostedPreviewDevServerApprovalEffect({
        orgId: input.orgId,
        sessionId: session.id,
        runnerId,
        ownerUserId: actorUserId,
        actorUserId,
        decision: input.decision,
        commandHash: stored.commandHash,
        expiresAt,
        env,
        now,
      })
    );
    await journalHostedPreview({
      orgId: input.orgId,
      sessionId: session.id,
      title: input.decision === "allow-once" ? "Dev server allowed" : "Dev server rejected",
      detail:
        input.decision === "allow-once"
          ? `The thread owner allowed starting the stored dev server command once (${stored.command}).`
          : "The thread owner rejected starting the stored dev server.",
      outcome: input.decision === "allow-once" ? "allowed" : "blocked",
      env,
      wormEntryId: worm.id,
    });
    if (input.decision === "reject-once") {
      await Effect.runPromise(
        invokeRunnerControlEffect({
          orgId: input.orgId,
          session,
          actorUserId,
          command: { kind: "preview.close", target: "dev_server", reason: "Dev server rejected." },
          env,
          timeoutMs: 10_000,
          pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
        }).pipe(Effect.orElseSucceed(() => null))
      );
    }
    return readHostedAgentChatPreviewStatus({ ...input, env });
  }

  // target === "browser"
  // T45: Seal WORM audit BEFORE recording browser approval or dispatching.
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
  await Effect.runPromise(
    saveHostedPreviewBrowserApprovalEffect({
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
    await Effect.runPromise(
      clearPreviewFrameEffect({ orgId: input.orgId, sessionId: session.id, env }).pipe(
        Effect.orElseSucceed(() => undefined)
      )
    );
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
        command: { kind: "preview.close", target: "browser", reason: "Preview rejected." },
        env,
        timeoutMs: 10_000,
        pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
      }).pipe(Effect.orElseSucceed(() => null))
    );
  }
  return readHostedAgentChatPreviewStatus({ ...input, env });
}

async function requireApprovedHostedBrowser(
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
      target: "all",
      reason: "Your computer is offline.",
      env,
    });
  }
  const readyRunner = assertRunnerReadyForPreview(runner, now);
  const state = await Effect.runPromise(
    readHostedPreviewStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  if (browserApprovalForActor(state, actorUserId, now.getTime()) !== "allowed") {
    throw new RunnerControlError(400, "Approval is required before starting the preview browser.");
  }
  if (
    options?.requireAlreadyOpen &&
    (!state?.browser.open || state.browser.openedByUserId !== actorUserId)
  ) {
    throw new RunnerControlError(409, "Preview browser is not running.");
  }
  return { env, session, runnerId, actorUserId, runner: readyRunner, state };
}

export async function startHostedAgentChatPreview(
  input: HostedPreviewActorInput & {
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
    readonly timeoutMs?: number;
  }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, runnerId, actorUserId, runner, state } =
    await requireApprovedHostedBrowser(input);
  const alreadyOpen = Boolean(state?.browser.open && state.browser.openedByUserId === actorUserId);
  const idleMs = resolvedPreviewIdleTimeoutMs(env);
  if (!alreadyOpen) {
    // T45: Seal WORM audit BEFORE consuming approval or dispatching preview.start to the runner.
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

    // Review item 3: Atomically consume single-use browserApproval BEFORE dispatching preview.start
    // so a runner timeout or failure can NEVER replay the old grant!
    const consumed = await Effect.runPromise(
      consumeHostedPreviewBrowserApprovalForStartEffect({
        orgId: input.orgId,
        sessionId: session.id,
        runnerId,
        ownerUserId: actorUserId,
        actorUserId,
        idleTimeoutMs: idleMs,
        env,
      })
    );
    if (!consumed.ok) {
      throw new RunnerControlError(400, "Approval is required before starting the preview browser.");
    }
  }

  ensureRunnerExpirySweeperStarted(env);
  await Effect.runPromise(
    setRunnerActiveTerminalEffect({
      orgId: input.orgId,
      runnerId,
      sessionId: previewFastPollKey(session.id),
      active: true,
      ttlMs: idleMs,
      env,
    }).pipe(Effect.orElseSucceed(() => undefined))
  );

  let raw: Partial<PreviewStatusResult> | null = null;
  try {
    raw = (await Effect.runPromise(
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
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
      })
    )) as Partial<PreviewStatusResult> | null;
  } catch (error) {
    // Roll back browser.open (approval stays consumed so a retry requires fresh approval).
    if (!alreadyOpen) {
      await closeServerPreviewStateForOfflineOrIdle({
        orgId: input.orgId,
        runnerId,
        sessionId: session.id,
        target: "browser",
        reason: error instanceof Error ? error.message : "Preview failed to start.",
        env,
      });
    }
    throw error;
  }

  if (!raw || raw.running !== true) {
    if (!alreadyOpen) {
      await closeServerPreviewStateForOfflineOrIdle({
        orgId: input.orgId,
        runnerId,
        sessionId: session.id,
        target: "browser",
        reason:
          typeof raw?.reason === "string" && raw.reason.trim()
            ? raw.reason.trim()
            : "The preview browser is unavailable on your computer.",
        env,
      });
    }
    throw new RunnerControlError(
      503,
      typeof raw?.reason === "string" && raw.reason.trim()
        ? raw.reason.trim()
        : "The preview browser is unavailable on your computer."
    );
  }

  const updatedState = await Effect.runPromise(
    recordHostedPreviewBrowserOpenEffect({
      orgId: input.orgId,
      sessionId: session.id,
      runnerId,
      ownerUserId: actorUserId,
      openedByUserId: actorUserId,
      previewId: typeof raw.previewId === "string" ? raw.previewId : null,
      idleTimeoutMs: idleMs,
      env,
    })
  );
  const storedCommand = await resolveOrgStoredStartCommand({ orgId: input.orgId, session, env });
  return toHostedPreviewStatus({
    available: true,
    browserApproval: "allowed",
    devServerApproval: devServerApprovalForActor(
      updatedState,
      actorUserId,
      storedCommand?.commandHash ?? null,
      Date.now()
    ),
    storedCommand,
    state: updatedState,
    runnerLabel: runner.label,
    raw,
  });
}

export async function startHostedAgentChatDevServer(
  input: HostedPreviewActorInput & {
    readonly actor: string;
    readonly url?: string | null;
    readonly command?: string | null;
    readonly timeoutMs?: number;
  }
): Promise<{
  readonly session: AgentChatSession;
  readonly ports: readonly PreviewDiscoveredPortResult[];
  readonly pid: number | null;
  readonly devServer: {
    readonly running: boolean;
    readonly pid: number | null;
    readonly port: number | null;
    readonly commandHash: string;
    readonly startedAt: string;
    readonly lastActivityAt: string;
    readonly idleDeadlineAt: string;
  };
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

  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const now = new Date();
  if (runner && (runner.revokedAt || !isRunnerOnline(runner, now))) {
    await closeServerPreviewStateForOfflineOrIdle({
      orgId: input.orgId,
      runnerId,
      sessionId: session.id,
      target: "all",
      reason: "Your computer is offline.",
      env,
    });
  }
  assertRunnerReadyForPreview(runner, now);

  const stored = await resolveOrgStoredStartCommand({ orgId: input.orgId, session, env });
  if (!stored) {
    const repositoryId = session.repository?.repositoryId?.trim();
    throw new RunnerControlError(
      400,
      repositoryId
        ? "No start command is stored for this repository."
        : "This thread has no registered repository start command."
    );
  }

  // Item 1b & 1c: Verify SEPARATE devServerApproval & commandHash BEFORE sealing WORM audit.
  const state = await Effect.runPromise(
    readHostedPreviewStateEffect({ orgId: input.orgId, sessionId: session.id, env })
  );
  const approval = state?.devServerApproval;
  if (
    !approval ||
    approval.actorUserId !== actorUserId ||
    approval.state !== "allow-once" ||
    !Number.isFinite(Date.parse(approval.expiresAt)) ||
    Date.parse(approval.expiresAt) <= now.getTime()
  ) {
    throw new RunnerControlError(
      400,
      "Explicit approval showing the stored start command is required before starting the dev server."
    );
  }
  if (approval.commandHash !== stored.commandHash) {
    await Effect.runPromise(
      clearHostedPreviewDevServerApprovalEffect({
        orgId: input.orgId,
        sessionId: session.id,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
    throw new RunnerControlError(
      409,
      "The stored start command changed after you approved it. Review the updated command and approve again.",
      "command_changed"
    );
  }

  // T45: Seal WORM audit BEFORE consuming approval or dispatching dev server start.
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
          `About to start managed dev server on paired computer ${runnerId}: ${stored.command}`.slice(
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
    detail: stored.command,
    outcome: "allowed",
    env,
    wormEntryId: worm.id,
  });

  // Review item 3: Atomically consume single-use devServerApproval BEFORE dispatching
  // preview.dev_server.start so a timed-out or failed start can NEVER replay the grant!
  const consumed = await Effect.runPromise(
    consumeHostedPreviewDevServerApprovalForStartEffect({
      orgId: input.orgId,
      sessionId: session.id,
      actorUserId,
      expectedCommandHash: stored.commandHash,
      env,
      now,
    })
  );
  if (!consumed.ok) {
    if (consumed.reason === "command_changed") {
      throw new RunnerControlError(
        409,
        "The stored start command changed after you approved it. Review the updated command and approve again.",
        "command_changed"
      );
    }
    throw new RunnerControlError(
      400,
      "Explicit approval showing the stored start command is required before starting the dev server."
    );
  }

  const idleMs = resolvedPreviewIdleTimeoutMs(env);
  const raw = (await Effect.runPromise(
    invokeRunnerControlEffect({
      orgId: input.orgId,
      session,
      actorUserId,
      command: {
        kind: "preview.dev_server.start",
        command: stored.command,
        expectedCommandHash: consumed.commandHash,
      },
      env,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      pollIntervalMs: HOSTED_PREVIEW_FAST_CONTROL_POLL_MS,
    })
  )) as Partial<PreviewDevServerStartResult> | null;
  const ports = Array.isArray(raw?.ports) ? raw.ports : [];
  const pid = typeof raw?.pid === "number" ? raw.pid : null;
  const port = typeof raw?.port === "number" ? raw.port : (ports[0]?.port ?? null);

  // Consume single-use devServerApproval WITHOUT marking browser open!
  const saved = await Effect.runPromise(
    recordHostedPreviewDevServerStartEffect({
      orgId: input.orgId,
      sessionId: session.id,
      runnerId,
      ownerUserId: actorUserId,
      startedByUserId: actorUserId,
      pid,
      port,
      commandHash: stored.commandHash,
      idleTimeoutMs: idleMs,
      env,
    })
  );

  const updated = await journalHostedPreview({
    orgId: input.orgId,
    sessionId: session.id,
    title: "Managed dev server started",
    detail: pid ? `pid ${pid} on your computer` : stored.command,
    outcome: "allowed",
    env,
    wormEntryId: worm.id,
  });
  return {
    session: updated,
    ports,
    pid,
    devServer: {
      running: true,
      pid,
      port,
      commandHash: stored.commandHash,
      startedAt: saved.devServer.startedAt ?? new Date().toISOString(),
      lastActivityAt: saved.devServer.lastActivityAt ?? new Date().toISOString(),
      idleDeadlineAt: saved.devServer.idleDeadlineAt ?? new Date(Date.now() + idleMs).toISOString(),
    },
  };
}

export async function navigateHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly url?: string; readonly port?: number }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, actorUserId, runner } = await requireApprovedHostedBrowser(input, {
    requireAlreadyOpen: true,
  });
  const idleMs = resolvedPreviewIdleTimeoutMs(env);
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
  const updatedState = await Effect.runPromise(
    touchHostedPreviewActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      touchBrowser: true,
      touchDevServer: true,
      touchWatcher: true,
      idleTimeoutMs: idleMs,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  const storedCommand = await resolveOrgStoredStartCommand({ orgId: input.orgId, session, env });
  return toHostedPreviewStatus({
    available: true,
    browserApproval: "allowed",
    devServerApproval: devServerApprovalForActor(
      updatedState,
      actorUserId,
      storedCommand?.commandHash ?? null,
      Date.now()
    ),
    storedCommand,
    state: updatedState,
    runnerLabel: runner.label,
    raw,
  });
}

export async function inputHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly input: PreviewBrowserInput }
): Promise<{ readonly ok: true; readonly status: HostedAgentChatPreviewStatus }> {
  const { env, session, actorUserId, runner } = await requireApprovedHostedBrowser(input, {
    requireAlreadyOpen: true,
  });
  const idleMs = resolvedPreviewIdleTimeoutMs(env);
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
  const updatedState = await Effect.runPromise(
    touchHostedPreviewActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      touchBrowser: true,
      touchDevServer: true,
      touchWatcher: true,
      idleTimeoutMs: idleMs,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  const storedCommand = await resolveOrgStoredStartCommand({ orgId: input.orgId, session, env });
  return {
    ok: true,
    status: toHostedPreviewStatus({
      available: true,
      browserApproval: "allowed",
      devServerApproval: devServerApprovalForActor(
        updatedState,
        actorUserId,
        storedCommand?.commandHash ?? null,
        Date.now()
      ),
      storedCommand,
      state: updatedState,
      runnerLabel: runner.label,
      raw: raw?.status ?? null,
    }),
  };
}

export async function resizeHostedAgentChatPreview(
  input: HostedPreviewActorInput & { readonly width: number; readonly height: number }
): Promise<HostedAgentChatPreviewStatus> {
  const { env, session, actorUserId, runner } = await requireApprovedHostedBrowser(input, {
    requireAlreadyOpen: true,
  });
  const idleMs = resolvedPreviewIdleTimeoutMs(env);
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
  const updatedState = await Effect.runPromise(
    touchHostedPreviewActivityEffect({
      orgId: input.orgId,
      sessionId: session.id,
      touchBrowser: true,
      touchWatcher: true,
      idleTimeoutMs: idleMs,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  const storedCommand = await resolveOrgStoredStartCommand({ orgId: input.orgId, session, env });
  return toHostedPreviewStatus({
    available: true,
    browserApproval: "allowed",
    devServerApproval: devServerApprovalForActor(
      updatedState,
      actorUserId,
      storedCommand?.commandHash ?? null,
      Date.now()
    ),
    storedCommand,
    state: updatedState,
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
  const { env, session, actorUserId } = await requireApprovedHostedBrowser(input, {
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
  const mimeType: PreviewCaptureMimeType =
    raw.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
  const imageBase64 = typeof raw.pngBase64 === "string" ? raw.pngBase64.slice(0, 400_000) : "";
  const filename =
    typeof raw.filename === "string" && raw.filename.trim()
      ? raw.filename.trim()
      : mimeType === "image/jpeg"
        ? "preview-capture.jpg"
        : "preview-capture.png";
  const dataUrl = `data:${mimeType};base64,${imageBase64}`;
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
    mimeType,
    filename,
    dataUrl,
    pngBase64: imageBase64,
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
      touchBrowser: true,
      touchWatcher: true,
      idleTimeoutMs: resolvedPreviewIdleTimeoutMs(env),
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
  const { env, session, runnerId, actorUserId, state } = await requireApprovedHostedBrowser(input, {
    requireAlreadyOpen: true,
  });
  const nowMs = Date.now();
  const prevWatcherMs = state?.lastFrameRequestedAt ? Date.parse(state.lastFrameRequestedAt) : 0;
  const wasWatcherPaused =
    !Number.isFinite(prevWatcherMs) || nowMs - prevWatcherMs >= RUNNER_PREVIEW_WATCHER_PAUSE_MS;

  // Throttle watcher heartbeat metadata writes to at most every 2s (or immediately when resuming).
  if (wasWatcherPaused || nowMs - prevWatcherMs >= 2_000) {
    await Effect.runPromise(
      touchHostedPreviewActivityEffect({
        orgId: input.orgId,
        sessionId: session.id,
        touchWatcher: true,
        env,
      }).pipe(Effect.orElseSucceed(() => null))
    );
  }

  let frame = await Effect.runPromise(
    readPreviewFrameEffect({
      orgId: input.orgId,
      sessionId: session.id,
      actorUserId,
      runnerId,
      env,
    }).pipe(Effect.orElseSucceed(() => null))
  );
  if (!frame || wasWatcherPaused) {
    // Cache is cold or runner paused after 10s without a viewer — resume and request a fresh frame.
    const waiter = waitForEphemeralPreviewFrame({
      orgId: input.orgId,
      sessionId: session.id,
      actorUserId,
      runnerId,
      minFrameSeq: frame ? frame.frameSeq + 1 : 1,
      timeoutMs: 3_000,
      env,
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
    frame = (await waiter) ?? frame;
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
  input: HostedPreviewActorInput & {
    readonly target?: "all" | "browser" | "dev_server";
    readonly reason?: string;
  }
): Promise<PreviewCloseResult> {
  const { env, session, runnerId, actorUserId, runner } =
    await loadOwnedHostedPreviewContext(input);
  const target = input.target ?? "all";
  const reason = input.reason?.trim() || "Preview closed.";
  if (target === "all" || target === "browser") {
    await Effect.runPromise(
      clearPreviewFrameEffect({ orgId: input.orgId, sessionId: session.id, env }).pipe(
        Effect.orElseSucceed(() => undefined)
      )
    );
    await Effect.runPromise(
      setRunnerActiveTerminalEffect({
        orgId: input.orgId,
        runnerId,
        sessionId: previewFastPollKey(session.id),
        active: false,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined))
    );
  }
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
        command: { kind: "preview.close", target, reason },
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
      target,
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
    yield* clearPreviewFrameEffect({
      orgId: input.orgId,
      sessionId: input.session.id,
      env,
    }).pipe(Effect.orElseSucceed(() => undefined));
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
                command: { kind: "preview.close", target: "all", reason: input.reason },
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
        target: "all",
        reason: input.reason,
        env,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
  });
