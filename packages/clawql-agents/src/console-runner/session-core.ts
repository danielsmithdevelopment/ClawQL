/**
 * Console runner session logic, separate from the HTTP host.
 * `emit` is called as soon as each envelope is ready.
 */
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";

import { readableErrorText } from "clawql-core";
import { Effect } from "effect";

import { AgentClientProtocol, makeAgentClientProtocolLayer } from "../acp/client.js";
import { gatewayRefusalText } from "../acp/gateway-refusal.js";
import { applyAcpSessionModelEffect } from "../acp/session-model.js";
import type { AcpInitializeResult, AcpMcpServerRef, AcpPermissionOutcome } from "../acp/types.js";
import { randomBytes } from "node:crypto";

import {
  ensureProjectWorktree,
  CustomerWorkspaceError,
  projectDisplayName,
  readSessionWorktreeRecord,
  rememberSessionWorktree,
  removeSessionWorktree,
  readSessionStartCommit,
} from "./customer-workspace.js";
import {
  beginRunnerTurnCheckpoint,
  controlErrorResult,
  finishRunnerTurnCheckpoint,
  handleRunnerControlInvoke,
  redactRunnerControlSecrets,
  safeGitErrorToConfigRefusal,
  type PendingTurnCheckpoint,
  type RunnerControlEnvelopeMeta,
  type RunnerControlGitConfigRefusal,
} from "./runner-session-control.js";
import { stopWorkspaceListenServers } from "./hosted-browser-http.js";
import { discoverSessionListenPorts } from "./port-discovery.js";
import { createRunnerPreviewManager, type PreviewBrowserSessionLike } from "./runner-preview.js";
import type { PreviewBrowserSandboxWrapper } from "./preview-sandbox.js";
import { createRunnerTerminalManager } from "./runner-terminal.js";
import type { ConsoleRunnerPtyCommandWrapper } from "./pty.js";
import {
  appendThreadTranscript,
  forgetThreadMemory,
  purgeRunnerLocalOrgCopies,
  readThreadAcpSessionId,
  readThreadChangePaths,
  readThreadTranscript,
  rememberThreadAcpSessionId,
  rememberThreadChangePaths,
} from "./runner-files.js";
import { clipDiffForEncodedEvent, diffSessionWorktree } from "./worktree-diff.js";
import { resolveRunnerModelSecretEnv } from "./model-secrets.js";
import { permissionRequestDetails, permissionTimeoutMs } from "./permission-digest.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type ConsoleToRunnerEvent,
  type PreviewFramePayload,
  type RunnerToConsoleEvent,
  type ModelSecretRef,
  type SessionEnvelope,
  type SessionMcpServer,
} from "./session-protocol.js";
import { ensureRunnerSessionWorkspace, RunnerWorkspaceError } from "./workspace.js";

export type ConsoleRunnerLaunch = {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
};

export type ConsoleRunnerCoreOptions = {
  readonly hostLabel?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveLaunch: (
    codingAgent: string | null,
    orgId?: string | null
  ) => ConsoleRunnerLaunch | null | Promise<ConsoleRunnerLaunch | null>;
  readonly emit: (envelope: SessionEnvelope) => void;
  /** Hosted HTTP host still requires the console workspace path. Customer runner chooses the folder. */
  readonly workspaceMode?: "hosted" | "customer";
  readonly resolveProjectFolder?: (projectId: string) => string | null;
  /** Optional extension hook for control commands forwarded to `handleRunnerControlInvoke`. */
  readonly handleAdditionalControlCommand?: RunnerControlEnvelopeMeta["handleAdditionalCommand"];
  readonly permissionTimeoutMs?: number;
  readonly deltaFlushMs?: number;
  /** T42 terminal output coalescing window (defaults to 50 ms). */
  readonly terminalFlushMs?: number;
  /** T42 terminal idle auto-close timeout (defaults to 30 min). */
  readonly terminalIdleTimeoutMs?: number;
  /** Optional sandbox wrapper hook for PTY spawn (T11 / #1901). */
  readonly wrapTerminalCommand?: ConsoleRunnerPtyCommandWrapper;
  /** T42d preview frame interval (clamped >= 200 ms, i.e. <= 5 fps). */
  readonly previewFrameIntervalMs?: number;
  /** T42d preview browser idle auto-close timeout (defaults to 30 min). */
  readonly previewIdleTimeoutMs?: number;
  /** T42d preview dev server idle auto-stop timeout (defaults to 30 min). */
  readonly previewDevServerIdleTimeoutMs?: number;
  /** T42d pause screenshot capture after no watcher polls for this duration (defaults to 10s). */
  readonly previewWatcherPauseMs?: number;
  /**
   * Dedicated in-memory preview frame push callback.
   * Frames MUST NEVER enter the runner outbox or consume thread `seq`.
   */
  readonly onPreviewFrame?: (frame: PreviewFramePayload) => void;
  /** Optional outer sandbox wrapper for the preview browser. */
  readonly outerBrowserSandbox?: PreviewBrowserSandboxWrapper | null;
  /** Optional sandbox wrapper for managed dev server commands. */
  readonly wrapDevServerCommand?: ConsoleRunnerPtyCommandWrapper;
  /** Optional test hook to inject a fake preview browser session. */
  readonly createPreviewBrowserSession?: (sessionId: string) => PreviewBrowserSessionLike;
  /** Last seq this computer already used for the thread. Survives reconnect. */
  readonly readLastSeq?: (sessionId: string) => number;
};

