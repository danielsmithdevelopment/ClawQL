/**
 * Console ↔ runner HTTP host (Track D2/D4 / L5).
 *
 * Owns ACP children so a console restart can `session.attach` without killing
 * the coding-agent process. The console stays a view; this process supervises.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { resolve } from "node:path";

import { readableErrorText } from "clawql-core";
import { validateAgentChatRunnerTokenEffect } from "clawql-auth";
import { Effect } from "effect";

import { AgentClientProtocol, makeAgentClientProtocolLayer } from "../acp/client.js";
import { applyAcpSessionModelEffect } from "../acp/session-model.js";
import type { AcpMcpServerRef, AcpPermissionOutcome } from "../acp/types.js";
import { ConsoleRunnerPtyRegistry } from "./pty.js";
import { ensureRunnerSessionWorkspace, RunnerWorkspaceError } from "./workspace.js";
import { resolveRunnerModelSecretEnv } from "./model-secrets.js";
import {
  closeHostedBrowser,
  hostedBrowserRegistry,
  type HostedBrowserInput,
} from "./hosted-browser.js";
import { handleManagedDevServerHttp } from "./dev-server-http.js";
import { managedDevServerRegistry, stopManagedDevServers } from "./dev-server.js";
import { handleHostedBrowserHttp, stopWorkspaceListenServers } from "./hosted-browser-http.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  decodeSessionEnvelopeSync,
  type ConsoleToRunnerEvent,
  type RunnerToConsoleEvent,
  type ModelSecretRef,
  type SessionEnvelope,
  type SessionMcpServer,
} from "./session-protocol.js";

export type ConsoleRunnerLaunch = {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
};

export type ConsoleRunnerServerOptions = {
  readonly hostLabel?: string;
  /** Shared console↔runner secret. Required; `/v1/session` fails closed without it. */
  readonly authToken: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveLaunch: (
    codingAgent: string | null,
    orgId?: string | null
  ) => ConsoleRunnerLaunch | null | Promise<ConsoleRunnerLaunch | null>;
};

type ParkedPermission = {
  readonly permissionId: string;
  readonly resolve: (outcome: AcpPermissionOutcome) => void;
};

type LiveSession = {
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
};

function nowIso(): string {
  return new Date().toISOString();
}

function runnerEnvelope(session: LiveSession, event: RunnerToConsoleEvent): SessionEnvelope {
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
  return envelope;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function bearerToken(req: IncomingMessage): string {
  const header = req.headers.authorization;
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? "";
}

function secretsEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  return value === "127.0.0.1" || value === "localhost" || value === "::1";
}

/** Default bind is loopback. A non-loopback bind requires the runner secret. */
export function resolveConsoleRunnerBindHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAWQL_AGENT_CHAT_RUNNER_BIND?.trim() || "127.0.0.1";
}

export function assertConsoleRunnerBindAllowed(host: string, authToken: string | undefined): void {
  if (!isLoopbackHost(host) && !authToken?.trim()) {
    throw new Error("Refusing non-loopback runner bind without CLAWQL_AGENT_CHAT_RUNNER_TOKEN.");
  }
}

function runnerFailureText(error: unknown): string {
  return readableErrorText(error, "The coding agent stopped without an error message.");
}

type PtyActionBody = {
  readonly action?: string;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly data?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly afterSeq?: number;
};

async function authenticateRunnerRequest(
  req: IncomingMessage,
  authToken: string,
  env: NodeJS.ProcessEnv
): Promise<{ orgId: string; sessionId: string } | null> {
  if (!authToken || !secretsEqual(bearerToken(req), authToken)) return null;
  const credentialHeader = req.headers["x-clawql-runner-credential"];
  const credential = typeof credentialHeader === "string" ? credentialHeader.trim() : "";
  try {
    const claims = await Effect.runPromise(
      validateAgentChatRunnerTokenEffect({ bearerToken: credential, env })
    );
    const orgId = claims.orgId?.trim() ?? "";
    const sessionId = claims.sessionId?.trim() ?? "";
    if (!orgId || !sessionId) return null;
    return { orgId, sessionId };
  } catch {
    return null;
  }
}

