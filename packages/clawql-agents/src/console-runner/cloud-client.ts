/**
 * Outbound connection from a paired computer to Ontologiql Cloud.
 * The computer connects out. The cloud never connects in.
 */
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  decodeSessionEnvelopeSync,
  type PreviewFramePayload,
  type SessionEnvelope,
} from "./session-protocol.js";
import { createConsoleRunnerCore } from "./session-core.js";
import type { PreviewBrowserSandboxWrapper } from "./preview-sandbox.js";
import type { ConsoleRunnerPtyCommandWrapper } from "./pty.js";
import type { PreviewBrowserSessionLike } from "./runner-preview.js";
import { listConsoleRunnerAgentAvailability, resolveConsoleRunnerLaunch } from "./launch-table.js";
import { moveLegacyCheckpoints } from "./checkpoint-store.js";
import {
  listSessionWorktreeRecords,
  projectDisplayName,
  readSessionWorktreeRecord,
  runnerHome,
} from "./customer-workspace.js";
import {
  clearRunnerCheckpoints,
  clearRunnerCredentials,
  enqueueOutbox,
  listOutbox,
  quarantineOutboxSession,
  readFinishedCommands,
  readRunnerProjects,
  readRunningSessions,
  readThreadLastSeq,
  rememberThreadLastSeq,
  removeOutbox,
  writeFinishedCommands,
  writeRunningSessions,
  type RunnerCredentials,
} from "./runner-files.js";

const POLL_TIMEOUT_MS = 40_000;
const REQUEST_TIMEOUT_MS = 15_000;
const EVENT_BATCH_BYTES = 900_000;

export const RUNNER_DISCONNECTED =
  "This computer was disconnected. Run `ontologiql runner pair` again.";

export type CloudClientOptions = {
  readonly credentials: RunnerCredentials;
  readonly env?: NodeJS.ProcessEnv;
  readonly runnerVersion: string;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly allowLoopbackHttp?: boolean;
  /** Advertise `capabilities.terminal` (defaults to true). */
  readonly terminalEnabled?: boolean;
  /** T42 terminal output coalescing window (defaults to 50 ms). */
  readonly terminalFlushMs?: number;
  /** T42 terminal idle auto-close timeout (defaults to 30 min). */
  readonly terminalIdleTimeoutMs?: number;
  /** Optional sandbox wrapper hook for PTY spawn (T11 / #1901). */
  readonly wrapTerminalCommand?: ConsoleRunnerPtyCommandWrapper;
  /** Initial command ack cursor (useful for resuming an online runner with prior acked commands). */
  readonly initialAck?: number;
  /** Optional hook invoked after local wipe and before sending `wipedCommandId` confirmation (for crash-recovery tests). */
  readonly onBeforeWipeConfirm?: (commandId: string) => void | Promise<void>;
  /** Advertise `capabilities.preview` (defaults to true). */
  readonly previewEnabled?: boolean;
  /** T42d preview frame interval (clamped >= 200 ms, i.e. <= 5 fps). */
  readonly previewFrameIntervalMs?: number;
  /** T42d preview idle auto-close timeout (defaults to 30 min). */
  readonly previewIdleTimeoutMs?: number;
  /** T42d preview dev server idle auto-stop timeout (defaults to 30 min). */
  readonly previewDevServerIdleTimeoutMs?: number;
  /** T42d pause screenshot capture after no watcher polls for this duration (defaults to 10s). */
  readonly previewWatcherPauseMs?: number;
  /** Optional outer sandbox wrapper for the preview browser. */
  readonly outerBrowserSandbox?: PreviewBrowserSandboxWrapper | null;
  /** Optional sandbox wrapper for managed dev server commands. */
  readonly wrapDevServerCommand?: ConsoleRunnerPtyCommandWrapper;
  /** Optional test hook to inject a fake preview browser session. */
  readonly createPreviewBrowserSession?: (sessionId: string) => PreviewBrowserSessionLike;
  readonly resolveLaunch?: (
    codingAgent: string | null,
    orgId?: string | null
  ) =>
    | { command: string; args?: readonly string[]; env?: NodeJS.ProcessEnv }
    | null
    | Promise<{ command: string; args?: readonly string[]; env?: NodeJS.ProcessEnv } | null>;
};