type ParkedPermission = {
  readonly permissionId: string;
  readonly argumentDigest: string | null;
  readonly resolve: (outcome: AcpPermissionOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

export type LiveSession = {
  sessionId: string;
  seq: number;
  envelopes: SessionEnvelope[];
  workspaceRoot: string;
  codingAgent: string | null;
  modelId: string | null;
  orgId: string;
  ownerUserId: string | null;
  turnWorking: boolean;
  mcpServers: readonly SessionMcpServer[];
  additionalDirectories: readonly string[];
  modelSecretRefs: readonly ModelSecretRef[];
  acpSessionId: string | null;
  closeAcp: (() => Promise<void>) | null;
  cancelAcp: (() => Promise<void>) | null;
  /** Agent programs that finished their turn but still host a server the person can preview. */
  keptAgents: Set<() => Promise<void>>;
  parked: ParkedPermission | null;
  promptChain: Promise<void>;
  sink: (envelope: SessionEnvelope) => void;
  /** Set when session.cancel stops the in-flight prompt. */
  cancelReason: string | null;
  /** Ends the in-flight prompt with idle when Stop cannot reach the agent. */
  promptFinishIdle: ((reason: string | null) => void) | null;
  cancelForceTimer: ReturnType<typeof setTimeout> | null;
  /** Last unaccepted local git config hash already reported to the thread (deduplicates notices across turns). */
  lastNotifiedGitConfigHash: string | null;
  lastCheckpointId: string | null;
  readonly env: NodeJS.ProcessEnv;
};

export const RUNNER_CANCEL_FORCE_MS = 10_000;

function clearCancelForce(session: LiveSession): void {
  if (session.cancelForceTimer) {
    clearTimeout(session.cancelForceTimer);
    session.cancelForceTimer = null;
  }
}

function scheduleCancelForce(session: LiveSession): void {
  clearCancelForce(session);
  session.cancelForceTimer = setTimeout(() => {
    session.cancelForceTimer = null;
    const finish = session.promptFinishIdle;
    if (!finish) return;
    void (async () => {
      if (session.closeAcp) await session.closeAcp();
      session.closeAcp = null;
      session.cancelAcp = null;
      finish(session.cancelReason);
      session.cancelReason = null;
    })();
  }, RUNNER_CANCEL_FORCE_MS);
}

/** Cap transcript replay when the agent cannot load a saved session. */
export const THREAD_TRANSCRIPT_PROMPT_MAX_CHARS = 24_000;

export type ConsoleRunnerHandleOptions = {
  readonly receivedAtMs?: number;
  readonly nowMs?: number;
  /** Keep credentials.json until cloud-client confirms `wipedCommandId` (crash-safe wipe). */
  readonly preserveCredentialsOnPurge?: boolean;
};

export type ConsoleRunnerCore = {
  readonly sessions: Map<string, LiveSession>;
  readonly hostLabel: string;
  handle(
    envelope: SessionEnvelope,
    orgId: string,
    emit?: (envelope: SessionEnvelope) => void,
    options?: ConsoleRunnerHandleOptions
  ): Promise<void>;
  /** Close every active terminal on this runner (e.g. on disconnect or shutdown). */
  closeAllTerminals(reason?: string): void;
  /** True when at least one (or the given) session has an active terminal PTY. */
  hasActiveTerminal(sessionId?: string): boolean;
  /** End every coding agent this runner started (e.g. on disconnect or shutdown). */
  closeAllAgents(): Promise<void>;
  /** Close every active preview browser and managed dev server on this runner. */
  closeAllPreviews(reason?: string): Promise<void>;
  /** Extend the 10-second watcher heartbeat and resume paused screenshot capture. */
  touchPreviewWatcher(sessionId: string): void;
  /** True when at least one (or the given) session has an active preview browser or dev server. */
  hasActivePreview(sessionId?: string): boolean;
  hasActivePreviewBrowser(sessionId?: string): boolean;
  hasActivePreviewDevServer(sessionId?: string): boolean;
};

function nowIso(): string {
  return new Date().toISOString();
}

function runnerFailureText(error: unknown): string {
  return readableErrorText(error, "The coding agent stopped without an error message.");
}

function errorEnvelope(
  sessionId: string,
  code: string,
  message: string,
  seq: number
): SessionEnvelope {
  return {
    protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
    direction: "runner_to_console",
    sessionId,
    seq,
    at: nowIso(),
    event: { type: "session.error", code, message, retryable: false },
  };
}

/** Customer runners accept only https MCP addresses. A command would start a program. */
export function customerMcpServers(
  servers: readonly SessionMcpServer[]
): readonly SessionMcpServer[] {
  return servers.filter((server) => {
    if (server.command) return false;
    const url = server.url?.trim() ?? "";
    return url.startsWith("https://");
  });
}

function agentCanLoadSession(init: AcpInitializeResult): boolean {
  const caps = init.agentCapabilities;
  if (!caps || typeof caps !== "object") return false;
  if (caps.loadSession === true) return true;
  const session = caps.session;
  return Boolean(session && typeof session === "object" && (session as { load?: unknown }).load);
}

function promptWithEarlierConversation(
  sessionId: string,
  text: string,
  env: NodeJS.ProcessEnv
): { readonly prompt: string; readonly trimmedNotice: string | null } {
  const prior = readThreadTranscript(sessionId, env);
  if (prior.length === 0) return { prompt: text, trimmedNotice: null };
  const rows = [...prior];
  let trimmedNotice: string | null = null;
  const render = (list: typeof rows) =>
    [
      "Prior conversation in this thread:",
      ...list.map((row) => (row.role === "user" ? `User: ${row.text}` : `Assistant: ${row.text}`)),
      "",
      "Current message:",
      text,
    ].join("\n");
  while (rows.length > 0 && render(rows).length > THREAD_TRANSCRIPT_PROMPT_MAX_CHARS) {
    rows.shift();
    trimmedNotice =
      "Older messages in this thread were omitted from the prompt because the transcript is too long.";
  }
  return { prompt: render(rows), trimmedNotice };
}

export function createConsoleRunnerCore(options: ConsoleRunnerCoreOptions): ConsoleRunnerCore {
  const sessions = new Map<string, LiveSession>();
  const hostLabel = options.hostLabel?.trim() || `runner@${hostname()}`;
  const env = options.env ?? process.env;
  const mode = options.workspaceMode ?? "hosted";
  const timeoutMs = options.permissionTimeoutMs ?? permissionTimeoutMs(env);
  const deltaFlushMs = options.deltaFlushMs ?? 200;
  let runnerStopping = false;

  const emitTo = (
    session: LiveSession,
    event: RunnerToConsoleEvent,
    sink: (envelope: SessionEnvelope) => void = session.sink
  ): SessionEnvelope => {
    session.seq += 1;
    const envelope: SessionEnvelope = {
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId: session.sessionId,
      seq: session.seq,
      at: nowIso(),
      event,
    };
    session.envelopes.push(envelope);
    sink(envelope);
    return envelope;
  };

  const emitGitConfigRefusedOnce = (
    session: LiveSession,
    refusal: {
      readonly reason: string;
      readonly pendingConfigHash: string | null;
      readonly changedSettings: RunnerControlGitConfigRefusal["changedSettings"];
      readonly changedConfigKeys?: readonly string[];
    },
    sink: (envelope: SessionEnvelope) => void = session.sink
  ): void => {
    const pendingHash = refusal.pendingConfigHash;
    if (pendingHash !== null && session.lastNotifiedGitConfigHash === pendingHash) {
      return;
    }
    session.lastNotifiedGitConfigHash = pendingHash;
    if (pendingHash) {
      emitTo(
        session,
        {
          type: "git.config_refused",
          reason: refusal.reason,
          pendingConfigHash: pendingHash,
          changedSettings: [...refusal.changedSettings],
        },
        sink
      );
    }
    const keys =
      refusal.changedConfigKeys && refusal.changedConfigKeys.length > 0
        ? refusal.changedConfigKeys
        : refusal.changedSettings.map((item) => item.key);
    const settings = keys.length > 0 ? keys.join(", ") : null;
    const notice = settings
      ? `Git action paused: local git config changed (${settings}). Keeping the last known change list until the thread owner accepts the updated git config.`
      : `Git action paused: ${refusal.reason} Keeping the last known change list until the thread owner accepts the updated git config.`;
    emitTo(
      session,
      {
        type: "message.append",
        id: `msg_${session.sessionId}_${randomBytes(6).toString("hex")}`,
        role: "system",
        text: notice,
      },
      sink
    );
    emitTo(
      session,
      {
        type: "activity.append",
        id: `act_${session.sessionId}_${randomBytes(6).toString("hex")}`,
        kind: "status",
        title: "Git config changed",
        detail: notice,
        policyDecision: null,
        taintLabels: null,
        wormEntryId: null,
        checkpointRef: null,
      },
      sink
    );
  };

  const emitSessionEvent = (sessionId: string, event: RunnerToConsoleEvent): void => {
    const live = sessions.get(sessionId);
    if (live) {
      emitTo(live, event);
      return;
    }
    const remembered = options.readLastSeq?.(sessionId) ?? 0;
    options.emit({
      protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
      direction: "runner_to_console",
      sessionId,
      seq: Math.max(1, remembered + 1),
      at: nowIso(),
      event,
    });
  };

  const terminal = createRunnerTerminalManager({
    env,
    flushMs: options.terminalFlushMs,
    idleTimeoutMs: options.terminalIdleTimeoutMs,
    wrapCommand: options.wrapTerminalCommand,
    emitEvent: emitSessionEvent,
  });

  const preview = createRunnerPreviewManager({
    env,
    frameIntervalMs: options.previewFrameIntervalMs,
    idleTimeoutMs: options.previewIdleTimeoutMs,
    devServerIdleTimeoutMs: options.previewDevServerIdleTimeoutMs,
    watcherPauseMs: options.previewWatcherPauseMs,
    outerBrowserSandbox: options.outerBrowserSandbox,
    wrapDevServerCommand: options.wrapDevServerCommand,
    createBrowserSession: options.createPreviewBrowserSession,
    emitEvent: emitSessionEvent,
    onFrame: options.onPreviewFrame,
  });

  const resolveWorkspace = (
    event: Extract<ConsoleToRunnerEvent, { type: "session.start" }>,
    sessionId: string,
    orgId: string
  ): string => {
    if (mode === "customer") {
      const ownerUserId = event.ownerUserId?.trim() || null;
      const projectId = event.projectId?.trim() ?? "";
      if (projectId) {
        const folder = options.resolveProjectFolder?.(projectId) ?? null;
        if (!folder) {
          throw new CustomerWorkspaceError(
            "unknown_project",
            "This computer has no project with that id."
          );
        }
        const worktree = ensureProjectWorktree({ projectFolder: folder, sessionId, env });
        rememberSessionWorktree({
          sessionId,
          projectFolder: folder,
          worktree,
          orgId,
          ownerUserId,
          env,
        });
        return worktree;
      }
      const empty = ensureRunnerSessionWorkspace({ orgId, sessionId, env });
      rememberSessionWorktree({
        sessionId,
        projectFolder: null,
        worktree: empty,
        orgId,
        ownerUserId,
        env,
      });
      return empty;
    }
    const workspaceRoot = ensureRunnerSessionWorkspace({ orgId, sessionId, env });
    const claimed = event.workspaceRoot.trim();
    if (!claimed || resolve(claimed) !== workspaceRoot) {
      throw new RunnerWorkspaceError(
        "session.start workspace does not match the runner session workspace."
      );
    }
    return workspaceRoot;
  };

  /** A customer's computer reports the project's folder name, never where it is on disk. */
  const reportedWorkspace = (sessionId: string, workspaceRoot: string): string => {
    if (mode !== "customer") return workspaceRoot;
    const projectFolder = readSessionWorktreeRecord({ sessionId, env })?.projectFolder;
    return projectFolder ? projectDisplayName(projectFolder) : "";
  };

  async function runPrompt(session: LiveSession, text: string): Promise<void> {
    clearCancelForce(session);
    session.turnWorking = true;
    emitTo(session, { type: "session.status", status: "working", reason: null });
    const launch = await options.resolveLaunch(session.codingAgent, session.orgId);
    if (!launch) {
      session.turnWorking = false;
      emitTo(session, {
        type: "session.error",
        code: "agent_unavailable",
        message: session.codingAgent
          ? `Coding agent ${session.codingAgent} is not installed on the runner.`
          : "Runner prompt requires a coding agent.",
        retryable: false,
      });
      return;
    }

    const secretEnv = await resolveRunnerModelSecretEnv({
      orgId: session.orgId,
      sessionId: session.sessionId,
      refs: session.modelSecretRefs,
      env,
    });
    const chunks: string[] = [];
    let pendingCheckpoint: PendingTurnCheckpoint | null = null;
    let pendingDelta = "";
    let deltaTimer: ReturnType<typeof setTimeout> | null = null;
    let acceptAcpUpdates = true;
    let turnIdleEmitted = false;
    let turnStopped = false;
    let turnProgressSaved = false;
    const finalizeTurnProgress = (): void => {
      if (turnProgressSaved) return;
      turnProgressSaved = true;
      flushDelta();
      appendThreadTranscript(session.sessionId, "user", text, env);
      const reply = chunks.join("").trim();
      if (reply) {
        emitTo(session, {
          type: "message.append",
          id: messageId,
          role: "agent",
          text: reply,
        });
        appendThreadTranscript(session.sessionId, "assistant", reply, env);
      }
      if (mode === "customer") {
        const startCommit = readSessionStartCommit({
          sessionId: session.sessionId,
          worktree: session.workspaceRoot,
          env,
        });
        const diff = diffSessionWorktree(
          session.workspaceRoot,
          startCommit,
          env,
          session.sessionId
        );
        if (diff.refused) {
          emitGitConfigRefusedOnce(session, diff.refused);
        } else {
          if (session.lastNotifiedGitConfigHash !== null) {
            session.lastNotifiedGitConfigHash = null;
            emitTo(session, { type: "git.config_cleared" });
          }
          const nextPaths = new Set(diff.changes.map((change) => change.path));
          for (const previous of readThreadChangePaths(session.sessionId, env)) {
            if (!nextPaths.has(previous)) {
              emitTo(session, { type: "change.remove", path: previous });
            }
          }
          for (const change of diff.changes) {
            const clipped = clipDiffForEncodedEvent({
              sessionId: session.sessionId,
              seq: session.seq + 1,
              at: nowIso(),
              path: change.path,
              status: change.status,
              diff: change.diff,
            });
            emitTo(session, {
              type: "change.upsert",
              path: change.path,
              status: change.status,
              diff: clipped,
            });
          }
          rememberThreadChangePaths(session.sessionId, [...nextPaths], env);
        }
        // Only emit checkpoint.created when a real git checkpoint was saved
        // (threads with no git repository never store or show an empty checkpoint).
        if (pendingCheckpoint) {
          try {
            const created = finishRunnerTurnCheckpoint({
              session,
              pending: pendingCheckpoint,
              changeCount: diff.changes.length,
              changesTruncated: diff.truncated,
              messageId: reply ? messageId : null,
              env,
            });
            if (created) {
              session.lastCheckpointId = pendingCheckpoint.checkpointId;
              emitTo(session, created);
              emitTo(session, {
                type: "activity.append",
                id: `act_${session.seq + 1}`,
                kind: "status",
                title: "Checkpoint",
                detail: created.checkpointId,
                policyDecision: null,
                taintLabels: null,
                wormEntryId: null,
                checkpointRef: created.checkpointId,
              });
            }
          } catch (error) {
            const reason = redactRunnerControlSecrets(
              error instanceof Error ? error.message : String(error)
            );
            const notice = `Could not save a rewind checkpoint for this turn: ${reason}`;
            console.error(`[runner] ${notice}`);
            emitTo(session, {
              type: "message.append",
              id: `msg_${session.seq + 1}`,
              role: "system",
              text: notice,
            });
            emitTo(session, {
              type: "activity.append",
              id: `act_${session.seq + 1}`,
              kind: "status",
              title: "Checkpoint unavailable",
              detail: notice,
              policyDecision: null,
              taintLabels: null,
              wormEntryId: null,
              checkpointRef: null,
            });
          }
        }
      }
    };
    const emitTurnIdle = (reason: string | null) => {
      if (turnIdleEmitted) return;
      turnIdleEmitted = true;
      turnStopped = reason !== null;
      clearCancelForce(session);
      session.promptFinishIdle = null;
      finalizeTurnProgress();
      emitTo(session, { type: "session.status", status: "idle", reason });
    };
    session.promptFinishIdle = (reason) => emitTurnIdle(reason);
    const messageId = `msg_${session.sessionId}_${randomBytes(6).toString("hex")}`;
    const flushDelta = () => {
      if (deltaTimer) {
        clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (!pendingDelta) return;
      const textDelta = pendingDelta;
      pendingDelta = "";
      emitTo(session, { type: "message.delta", id: messageId, textDelta });
    };
    const queueDelta = (chunk: string) => {
      pendingDelta += chunk;
      if (deltaTimer) return;
      deltaTimer = setTimeout(flushDelta, deltaFlushMs);
    };

    const layer = makeAgentClientProtocolLayer({
      command: launch.command,
      args: launch.args,
      cwd: session.workspaceRoot,
      env: { ...launch.env, ...secretEnv },
      handlers: {
        onUpdate: (update) => {
          if (!acceptAcpUpdates) return;
          const kindName = update.sessionUpdate ?? "";
          const chunk = typeof update.content?.text === "string" ? update.content.text : "";
          if (kindName === "agent_message_chunk") {
            if (chunk) {
              chunks.push(chunk);
              queueDelta(chunk);
            }
            return;
          }
          const title =
            typeof update.title === "string" && update.title.trim()
              ? update.title.trim()
              : kindName || "Agent activity";
          emitTo(session, {
            type: "activity.append",
            id: `act_${session.seq + 1}`,
            kind: kindName === "agent_thought_chunk" ? "thought" : "tool",
            title,
            detail: gatewayRefusalText(update) ?? (chunk || title),
            policyDecision: null,
            taintLabels: null,
            wormEntryId: null,
            checkpointRef: null,
          });
        },
        onPermission: (request) =>
          new Promise<AcpPermissionOutcome>((resolvePermission) => {
            const details = permissionRequestDetails(request.params);
            const permissionId = `perm_${session.sessionId}_${session.seq + 1}`;
            const timer = setTimeout(() => {
              if (session.parked?.permissionId !== permissionId) return;
              session.parked = null;
              resolvePermission({ outcome: "selected", optionId: "reject-once" });
              emitTo(session, {
                type: "session.status",
                status: "working",
                reason: "approval timed out",
              });
            }, timeoutMs);
            session.parked = {
              permissionId,
              argumentDigest: details.argumentDigest,
              resolve: resolvePermission,
              timer,
            };
            emitTo(session, {
              type: "permission.request",
              permissionId,
              prompt:
                typeof request.params?.prompt === "string" ? request.params.prompt : details.title,
              argumentDigest: details.argumentDigest,
              wormEntryId: null,
              title: details.title,
              argumentsJson: details.argumentsJson,
            });
            emitTo(session, {
              type: "session.status",
              status: "waiting_approval",
              reason: null,
            });
          }),
      },
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const acp = yield* AgentClientProtocol;
          session.closeAcp = async () => {
            await Effect.runPromise(acp.close()).catch(() => undefined);
          };
          const initialized = yield* acp.initialize();
          const mcpServers =
            session.codingAgent === "openclaw"
              ? null
              : ((mode === "customer"
                  ? customerMcpServers(session.mcpServers)
                  : session.mcpServers) as readonly AcpMcpServerRef[]);
          const additionalDirectories = mode === "customer" ? [] : session.additionalDirectories;
          const savedAcpId =
            session.acpSessionId?.trim() || readThreadAcpSessionId(session.sessionId, env);
          let created: { sessionId: string } | null = null;
          let loaded = false;
          if (savedAcpId && agentCanLoadSession(initialized)) {
            acceptAcpUpdates = false;
            created = yield* acp
              .loadSession({
                sessionId: savedAcpId,
                cwd: session.workspaceRoot,
                mcpServers,
                additionalDirectories,
              })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            acceptAcpUpdates = true;
            loaded = created != null;
          }
          if (!created) {
            created = yield* acp.newSession({
              cwd: session.workspaceRoot,
              mcpServers,
              additionalDirectories,
            });
          }
          const applied = yield* applyAcpSessionModelEffect({
            sessionId: created.sessionId,
            session: created,
            requestedModelId: session.modelId,
          });
          if (applied.note) {
            emitTo(session, {
              type: "message.append",
              id: `msg_${session.seq + 1}`,
              role: "system",
              text: applied.note,
            });
          }
          session.acpSessionId = created.sessionId;
          rememberThreadAcpSessionId(session.sessionId, created.sessionId, env);
          session.cancelAcp = async () => {
            await Effect.runPromise(acp.cancel(created.sessionId)).catch(() => undefined);
          };
          if (session.cancelReason) {
            return;
          }
          let promptText = text;
          if (!loaded) {
            const history = promptWithEarlierConversation(session.sessionId, text, env);
            promptText = history.prompt;
            if (history.trimmedNotice) {
              emitTo(session, {
                type: "message.append",
                id: `msg_${session.seq + 1}`,
                role: "system",
                text: history.trimmedNotice,
              });
            }
          }
          if (session.cancelReason) {
            return;
          }
          if (mode === "customer") {
            try {
              pendingCheckpoint = beginRunnerTurnCheckpoint(session, env);
            } catch (error) {
              pendingCheckpoint = null;
              const refusal = safeGitErrorToConfigRefusal(error);
              if (refusal) {
                emitGitConfigRefusedOnce(session, refusal);
              } else {
                const reason = redactRunnerControlSecrets(
                  error instanceof Error ? error.message : String(error)
                );
                const notice = `Could not create a rewind checkpoint for this turn: ${reason}`;
                console.error(`[runner] ${notice}`);
                emitTo(session, {
                  type: "message.append",
                  id: `msg_${session.seq + 1}`,
                  role: "system",
                  text: notice,
                });
                emitTo(session, {
                  type: "activity.append",
                  id: `act_${session.seq + 1}`,
                  kind: "status",
                  title: "Checkpoint unavailable",
                  detail: notice,
                  policyDecision: null,
                  taintLabels: null,
                  wormEntryId: null,
                  checkpointRef: null,
                });
              }
            }
          }
          yield* acp.prompt({
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: promptText }],
          });
        }).pipe(Effect.provide(layer))
      );
      if (turnIdleEmitted) {
        session.cancelReason = null;
        return;
      }
      const idleReason = session.cancelReason;
      emitTurnIdle(idleReason);
      session.cancelReason = null;
    } catch (error) {
      if (runnerStopping && !turnIdleEmitted) {
        // The runner closed the agent itself, so `error` is only that. The next start
        // reports `runner_restarted`. An idle status here would say that the turn
        // finished, and the console would send the next queued message.
        turnIdleEmitted = true;
        finalizeTurnProgress();
        return;
      }
      if (!turnIdleEmitted) {
        emitTo(session, {
          type: "session.error",
          code: "acp_failed",
          message: runnerFailureText(error),
          retryable: false,
        });
      }
      const idleReason = session.cancelReason;
      emitTurnIdle(idleReason);
      session.cancelReason = null;
    } finally {
      session.turnWorking = false;
      session.promptFinishIdle = null;
      clearCancelForce(session);
      const closeAcp = session.closeAcp;
      session.closeAcp = null;
      session.cancelAcp = null;
      if (closeAcp) await endTurnAgent(session, closeAcp, turnStopped);
    }
  }

  /**
   * Every turn starts its own agent program, so each one has to end with its turn.
   * An agent that started a server is kept until the thread closes, because
   * ending it would also end the server the person is about to preview.
   */
  async function endTurnAgent(
    session: LiveSession,
    closeAcp: () => Promise<void>,
    stopped: boolean
  ): Promise<void> {
    if (!stopped) {
      const servers = await discoverSessionListenPorts({
        workspaceRoot: session.workspaceRoot,
      }).catch(() => []);
      if (servers.length > 0) {
        session.keptAgents.add(closeAcp);
        return;
      }
    }
    void closeAcp();
  }

  /** The worktree is about to go, so nothing may keep listening from inside it. */
  async function stopThreadServers(workspaceRoot: string): Promise<void> {
    await stopWorkspaceListenServers({ workspaceRoot }).catch(() => []);
  }

  async function closeSessionAgents(session: LiveSession): Promise<void> {
    const closers = [...session.keptAgents, ...(session.closeAcp ? [session.closeAcp] : [])];
    session.keptAgents.clear();
    session.closeAcp = null;
    session.cancelAcp = null;
    await Promise.all(closers.map((close) => close().catch(() => undefined)));
  }

  return {
    sessions,
    hostLabel,
    handle(envelope, orgId, emit, handleOptions) {
      return handleNow(envelope, orgId, emit, handleOptions);
    },
    closeAllTerminals(reason) {
      terminal.closeAll(reason);
    },
    hasActiveTerminal(sessionId) {
      return terminal.hasActive(sessionId);
    },
    async closeAllAgents() {
      runnerStopping = true;
      await Promise.all(
        [...sessions.values()].map(async (session) => {
          if (session.parked) {
            clearTimeout(session.parked.timer);
            session.parked.resolve({ outcome: "selected", optionId: "reject-once" });
            session.parked = null;
          }
          clearCancelForce(session);
          await closeSessionAgents(session);
        })
      );
    },
    closeAllPreviews(reason) {
      return preview.closeAll(reason);
    },
    touchPreviewWatcher(sessionId) {
      preview.touchWatcher(sessionId);
    },
    hasActivePreview(sessionId) {
      return preview.hasActive(sessionId);
    },
    hasActivePreviewBrowser(sessionId) {
      return preview.hasActiveBrowser(sessionId);
    },
    hasActivePreviewDevServer(sessionId) {
      return preview.hasActiveDevServer(sessionId);
    },
  };

  async function handleNow(
    envelope: SessionEnvelope,
    orgId: string,
    emit?: (envelope: SessionEnvelope) => void,
    handleOptions?: ConsoleRunnerHandleOptions
  ): Promise<void> {
    const sink = emit ?? options.emit;
    const event = envelope.event as ConsoleToRunnerEvent;
    if (event.type === "org.purge_local") {
      const targetOrg = event.orgId.trim();
      const targetLower = targetOrg.toLowerCase();
      if (!targetOrg || (orgId.trim() && orgId.trim().toLowerCase() !== targetLower)) {
        return;
      }
      terminal.closeAll(event.reason?.trim() || "Organization deleted.");
      for (const [id, live] of [...sessions.entries()]) {
        if (live.orgId.trim().toLowerCase() !== targetLower) continue;
        if (live.parked) {
          clearTimeout(live.parked.timer);
          live.parked.resolve({ outcome: "selected", optionId: "reject-once" });
          live.parked = null;
        }
        clearCancelForce(live);
        await closeSessionAgents(live);
        sessions.delete(id);
      }
      purgeRunnerLocalOrgCopies({
        orgId: targetOrg,
        env,
        preserveCredentials: handleOptions?.preserveCredentialsOnPurge === true,
      });
      return;
    }
    if (event.type === "session.start") {
      const existing = sessions.get(envelope.sessionId);
      const cloudLast = typeof event.lastSeq === "number" ? event.lastSeq : 0;
      const remembered = Math.max(
        options.readLastSeq?.(envelope.sessionId) ?? 0,
        existing?.seq ?? 0
      );
      const startFrom = Math.max(cloudLast, remembered);
      const startSeq = startFrom + 1;
      if (!event.orgId.trim() || event.orgId.trim() !== orgId) {
        sink(
          errorEnvelope(
            envelope.sessionId,
            "org_mismatch",
            "Runner credential org does not match session.start.",
            startSeq
          )
        );
        return;
      }
      if (existing && existing.orgId === orgId) {
        const incomingOwner = event.ownerUserId?.trim() || null;
        if (existing.ownerUserId && incomingOwner && existing.ownerUserId !== incomingOwner) {
          sink(
            errorEnvelope(
              envelope.sessionId,
              "owner_mismatch",
              "Only the thread owner may use this session.",
              existing.seq + 1
            )
          );
          return;
        }
        if (!existing.ownerUserId && incomingOwner) {
          existing.ownerUserId = incomingOwner;
          if (mode === "customer") {
            const record = readSessionWorktreeRecord({ sessionId: envelope.sessionId, env });
            rememberSessionWorktree({
              sessionId: envelope.sessionId,
              projectFolder: record?.projectFolder ?? null,
              worktree: existing.workspaceRoot,
              orgId,
              ownerUserId: incomingOwner,
              env,
            });
          }
        }
        existing.sink = sink;
        existing.codingAgent = event.codingAgent;
        existing.modelId = event.modelId;
        existing.mcpServers =
          mode === "customer"
            ? customerMcpServers(event.mcpServers ?? [])
            : (event.mcpServers ?? []);
        existing.additionalDirectories =
          mode === "customer" ? [] : (event.additionalDirectories ?? []);
        existing.modelSecretRefs = mode === "customer" ? [] : (event.modelSecretRefs ?? []);
        emitTo(existing, {
          type: "session.started",
          hostLabel,
          workspaceRoot: reportedWorkspace(existing.sessionId, existing.workspaceRoot),
          codingAgent: event.codingAgent,
          runnerKind: "remote",
        });
        return;
      }
      if (existing) await closeSessionAgents(existing);
      let workspaceRoot: string;
      try {
        workspaceRoot = resolveWorkspace(event, envelope.sessionId, orgId);
      } catch (error) {
        const mismatch =
          mode === "hosted" &&
          error instanceof RunnerWorkspaceError &&
          error.message.includes("does not match");
        sink(
          errorEnvelope(
            envelope.sessionId,
            mismatch
              ? "workspace_mismatch"
              : error instanceof CustomerWorkspaceError
                ? error.code
                : "workspace_unresolved",
            error instanceof Error
              ? error.message
              : "Runner could not resolve the session workspace.",
            startSeq
          )
        );
        return;
      }
      const persisted =
        mode === "customer"
          ? readSessionWorktreeRecord({ sessionId: envelope.sessionId, env })
          : null;
      const session: LiveSession = {
        sessionId: envelope.sessionId,
        orgId: event.orgId.trim(),
        ownerUserId: event.ownerUserId?.trim() || persisted?.ownerUserId?.trim() || null,
        turnWorking: false,
        seq: startFrom,
        envelopes: [],
        workspaceRoot,
        codingAgent: event.codingAgent,
        modelId: event.modelId,
        mcpServers:
          mode === "customer"
            ? customerMcpServers(event.mcpServers ?? [])
            : (event.mcpServers ?? []),
        additionalDirectories: mode === "customer" ? [] : (event.additionalDirectories ?? []),
        modelSecretRefs: mode === "customer" ? [] : (event.modelSecretRefs ?? []),
        acpSessionId: readThreadAcpSessionId(envelope.sessionId, env),
        closeAcp: null,
        cancelAcp: null,
        keptAgents: new Set(),
        parked: null,
        promptChain: Promise.resolve(),
        sink,
        cancelReason: null,
        promptFinishIdle: null,
        cancelForceTimer: null,
        lastNotifiedGitConfigHash: null,
        lastCheckpointId: null,
        env,
      };
      sessions.set(envelope.sessionId, session);
      emitTo(session, {
        type: "session.started",
        hostLabel,
        workspaceRoot: reportedWorkspace(session.sessionId, workspaceRoot),
        codingAgent: event.codingAgent,
        runnerKind: "remote",
      });
      emitTo(session, { type: "session.status", status: "working", reason: null });
      return;
    }

    const session = sessions.get(envelope.sessionId);
    if (session && session.orgId !== orgId) {
      if (event.type === "control.invoke") {
        emitTo(
          session,
          controlErrorResult(
            event.requestId,
            "org_mismatch: Runner credential org does not match this session."
          ),
          sink
        );
        return;
      }
      sink(
        errorEnvelope(
          envelope.sessionId,
          "org_mismatch",
          "Runner credential org does not match this session.",
          session.seq + 1
        )
      );
      return;
    }
    if (!session) {
      if (event.type === "control.invoke") {
        const remembered = options.readLastSeq?.(envelope.sessionId) ?? 0;
        if (mode === "customer") {
          const record = readSessionWorktreeRecord({ sessionId: envelope.sessionId, env });
          const recordOrg = record?.orgId?.trim() ?? "";
          const recordOwner = record?.ownerUserId?.trim() ?? "";
          if (record && existsSync(record.worktree) && recordOwner) {
            if (orgId.trim() && recordOrg && recordOrg !== orgId.trim()) {
              sink({
                protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
                direction: "runner_to_console",
                sessionId: envelope.sessionId,
                seq: Math.max(1, remembered + 1),
                at: nowIso(),
                event: controlErrorResult(
                  event.requestId,
                  "org_mismatch: Runner credential org does not match this session."
                ),
              });
              return;
            }
            const restored: LiveSession = {
              sessionId: envelope.sessionId,
              orgId: recordOrg || orgId.trim(),
              ownerUserId: recordOwner,
              turnWorking: false,
              seq: remembered,
              envelopes: [],
              workspaceRoot: record.worktree,
              codingAgent: null,
              modelId: null,
              mcpServers: [],
              additionalDirectories: [],
              modelSecretRefs: [],
              acpSessionId: readThreadAcpSessionId(envelope.sessionId, env),
              closeAcp: null,
              cancelAcp: null,
              keptAgents: new Set(),
              parked: null,
              promptChain: Promise.resolve(),
              sink,
              cancelReason: null,
              promptFinishIdle: null,
              cancelForceTimer: null,
              lastNotifiedGitConfigHash: null,
              lastCheckpointId: null,
              env,
            };
            sessions.set(envelope.sessionId, restored);
            const result = await handleRunnerControlInvoke(
              restored,
              event,
              {
                sessionId: restored.sessionId,
                seq: restored.seq + 1,
                at: nowIso(),
                receivedAtMs: handleOptions?.receivedAtMs,
                nowMs: handleOptions?.nowMs,
                onGitConfigRefused: (refusal) => emitGitConfigRefusedOnce(restored, refusal, sink),
                handleAdditionalCommand: options.handleAdditionalControlCommand,
              },
              env,
              { terminal, preview }
            );
            if (result.ok && event.command.kind === "git.accept_config") {
              restored.lastNotifiedGitConfigHash = null;
            }
            emitTo(restored, result, sink);
            return;
          }
        }
        sink({
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "runner_to_console",
          sessionId: envelope.sessionId,
          seq: Math.max(1, remembered + 1),
          at: nowIso(),
          event: controlErrorResult(
            event.requestId,
            "session_not_loaded: This session is not loaded on the runner. Send a message or reconnect to reload it."
          ),
        });
        return;
      }
      if (event.type === "session.close" && mode === "customer") {
        terminal.close({ sessionId: envelope.sessionId, reason: "Thread closed." });
        await preview.close({ sessionId: envelope.sessionId, reason: "Thread closed." });
        const saved = readSessionWorktreeRecord({ sessionId: envelope.sessionId, env });
        if (saved) await stopThreadServers(saved.worktree);
        forgetThreadMemory(envelope.sessionId, env);
        const cleaned = removeSessionWorktree({ sessionId: envelope.sessionId, env });
        const remembered = options.readLastSeq?.(envelope.sessionId) ?? 0;
        sink(
          cleaned.removed
            ? {
                protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
                direction: "runner_to_console",
                sessionId: envelope.sessionId,
                seq: Math.max(1, remembered + 1),
                at: nowIso(),
                event: { type: "session.status", status: "done", reason: null },
              }
            : errorEnvelope(
                envelope.sessionId,
                "worktree_cleanup_failed",
                "The folder could not be removed.",
                Math.max(1, remembered + 1)
              )
        );
        return;
      }
      const remembered = options.readLastSeq?.(envelope.sessionId) ?? 0;
      sink(
        errorEnvelope(
          envelope.sessionId,
          "unknown_session",
          "Runner has no live session for that id.",
          Math.max(1, remembered + 1)
        )
      );
      return;
    }

    if (event.type === "session.attach") {
      const lastSeq = event.lastSeq ?? 0;
      for (const row of session.envelopes.filter((item) => item.seq > lastSeq)) {
        sink(row);
      }
      return;
    }

    if (event.type === "session.cancel") {
      if (session.parked) {
        clearTimeout(session.parked.timer);
        session.parked.resolve({ outcome: "selected", optionId: "reject-once" });
        session.parked = null;
      }
      session.cancelReason = "cancelled";
      if (session.cancelAcp) await session.cancelAcp();
      scheduleCancelForce(session);
      return;
    }

    if (event.type === "session.close") {
      if (session.parked) {
        clearTimeout(session.parked.timer);
        session.parked.resolve({ outcome: "selected", optionId: "reject-once" });
        session.parked = null;
      }
      terminal.close({ sessionId: session.sessionId, reason: "Thread closed." });
      await preview.close({ sessionId: session.sessionId, reason: "Thread closed." });
      await closeSessionAgents(session);
      if (mode === "customer") await stopThreadServers(session.workspaceRoot);
      sessions.delete(session.sessionId);
      forgetThreadMemory(session.sessionId, env);
      if (mode === "customer") {
        const cleaned = removeSessionWorktree({ sessionId: session.sessionId, env });
        if (!cleaned.removed) {
          emitTo(
            session,
            {
              type: "session.error",
              code: "worktree_cleanup_failed",
              message: "The folder could not be removed.",
              retryable: false,
            },
            sink
          );
          return;
        }
      }
      emitTo(session, { type: "session.status", status: "done", reason: null }, sink);
      return;
    }

    if (event.type === "permission.decide") {
      const parked = session.parked;
      if (!parked || parked.permissionId !== event.permissionId) {
        emitTo(
          session,
          {
            type: "session.error",
            code: "permission_mismatch",
            message: "No matching parked permission on this runner session.",
            retryable: false,
          },
          sink
        );
        return;
      }
      if ((event.argumentDigest ?? null) !== (parked.argumentDigest ?? null)) {
        emitTo(
          session,
          {
            type: "session.error",
            code: "permission_mismatch",
            message: "Permission decision digest does not match the waiting request.",
            retryable: false,
          },
          sink
        );
        return;
      }
      clearTimeout(parked.timer);
      session.parked = null;
      parked.resolve({
        outcome: "selected",
        optionId: event.outcome === "allow-always" ? "allow-once" : event.outcome,
      });
      emitTo(session, { type: "session.status", status: "working", reason: null }, sink);
      return;
    }

    if (event.type === "control.invoke") {
      session.sink = sink;
      const result = await handleRunnerControlInvoke(
        session,
        event,
        {
          sessionId: session.sessionId,
          seq: session.seq + 1,
          at: nowIso(),
          receivedAtMs: handleOptions?.receivedAtMs,
          nowMs: handleOptions?.nowMs,
          onGitConfigRefused: (refusal) => emitGitConfigRefusedOnce(session, refusal, sink),
          handleAdditionalCommand: options.handleAdditionalControlCommand,
        },
        env,
        { terminal, preview }
      );
      if (result.ok && event.command.kind === "git.accept_config") {
        session.lastNotifiedGitConfigHash = null;
      }
      emitTo(session, result, sink);
      return;
    }

    if (event.type === "session.prompt") {
      session.sink = sink;
      session.cancelReason = null;
      const run = session.promptChain.then(() => runPrompt(session, event.text));
      session.promptChain = run.then(
        () => undefined,
        () => undefined
      );
      await run;
    }
  }
}