function handlePtyAction(
  ptys: ConsoleRunnerPtyRegistry,
  body: PtyActionBody,
  env: NodeJS.ProcessEnv,
  orgId: string
): { status: number; body: unknown } {
  const sessionId = body.sessionId?.trim() ?? "";
  if (!sessionId) return { status: 400, body: { error: "sessionId is required" } };
  const action = body.action?.trim() ?? "";
  try {
    if (action === "create") {
      let workspaceRoot: string;
      try {
        workspaceRoot = ensureRunnerSessionWorkspace({ orgId, sessionId, env });
      } catch (error) {
        return {
          status: 400,
          body: {
            error: error instanceof RunnerWorkspaceError ? error.code : "workspace_unresolved",
          },
        };
      }
      const snap = ptys.create({
        sessionId,
        workspaceRoot,
        cols: body.cols,
        rows: body.rows,
        env,
      });
      return { status: 200, body: snap };
    }
    if (action === "attach" || action === "scrollback") {
      return { status: 200, body: ptys.attach(sessionId) };
    }
    if (action === "input") {
      if (typeof body.data !== "string") {
        return { status: 400, body: { error: "data is required" } };
      }
      return { status: 200, body: ptys.input(sessionId, body.data) };
    }
    if (action === "resize") {
      return {
        status: 200,
        body: ptys.resize(sessionId, body.cols ?? 80, body.rows ?? 24),
      };
    }
    if (action === "read") {
      return { status: 200, body: ptys.read(sessionId, body.afterSeq ?? 0) };
    }
    if (action === "status") {
      return { status: 200, body: ptys.snapshot(sessionId) ?? { alive: false, sessionId } };
    }
    if (action === "close") {
      ptys.close(sessionId);
      return { status: 200, body: { ok: true, sessionId } };
    }
    return { status: 400, body: { error: "unknown_pty_action" } };
  } catch (error) {
    return {
      status: 400,
      body: { error: error instanceof Error ? error.message : "pty_failed" },
    };
  }
}

