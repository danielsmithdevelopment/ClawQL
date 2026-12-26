/**
 * Console runner session logic, separate from the HTTP host.
 * `emit` is called as soon as each envelope is ready.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { buildRunnerAgentSeatbeltProfile, realSandboxPath, sandboxExecArgv } from "clawql-sandbox";

import { readableErrorText } from "clawql-core";
import { Effect } from "effect";

import { AgentClientProtocol, makeAgentClientProtocolLayer } from "../acp/client.js";
import { applyAcpSessionModelEffect } from "../acp/session-model.js";
import type {
  AcpInitializeResult,
  AcpMcpServerRef,
  AcpNewSessionResult,
  AcpPermissionOutcome,
} from "../acp/types.js";
import { randomBytes } from "node:crypto";

import {
  assertWorktreeMatchesStoredRecord,
  ensureProjectWorktree,
  ensureStandaloneSessionRepo,
  CustomerWorkspaceError,
  otherSessionWorkDirs,
  runnerHome,
  sessionNpmCacheDir,
  sessionThreadTempDir,
  removeSessionWorktree,
  readSessionStartCommit,
} from "./customer-workspace.js";
import { selectedAcpSessionMode } from "./acp-mode.js";
import {
  CONSOLE_RUNNER_AGENT_STATE_DIRS,
  CONSOLE_RUNNER_AGENT_STATE_FILES,
  CONSOLE_RUNNER_INNER_SANDBOX,
  applyInnerSandboxLaunch,
  innerSandboxUnavailableReason,
  isConsoleRunnerAgentId,
  otherConsoleRunnerAgentStateDirs,
  otherConsoleRunnerAgentStateFiles,
} from "./launch-table.js";
import { agentGitEnv } from "./safe-git.js";
import { claudeAuthEnv } from "./claude-auth.js";
import {
  appendThreadTranscript,
  forgetThreadMemory,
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
  type RunnerToConsoleEvent,
  type ModelSecretRef,
  type SessionEnvelope,
  type SessionMcpServer,
} from "./session-protocol.js";
import {
  ensureRunnerSessionWorkspace,
  resolveRunnerSessionWorkspace,
  RunnerWorkspaceError,
} from "./workspace.js";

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
  readonly permissionTimeoutMs?: number;
  readonly deltaFlushMs?: number;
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
  mcpServers: readonly SessionMcpServer[];
  additionalDirectories: readonly string[];
  modelSecretRefs: readonly ModelSecretRef[];
  acpSessionId: string | null;
  closeAcp: (() => Promise<void>) | null;
  cancelAcp: (() => Promise<void>) | null;
  parked: ParkedPermission | null;
  promptChain: Promise<void>;
  sink: (envelope: SessionEnvelope) => void;
  /** Set when session.cancel stops the in-flight prompt. */
  cancelReason: string | null;
};

/** Cap transcript replay when the agent cannot load a saved session. */
export const THREAD_TRANSCRIPT_PROMPT_MAX_CHARS = 24_000;