export class RunnerDisconnectedError extends Error {
  /** True when Ontologiql itself refused the token. A proxy in between can also answer 401. */
  readonly tokenRefused: boolean;
  constructor(tokenRefused = false) {
    super(RUNNER_DISCONNECTED);
    this.name = "RunnerDisconnectedError";
    this.tokenRefused = tokenRefused;
  }
}

async function isTokenRefusal(response: Response): Promise<boolean> {
  try {
    return ((await response.json()) as { error?: unknown }).error === "Pairing failed";
  } catch {
    return false;
  }
}

function assertCloudUrl(url: string, allowLoopbackHttp: boolean): URL {
  const parsed = new URL(url);
  const loopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol === "https:") return parsed;
  if (allowLoopbackHttp && parsed.protocol === "http:" && loopback) return parsed;
  throw new Error("The runner accepts only https cloud addresses.");
}

function backoffMs(attempt: number): number {
  const steps = [1000, 2000, 4000, 8000, 16000, 30000];
  const base = steps[Math.min(attempt, steps.length - 1)] ?? 30000;
  return Math.min(30000, base + Math.floor(Math.random() * 250));
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true }
    );
  });
}

export async function runCloudClient(options: CloudClientOptions): Promise<void> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((line: string) => console.error(line));
  const base = assertCloudUrl(options.credentials.url, options.allowLoopbackHttp ?? true);
  const finished = new Set(readFinishedCommands(env));
  const running = readRunningSessions(env);

  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${options.credentials.token}`,
    "content-type": "application/json",
  });

  const request = async (
    path: string,
    init: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<Response> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetchImpl(new URL(path, base), { ...init, signal });
    if (response.status === 401) throw new RunnerDisconnectedError(await isTokenRefusal(response));
    return response;
  };

  const postBatch = async (
    envelopes: SessionEnvelope[]
  ): Promise<
    | { ok: true; applied?: number }
    | { ok: false; status: number; expectedSeq?: number; sessionId: string }
  > => {
    const response = await request("/api/runner/v1/events", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ envelopes }),
    });
    if (response.status === 503 || response.status >= 500) {
      throw new Error("channel unavailable");
    }
    const sessionId = envelopes[0]?.sessionId ?? "";
    let expectedSeq: number | undefined;
    let applied: number | undefined;
    try {
      const body = (await response.json()) as { expectedSeq?: number; applied?: number };
      if (typeof body.expectedSeq === "number") expectedSeq = body.expectedSeq;
      if (typeof body.applied === "number") applied = body.applied;
    } catch {
      expectedSeq = undefined;
      applied = undefined;
    }
    if (response.ok) return { ok: true, applied };
    return { ok: false, status: response.status, expectedSeq, sessionId };
  };

  const reportRefusedEvents = async (input: {
    readonly sessionId: string;
    readonly expectedSeq?: number;
    readonly fallbackSeq: number;
  }): Promise<void> => {
    let seq = input.expectedSeq ?? Math.max(1, input.fallbackSeq);
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const envelope: SessionEnvelope = {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "runner_to_console",
        sessionId: input.sessionId,
        seq,
        at: new Date().toISOString(),
        event: {
          type: "session.error",
          code: "events_refused",
          message: "The cloud refused this thread's events.",
          retryable: false,
        },
      };
      try {
        const posted = await postBatch([envelope]);
        if (posted.ok) {
          if (posted.applied === 0) {
            seq += 1;
            continue;
          }
          rememberThreadLastSeq(input.sessionId, seq, env);
          return;
        }
        if (posted.status === 409 && posted.expectedSeq != null) {
          seq = posted.expectedSeq;
          continue;
        }
        if (posted.status === 400 || posted.status === 403 || posted.status === 413) {
          return;
        }
        enqueueOutbox(envelope, env);
        rememberThreadLastSeq(input.sessionId, seq, env);
        return;
      } catch (error) {
        if (error instanceof RunnerDisconnectedError) throw error;
        enqueueOutbox(envelope, env);
        rememberThreadLastSeq(input.sessionId, seq, env);
        return;
      }
    }
  };

  let flushChain = Promise.resolve();
  const flushOutbox = (): Promise<void> => {
    const run = flushChain.then(() => flushOutboxNow());
    flushChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const flushOutboxNow = async (): Promise<void> => {
    let attempt = 0;
    while (!options.signal?.aborted) {
      const rows = listOutbox(env);
      if (rows.length === 0) return;
      const decoded = rows.map((row) => ({
        row,
        envelope: decodeSessionEnvelopeSync(JSON.parse(row.body)),
      }));
      const sessionId = decoded[0]?.envelope.sessionId;
      if (!sessionId) return;
      const batch: typeof decoded = [];
      let bytes = 2;
      for (const item of decoded) {
        if (item.envelope.sessionId !== sessionId) break;
        const size = Buffer.byteLength(item.row.body);
        if (batch.length > 0 && bytes + size > EVENT_BATCH_BYTES) break;
        batch.push(item);
        bytes += size;
      }
      try {
        const result = await postBatch(batch.map((item) => item.envelope));
        if (result.ok) {
          for (const item of batch) removeOutbox(item.row.name, env);
          attempt = 0;
          continue;
        }
        if (result.status === 409 && result.expectedSeq != null) {
          let dropped = 0;
          for (const item of batch) {
            if (item.envelope.seq < result.expectedSeq) {
              removeOutbox(item.row.name, env);
              dropped += 1;
            }
          }
          const stillHaveExpected = listOutbox(env).some((row) => {
            const envelope = decodeSessionEnvelopeSync(JSON.parse(row.body));
            return envelope.sessionId === sessionId && envelope.seq === result.expectedSeq;
          });
          if (dropped === 0 && !stillHaveExpected) {
            const moved = quarantineOutboxSession(sessionId, env);
            log(
              `Runner set aside ${moved} event(s) for thread ${sessionId} because the cloud expected seq ${result.expectedSeq}.`
            );
          }
          attempt = 0;
          continue;
        }
        if (result.status === 400 || result.status === 403 || result.status === 413) {
          const moved = quarantineOutboxSession(sessionId, env);
          log(
            `Runner set aside ${moved} event(s) for thread ${sessionId} after status ${result.status}.`
          );
          const onlyRefusalNotice = batch.every(
            (item) =>
              item.envelope.event.type === "session.error" &&
              item.envelope.event.code === "events_refused"
          );
          if (!onlyRefusalNotice) {
            await reportRefusedEvents({
              sessionId,
              expectedSeq: result.expectedSeq,
              fallbackSeq: batch[0]?.envelope.seq ?? readThreadLastSeq(sessionId, env) + 1,
            });
          }
          attempt = 0;
          continue;
        }
        throw new Error(`events ${result.status}`);
      } catch (error) {
        if (error instanceof RunnerDisconnectedError) throw error;
        await sleep(backoffMs(attempt), options.signal);
        attempt += 1;
      }
    }
  };

  const terminalEnabled = options.terminalEnabled !== false;
  const previewEnabled = options.previewEnabled !== false;
  const projects = readRunnerProjects(env);

  // Dedicated single-slot in-memory preview frame pusher:
  // keeps ONLY the newest frame in RAM, drops silently on failure,
  // NEVER writes to `~/.ClawQL/runner/outbox`, and NEVER consumes thread `seq`.
  const latestPreviewFrames = new Map<string, PreviewFramePayload>();
  const previewFrameSending = new Set<string>();
  const pushPreviewFrameNow = (frame: PreviewFramePayload): void => {
    latestPreviewFrames.set(frame.sessionId, frame);
    if (previewFrameSending.has(frame.sessionId)) return;
    previewFrameSending.add(frame.sessionId);
    void (async () => {
      try {
        while (!options.signal?.aborted) {
          const next = latestPreviewFrames.get(frame.sessionId);
          if (!next) break;
          latestPreviewFrames.delete(frame.sessionId);
          try {
            const res = await request(
              "/api/runner/v1/preview-frame",
              {
                method: "POST",
                headers: headers(),
                body: JSON.stringify(next),
              },
              5_000
            );
            if (res.ok) {
              const body = (await res.json().catch(() => null)) as {
                watcherActive?: boolean;
              } | null;
              if (body?.watcherActive === true) {
                core.touchPreviewWatcher(frame.sessionId);
              }
            }
          } catch (error) {
            if (error instanceof RunnerDisconnectedError) throw error;
            // Drop failed picture silently — never persist to disk or block chat outbox.
          }
        }
      } catch {
        // Disconnect errors are handled by the main command loop.
      } finally {
        previewFrameSending.delete(frame.sessionId);
      }
    })();
  };

  const core = createConsoleRunnerCore({
    env: { ...env, CLAWQL_HOME: env.CLAWQL_HOME?.trim() || runnerHome(env) },
    hostLabel: options.credentials.label || undefined,
    workspaceMode: "customer",
    terminalFlushMs: options.terminalFlushMs,
    terminalIdleTimeoutMs: options.terminalIdleTimeoutMs,
    wrapTerminalCommand: options.wrapTerminalCommand,
    previewFrameIntervalMs: options.previewFrameIntervalMs,
    previewIdleTimeoutMs: options.previewIdleTimeoutMs,
    previewDevServerIdleTimeoutMs: options.previewDevServerIdleTimeoutMs,
    previewWatcherPauseMs: options.previewWatcherPauseMs,
    onPreviewFrame: pushPreviewFrameNow,
    outerBrowserSandbox: options.outerBrowserSandbox,
    wrapDevServerCommand: options.wrapDevServerCommand,
    createPreviewBrowserSession: options.createPreviewBrowserSession,
    resolveLaunch: (agent, orgId) =>
      options.resolveLaunch
        ? options.resolveLaunch(agent, orgId)
        : resolveConsoleRunnerLaunch(agent, orgId, env),
    resolveProjectFolder: (projectId) =>
      readRunnerProjects(env).find((project) => project.id === projectId)?.folder ?? null,
    readLastSeq: (sessionId) => readThreadLastSeq(sessionId, env),
    emit: (envelope) => {
      enqueueOutbox(envelope, env);
      rememberThreadLastSeq(envelope.sessionId, envelope.seq, env);
      void flushOutbox().catch(() => undefined);
      const current = readRunningSessions(env);
      if (envelope.event.type === "session.started") {
        current[envelope.sessionId] = { seq: envelope.seq };
      } else if (current[envelope.sessionId]) {
        current[envelope.sessionId] = { seq: envelope.seq };
      }
      if (envelope.event.type === "session.status" && envelope.event.status === "done") {
        delete current[envelope.sessionId];
      }
      writeRunningSessions(current, env);
    },
  });

  for (const [sessionId, row] of Object.entries(running)) {
    enqueueOutbox(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "runner_to_console",
        sessionId,
        seq: row.seq + 1,
        at: new Date().toISOString(),
        event: {
          type: "session.error",
          code: "runner_restarted",
          message: "The runner restarted. This session did not continue.",
          retryable: false,
        },
      },
      env
    );
    rememberThreadLastSeq(sessionId, row.seq + 1, env);
  }
  writeRunningSessions({}, env);

  for (const { sessionId } of listSessionWorktreeRecords(env)) {
    try {
      moveLegacyCheckpoints(sessionId, env);
    } catch (error) {
      log(
        `Could not move the checkpoints of thread ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  let attempt = 0;
  try {
    while (!options.signal?.aborted) {
      try {
        const agents = await listConsoleRunnerAgentAvailability(env);
        const hello = await request("/api/runner/v1/hello", {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({
            capabilities: {
              agents,
              projects: projects.map((project) => ({
                id: project.id,
                name: projectDisplayName(project.folder),
              })),
              sandbox: "none",
              localModel: null,
              runnerVersion: options.runnerVersion,
              protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
              files: true,
              terminal: terminalEnabled,
              preview: previewEnabled,
              rewind: true,
              diffs: true,
              pullRequests: true,
            },
          }),
        });
        if (hello.status === 503) throw new Error("hello unavailable");
        if (!hello.ok) throw new Error(`hello ${hello.status}`);
        await flushOutbox();
        attempt = 0;

        let ack =
          typeof options.initialAck === "number" && Number.isFinite(options.initialAck)
            ? options.initialAck
            : 0;
        while (!options.signal?.aborted) {
          await flushOutbox();
          const commands = await request(
            `/api/runner/v1/commands?ack=${ack}`,
            {
              method: "GET",
              headers: { authorization: `Bearer ${options.credentials.token}` },
            },
            POLL_TIMEOUT_MS
          );
          if (commands.status === 503) throw new Error("commands unavailable");
          if (!commands.ok) throw new Error(`commands ${commands.status}`);
          const body = (await commands.json()) as {
            commands?: { seq: number; commandId: string; envelope: unknown }[];
            activePreviewWatchers?: string[];
          };
          for (const watchedSessionId of body.activePreviewWatchers ?? []) {
            if (typeof watchedSessionId === "string" && watchedSessionId.trim()) {
              core.touchPreviewWatcher(watchedSessionId.trim());
            }
          }
          const receivedAtMs = Date.now();
          for (const command of body.commands ?? []) {
            const envelope = decodeSessionEnvelopeSync(command.envelope);
            if (envelope.event.type === "org.purge_local") {
              // Never mark `org.purge_local` in finished-commands.json and keep
              // credentials.json until the server acknowledges exact `wipedCommandId`,
              // so a mid-wipe crash retries cleanly on restart!
              await core.handle(envelope, envelope.event.orgId, undefined, {
                receivedAtMs,
                preserveCredentialsOnPurge: true,
              });
              if (options.onBeforeWipeConfirm) {
                await options.onBeforeWipeConfirm(command.commandId);
              }
              try {
                const confirmRes = await request(
                  `/api/runner/v1/commands?wipedCommandId=${encodeURIComponent(command.commandId)}`,
                  {
                    method: "GET",
                    headers: { authorization: `Bearer ${options.credentials.token}` },
                  },
                  REQUEST_TIMEOUT_MS
                );
                if (!confirmRes.ok) {
                  throw new Error(`wipe confirm ${confirmRes.status}`);
                }
              } catch (confirmErr) {
                if (!(confirmErr instanceof RunnerDisconnectedError)) {
                  // Server did not confirm the wipe yet — keep credentials so restart retries.
                  throw confirmErr;
                }
              }
              clearRunnerCredentials(env);
              log(`Organization ${envelope.event.orgId} deleted; wiped local runner copies.`);
              throw new RunnerDisconnectedError();
            }
            ack = Math.max(ack, command.seq);
            if (finished.has(command.commandId)) continue;
            const session = core.sessions.get(envelope.sessionId);
            const persistedOrgId =
              session?.orgId ??
              readSessionWorktreeRecord({ sessionId: envelope.sessionId, env })?.orgId ??
              "";
            const orgId =
              envelope.event.type === "session.start" ? envelope.event.orgId : persistedOrgId;
            finished.add(command.commandId);
            writeFinishedCommands([...finished], env);
            ack = Math.max(ack, command.seq);
            if (envelope.event.type === "session.prompt") {
              void core.handle(envelope, orgId).catch((error: unknown) => {
                log(error instanceof Error ? error.message : "Runner turn failed.");
              });
            } else {
              await core.handle(envelope, orgId, undefined, { receivedAtMs });
            }
            await flushOutbox();
          }
        }
      } catch (error) {
        if (error instanceof RunnerDisconnectedError) {
          if (error.tokenRefused) clearRunnerCheckpoints(env);
          log(RUNNER_DISCONNECTED);
          throw error;
        }
        if (options.signal?.aborted) return;
        await sleep(backoffMs(attempt), options.signal);
        attempt += 1;
      }
    }
  } finally {
    core.closeAllTerminals("Computer disconnected.");
    await core.closeAllAgents();
    await core.closeAllPreviews("Computer disconnected.").catch(() => undefined);
  }
}