export function createConsoleRunnerServer(options: ConsoleRunnerServerOptions): {
  readonly server: Server;
  readonly sessions: Map<string, LiveSession>;
  readonly ptys: ConsoleRunnerPtyRegistry;
} {
  const sessions = new Map<string, LiveSession>();
  const ptys = new ConsoleRunnerPtyRegistry();
  const hostLabel = options.hostLabel?.trim() || `runner@${hostname()}`;
  const authToken = options.authToken.trim();
  const env = options.env ?? process.env;

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/health") {
          writeJson(res, 200, { ok: true, hostLabel });
          return;
        }
        if (req.method === "POST" && url.pathname === "/v1/pty") {
          const claims = await authenticateRunnerRequest(req, authToken, env);
          if (!claims) {
            writeJson(res, 401, { error: "unauthorized" });
            return;
          }
          const body = (await readJson(req)) as PtyActionBody;
          if ((body.sessionId ?? "").trim() !== claims.sessionId) {
            writeJson(res, 401, { error: "unauthorized" });
            return;
          }
          const result = handlePtyAction(ptys, body, env, claims.orgId);
          writeJson(res, result.status, result.body);
          return;
        }
        const browserRoute =
          url.pathname === "/v1/browser" || url.pathname.startsWith("/v1/browser/");
        const devServerRoute = url.pathname === "/v1/dev-server";
        if (
          !browserRoute &&
          !devServerRoute &&
          (req.method !== "POST" || url.pathname !== "/v1/session")
        ) {
          writeJson(res, 404, { error: "not_found" });
          return;
        }
        // Authenticate before reading or parsing the envelope. The body can
        // carry a turn-token MCP bearer, and attach replays session envelopes.
        const claims = await authenticateRunnerRequest(req, authToken, env);
        if (!claims) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }
        if (devServerRoute) {
          const body =
            req.method === "POST"
              ? ((await readJson(req).catch(() => ({}))) as {
                  action?: string;
                  sessionId?: string;
                  workspaceRoot?: string;
                  command?: string;
                  url?: string;
                })
              : null;
          const sessionId = (body?.sessionId ?? url.searchParams.get("sessionId") ?? "").trim();
          if (!sessionId || claims.sessionId !== sessionId) {
            writeJson(res, 401, { error: "unauthorized" });
            return;
          }
          const live = sessions.get(sessionId);
          if (live && claims.orgId && live.orgId !== claims.orgId) {
            writeJson(res, 401, { error: "unauthorized" });
            return;
          }
          let workspaceRoot: string;
          try {
            workspaceRoot = ensureRunnerSessionWorkspace({
              orgId: claims.orgId,
              sessionId,
              env,
            });
          } catch (error) {
            writeJson(res, 400, {
              error: error instanceof RunnerWorkspaceError ? error.code : "workspace_unresolved",
            });
            return;
          }
          await handleManagedDevServerHttp({
            req,
            res,
            body,
            ctx: {
              owner: sessions,
              orgId: claims.orgId,
              sessionId,
              workspaceRoot,
            },
          });
          return;
        }
        if (browserRoute) {
          const body =
            req.method === "POST"
              ? ((await readJson(req).catch(() => ({}))) as {
                  action?: string;
                  sessionId?: string;
                  workspaceRoot?: string;
                  url?: string;
                  port?: number;
                  input?: HostedBrowserInput;
                  x?: number;
                  y?: number;
                  frameWidth?: number;
                  frameHeight?: number;
                })
              : null;
          const sessionId = (body?.sessionId ?? url.searchParams.get("sessionId") ?? "").trim();
          if (!sessionId || claims.sessionId !== sessionId) {
            writeJson(res, 401, { error: "unauthorized" });
            return;
          }
          const live = sessions.get(sessionId);
          if (live && claims.orgId && live.orgId !== claims.orgId) {
            writeJson(res, 401, { error: "unauthorized" });
            return;
          }
          let workspaceRoot: string;
          try {
            workspaceRoot = ensureRunnerSessionWorkspace({
              orgId: claims.orgId,
              sessionId,
              env,
            });
          } catch (error) {
            writeJson(res, 400, {
              error: error instanceof RunnerWorkspaceError ? error.code : "workspace_unresolved",
            });
            return;
          }
          await handleHostedBrowserHttp({
            req,
            res,
            url,
            body,
            ctx: {
              owner: sessions,
              env,
              sessionId,
              workspaceRoot,
            },
          });
          return;
        }
        const envelope = decodeSessionEnvelopeSync(await readJson(req));
        if (envelope.direction !== "console_to_runner") {
          writeJson(res, 400, { error: "expected_console_to_runner" });
          return;
        }
        if (claims.sessionId !== envelope.sessionId) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }
        const replies = await handleConsoleEvent(
          sessions,
          ptys,
          options,
          hostLabel,
          envelope,
          claims.orgId ?? ""
        );
        writeJson(res, 200, replies);
      } catch {
        writeJson(res, 400, {
          error: "bad_request",
        });
      }
    })();
  });

  server.on("close", () => {
    ptys.closeAll();
  });

  return { server, sessions, ptys };
}