export type ConsoleRunnerCore = {
  readonly sessions: Map<string, LiveSession>;
  readonly hostLabel: string;
  handle(
    envelope: SessionEnvelope,
    orgId: string,
    emit?: (envelope: SessionEnvelope) => void
  ): Promise<void>;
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

  const ourSandboxOn = (
    launchEnv: NodeJS.ProcessEnv,
    workspaceMode: "hosted" | "customer"
  ): boolean =>
    workspaceMode === "customer" &&
    process.platform === "darwin" &&
    launchEnv.CLAWQL_RUNNER_NO_SANDBOX !== "1";

  const wrapLaunchForSandbox = (
    launch: ConsoleRunnerLaunch,
    session: LiveSession,
    launchEnv: NodeJS.ProcessEnv,
    workspaceMode: "hosted" | "customer"
  ): ConsoleRunnerLaunch => {
    if (!ourSandboxOn(launchEnv, workspaceMode)) {
      if (session.codingAgent === "claude") {
        return { ...launch, env: { ...launch.env, ...claudeAuthEnv(launchEnv) } };
      }
      return launch;
    }
    const home = runnerHome(launchEnv);
    const record = assertWorktreeMatchesStoredRecord(session.sessionId, launchEnv);
    const agent = session.codingAgent;
    const adjusted = applyInnerSandboxLaunch(agent, launch, true, launchEnv);
    if (!adjusted) {
      throw new CustomerWorkspaceError(
        "agent_unavailable",
        innerSandboxUnavailableReason(agent, true, launchEnv) ??
          "This agent cannot start inside the runner sandbox."
      );
    }
    const stateDirs =
      agent && isConsoleRunnerAgentId(agent)
        ? CONSOLE_RUNNER_AGENT_STATE_DIRS[agent].map((dir) => join(homedir(), dir))
        : [];
    const stateFiles =
      agent && isConsoleRunnerAgentId(agent)
        ? CONSOLE_RUNNER_AGENT_STATE_FILES[agent].map((file) => join(homedir(), file))
        : [];
    const threadTempDir = sessionThreadTempDir(session.sessionId, launchEnv);
    const npmCacheDir = sessionNpmCacheDir(session.sessionId, launchEnv);
    const profile = buildRunnerAgentSeatbeltProfile({
      workDir: realSandboxPath(session.workspaceRoot),
      gitCommonDir: realSandboxPath(record.commonDir),
      sessionGitDir: realSandboxPath(record.gitDir),
      agentStateDirs: stateDirs,
      agentStateFiles: stateFiles,
      otherAgentStateDirs: otherConsoleRunnerAgentStateDirs(agent).map((dir) =>
        join(homedir(), dir)
      ),
      otherAgentStateFiles: otherConsoleRunnerAgentStateFiles(agent).map((file) =>
        join(homedir(), file)
      ),
      otherSessionWorkDirs: otherSessionWorkDirs(home, session.sessionId),
      threadTempDir,
      npmCacheDir,
      home: homedir(),
      clawqlHome: home,
    });
    const dir = join(home, "runner", "profiles");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const profilePath = join(dir, `${session.sessionId}.sb`);
    writeFileSync(profilePath, profile);
    const argv = sandboxExecArgv(profilePath, {}, adjusted.command, [...(adjusted.args ?? [])]);
    return {
      command: "sandbox-exec",
      args: argv,
      env: {
        ...adjusted.env,
        ...(agent === "claude" ? claudeAuthEnv(launchEnv) : {}),
        ...agentGitEnv(record),
        TMPDIR: threadTempDir,
        TMP: threadTempDir,
        TEMP: threadTempDir,
        npm_config_cache: npmCacheDir,
      },
    };
  };

  const resolveWorkspace = (
    event: Extract<ConsoleToRunnerEvent, { type: "session.start" }>,
    sessionId: string,
    orgId: string
  ): string => {
    if (mode === "customer") {
      const projectId = event.projectId?.trim() ?? "";
      if (projectId) {
        const folder = options.resolveProjectFolder?.(projectId) ?? null;
        if (!folder) {
          throw new CustomerWorkspaceError(
            "unknown_project",
            "This computer has no project with that id."
          );
        }
        return ensureProjectWorktree({ projectFolder: folder, sessionId, env });
      }
      const worktree = resolveRunnerSessionWorkspace({ orgId, sessionId, env });
      return ensureStandaloneSessionRepo({ orgId, sessionId, worktree, env });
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

  async function runPrompt(session: LiveSession, text: string): Promise<void> {
    emitTo(session, { type: "session.status", status: "working", reason: null });
    const resolved = await options.resolveLaunch(session.codingAgent, session.orgId);
    let launch: ConsoleRunnerLaunch | null;
    try {
      if (mode === "customer") assertWorktreeMatchesStoredRecord(session.sessionId, env);
      launch = resolved ? wrapLaunchForSandbox(resolved, session, env, mode) : null;
    } catch (error) {
      emitTo(session, {
        type: "session.error",
        code: error instanceof CustomerWorkspaceError ? error.code : "sandbox_record",
        message:
          error instanceof Error
            ? error.message
            : "The runner refused to start this agent without a saved worktree record.",
        retryable: false,
      });
      return;
    }
    if (!launch) {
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
    let pendingDelta = "";
    let deltaTimer: ReturnType<typeof setTimeout> | null = null;
    let acceptAcpUpdates = true;
    let turnIdleEmitted = false;
    const emitTurnIdle = (reason: string | null) => {
      if (turnIdleEmitted) return;
      turnIdleEmitted = true;
      emitTo(session, { type: "session.status", status: "idle", reason });
    };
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
            detail: chunk || title,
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
          let created: AcpNewSessionResult | null = null;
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
          if (
            ourSandboxOn(env, mode) &&
            session.codingAgent &&
            isConsoleRunnerAgentId(session.codingAgent)
          ) {
            const innerMode = CONSOLE_RUNNER_INNER_SANDBOX[session.codingAgent].acpMode;
            if (innerMode) {
              let selected = selectedAcpSessionMode(created);
              if (selected !== innerMode) {
                const updated = yield* acp.setConfigOption({
                  sessionId: created.sessionId,
                  configId: "mode",
                  value: innerMode,
                });
                selected = selectedAcpSessionMode(updated) ?? selectedAcpSessionMode(created);
              }
              if (selected !== innerMode) {
                throw new Error(
                  `Codex did not select ${innerMode}. The runner will not start the turn.`
                );
              }
            }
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
          yield* acp.prompt({
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: promptText }],
          });
        }).pipe(Effect.provide(layer))
      );
      flushDelta();
      const reply = chunks.join("").trim();
      appendThreadTranscript(session.sessionId, "user", text, env);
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
      emitTurnIdle(session.cancelReason);
      session.cancelReason = null;
    } catch (error) {
      flushDelta();
      emitTo(session, {
        type: "session.error",
        code: "acp_failed",
        message: runnerFailureText(error),
        retryable: false,
      });
      emitTurnIdle(session.cancelReason);
      session.cancelReason = null;
    }
  }

  return {
    sessions,
    hostLabel,
    handle(envelope, orgId, emit) {
      return handleNow(envelope, orgId, emit);
    },
  };

  async function handleNow(
    envelope: SessionEnvelope,
    orgId: string,
    emit?: (envelope: SessionEnvelope) => void
  ): Promise<void> {
    const sink = emit ?? options.emit;
    const event = envelope.event as ConsoleToRunnerEvent;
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
      if (existing?.closeAcp) await existing.closeAcp();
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
      const session: LiveSession = {
        sessionId: envelope.sessionId,
        orgId: event.orgId.trim(),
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
        parked: null,
        promptChain: Promise.resolve(),
        sink,
        cancelReason: null,
      };
      sessions.set(envelope.sessionId, session);
      emitTo(session, {
        type: "session.started",
        hostLabel,
        workspaceRoot,
        codingAgent: event.codingAgent,
        runnerKind: "remote",
      });
      emitTo(session, { type: "session.status", status: "working", reason: null });
      return;
    }

    const session = sessions.get(envelope.sessionId);
    if (session && session.orgId !== orgId) {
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
      if (event.type === "session.close" && mode === "customer") {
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
      return;
    }

    if (event.type === "session.close") {
      if (session.parked) {
        clearTimeout(session.parked.timer);
        session.parked.resolve({ outcome: "selected", optionId: "reject-once" });
        session.parked = null;
      }
      if (session.closeAcp) await session.closeAcp();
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

    if (event.type === "session.prompt") {
      session.sink = sink;
      const run = session.promptChain.then(() => runPrompt(session, event.text));
      session.promptChain = run.then(
        () => undefined,
        () => undefined
      );
      await run;
    }
  }
}