async function handleConsoleEvent(
  sessions: Map<string, LiveSession>,
  ptys: ConsoleRunnerPtyRegistry,
  options: ConsoleRunnerServerOptions,
  hostLabel: string,
  envelope: SessionEnvelope,
  orgId: string
): Promise<SessionEnvelope[]> {
  const event = envelope.event as ConsoleToRunnerEvent;
  if (event.type === "session.start") {
    if (!event.orgId.trim() || event.orgId.trim() !== orgId) {
      return [
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "runner_to_console",
          sessionId: envelope.sessionId,
          seq: 1,
          at: nowIso(),
          event: {
            type: "session.error",
            code: "org_mismatch",
            message: "Runner credential org does not match session.start.",
            retryable: false,
          },
        },
      ];
    }
    const existing = sessions.get(envelope.sessionId);
    if (existing?.closeAcp) await existing.closeAcp();
    let workspaceRoot: string;
    try {
      workspaceRoot = ensureRunnerSessionWorkspace({
        orgId,
        sessionId: envelope.sessionId,
        env: options.env ?? process.env,
      });
    } catch (error) {
      return [
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "runner_to_console",
          sessionId: envelope.sessionId,
          seq: 1,
          at: nowIso(),
          event: {
            type: "session.error",
            code: "workspace_unresolved",
            message:
              error instanceof Error
                ? error.message
                : "Runner could not resolve the session workspace.",
            retryable: false,
          },
        },
      ];
    }
    const claimed = event.workspaceRoot.trim();
    if (!claimed || resolve(claimed) !== workspaceRoot) {
      return [
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "runner_to_console",
          sessionId: envelope.sessionId,
          seq: 1,
          at: nowIso(),
          event: {
            type: "session.error",
            code: "workspace_mismatch",
            message: "session.start workspace does not match the runner session workspace.",
            retryable: false,
          },
        },
      ];
    }
    const session: LiveSession = {
      sessionId: envelope.sessionId,
      orgId: event.orgId.trim(),
      seq: 0,
      envelopes: [],
      workspaceRoot,
      codingAgent: event.codingAgent,
      modelId: event.modelId,
      mcpServers: event.mcpServers ?? [],
      additionalDirectories: event.additionalDirectories ?? [],
      modelSecretRefs: event.modelSecretRefs ?? [],
      acpSessionId: null,
      closeAcp: null,
      cancelAcp: null,
      parked: null,
      promptChain: Promise.resolve(),
    };
    sessions.set(envelope.sessionId, session);
    return [
      runnerEnvelope(session, {
        type: "session.started",
        hostLabel,
        workspaceRoot,
        codingAgent: event.codingAgent,
        runnerKind: "remote",
      }),
      runnerEnvelope(session, {
        type: "session.status",
        status: "idle",
        reason: null,
      }),
    ];
  }

  const session = sessions.get(envelope.sessionId);
  if (session && session.orgId !== orgId) {
    return [
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "runner_to_console",
        sessionId: envelope.sessionId,
        seq: 1,
        at: nowIso(),
        event: {
          type: "session.error",
          code: "org_mismatch",
          message: "Runner credential org does not match this session.",
          retryable: false,
        },
      },
    ];
  }
  if (!session) {
    return [
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "runner_to_console",
        sessionId: envelope.sessionId,
        seq: 1,
        at: nowIso(),
        event: {
          type: "session.error",
          code: "unknown_session",
          message: "Runner has no live session for that id.",
          retryable: false,
        },
      },
    ];
  }

  if (event.type === "session.attach") {
    const lastSeq = event.lastSeq ?? 0;
    return session.envelopes.filter((row) => row.seq > lastSeq);
  }

  if (event.type === "session.cancel") {
    if (session.cancelAcp) await session.cancelAcp();
    return [
      runnerEnvelope(session, {
        type: "session.status",
        status: "idle",
        reason: "cancelled",
      }),
    ];
  }

  if (event.type === "session.close") {
    if (session.closeAcp) await session.closeAcp();
    ptys.close(session.sessionId);
    await closeHostedBrowser(hostedBrowserRegistry(sessions), session.sessionId);
    await stopManagedDevServers({
      registry: managedDevServerRegistry(sessions),
      sessionId: session.sessionId,
    });
    await stopWorkspaceListenServers({ workspaceRoot: session.workspaceRoot });
    sessions.delete(session.sessionId);
    return [
      runnerEnvelope(session, {
        type: "session.status",
        status: "done",
        reason: null,
      }),
    ];
  }

  if (event.type === "permission.decide") {
    const parked = session.parked;
    if (!parked || parked.permissionId !== event.permissionId) {
      return [
        runnerEnvelope(session, {
          type: "session.error",
          code: "permission_mismatch",
          message: "No matching parked permission on this runner session.",
          retryable: false,
        }),
      ];
    }
    session.parked = null;
    parked.resolve({
      outcome: "selected",
      optionId: event.outcome === "allow-always" ? "allow-once" : event.outcome,
    });
    return [
      runnerEnvelope(session, {
        type: "session.status",
        status: "working",
        reason: null,
      }),
    ];
  }

  if (event.type === "session.prompt") {
    const replies: SessionEnvelope[] = [];
    const run = session.promptChain.then(() => runPrompt(session, options, event.text, replies));
    session.promptChain = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return replies;
  }

  return [];
}

async function runPrompt(
  session: LiveSession,
  options: ConsoleRunnerServerOptions,
  text: string,
  replies: SessionEnvelope[]
): Promise<void> {
  replies.push(
    runnerEnvelope(session, {
      type: "session.status",
      status: "working",
      reason: null,
    })
  );
  const launch = await options.resolveLaunch(session.codingAgent, session.orgId);
  if (!launch) {
    replies.push(
      runnerEnvelope(session, {
        type: "session.error",
        code: "agent_unavailable",
        message: session.codingAgent
          ? `Coding agent ${session.codingAgent} is not installed on the runner.`
          : "Runner prompt requires a coding agent.",
        retryable: false,
      })
    );
    return;
  }

  const secretEnv = await resolveRunnerModelSecretEnv({
    orgId: session.orgId,
    sessionId: session.sessionId,
    refs: session.modelSecretRefs,
    env: options.env ?? process.env,
  });
  const chunks: string[] = [];
  const layer = makeAgentClientProtocolLayer({
    command: launch.command,
    args: launch.args,
    cwd: session.workspaceRoot,
    env: { ...launch.env, ...secretEnv },
    handlers: {
      onUpdate: (update) => {
        const kindName = update.sessionUpdate ?? "";
        const chunk = typeof update.content?.text === "string" ? update.content.text : "";
        if (kindName === "agent_message_chunk") {
          if (chunk) chunks.push(chunk);
          return;
        }
        const title =
          typeof update.title === "string" && update.title.trim()
            ? update.title.trim()
            : kindName || "Agent activity";
        replies.push(
          runnerEnvelope(session, {
            type: "activity.append",
            id: `act_${session.seq + 1}`,
            kind: kindName === "agent_thought_chunk" ? "thought" : "tool",
            title,
            detail: chunk || title,
            policyDecision: null,
            taintLabels: null,
            wormEntryId: null,
            checkpointRef: null,
          })
        );
      },
      onPermission: (request) =>
        new Promise<AcpPermissionOutcome>((resolve) => {
          const permissionId = `perm_${session.sessionId}_${session.seq + 1}`;
          session.parked = { permissionId, resolve };
          replies.push(
            runnerEnvelope(session, {
              type: "permission.request",
              permissionId,
              prompt:
                typeof request.params?.prompt === "string"
                  ? request.params.prompt
                  : "Allow this tool?",
              argumentDigest: null,
              wormEntryId: null,
            })
          );
          replies.push(
            runnerEnvelope(session, {
              type: "session.status",
              status: "waiting_approval",
              reason: null,
            })
          );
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
        yield* acp.initialize();
        const created = yield* acp.newSession({
          cwd: session.workspaceRoot,
          // OpenClaw ACP bridge rejects per-session mcpServers, including an empty list.
          mcpServers:
            session.codingAgent === "openclaw"
              ? null
              : (session.mcpServers as readonly AcpMcpServerRef[]),
          additionalDirectories: session.additionalDirectories,
        });
        const applied = yield* applyAcpSessionModelEffect({
          sessionId: created.sessionId,
          session: created,
          requestedModelId: session.modelId,
        });
        if (applied.note) {
          replies.push(
            runnerEnvelope(session, {
              type: "message.append",
              id: `msg_${session.seq + 1}`,
              role: "system",
              text: applied.note,
            })
          );
        }
        session.acpSessionId = created.sessionId;
        session.cancelAcp = async () => {
          await Effect.runPromise(acp.cancel(created.sessionId)).catch(() => undefined);
        };
        yield* acp.prompt({
          sessionId: created.sessionId,
          prompt: [{ type: "text", text }],
        });
      }).pipe(Effect.provide(layer))
    );
    const reply = chunks.join("").trim();
    if (reply) {
      replies.push(
        runnerEnvelope(session, {
          type: "message.append",
          id: `msg_${session.seq + 1}`,
          role: "agent",
          text: reply,
        })
      );
    }
    replies.push(
      runnerEnvelope(session, {
        type: "session.status",
        status: "idle",
        reason: null,
      })
    );
  } catch (error) {
    replies.push(
      runnerEnvelope(session, {
        type: "session.error",
        code: "acp_failed",
        message: runnerFailureText(error),
        retryable: false,
      })
    );
  }
  // Keep the ACP child alive after the prompt so session.attach can resume
  // after a console restart. session.close / session.cancel tear it down.
}
