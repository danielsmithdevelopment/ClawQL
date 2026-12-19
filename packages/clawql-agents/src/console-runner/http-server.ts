/**
 * Console ↔ runner HTTP host (Track D2/D4 / L5).
 *
 * Owns ACP children so a console restart can `session.attach` without killing
 * the coding-agent process. The console stays a view; this process supervises.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname } from "node:os";

import { Effect } from "effect";

import { AgentClientProtocol, makeAgentClientProtocolLayer } from "../acp/client.js";
import type { AcpMcpServerRef, AcpPermissionOutcome } from "../acp/types.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  decodeSessionEnvelopeSync,
  type ConsoleToRunnerEvent,
  type RunnerToConsoleEvent,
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
  readonly resolveLaunch: (
    codingAgent: string | null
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
  mcpServers: readonly SessionMcpServer[];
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

export function createConsoleRunnerServer(options: ConsoleRunnerServerOptions): {
  readonly server: Server;
  readonly sessions: Map<string, LiveSession>;
} {
  const sessions = new Map<string, LiveSession>();
  const hostLabel = options.hostLabel?.trim() || `runner@${hostname()}`;

  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method === "GET" && req.url === "/health") {
          writeJson(res, 200, { ok: true, hostLabel });
          return;
        }
        if (req.method !== "POST" || req.url !== "/v1/session") {
          writeJson(res, 404, { error: "not_found" });
          return;
        }
        const envelope = decodeSessionEnvelopeSync(await readJson(req));
        if (envelope.direction !== "console_to_runner") {
          writeJson(res, 400, { error: "expected_console_to_runner" });
          return;
        }
        const replies = await handleConsoleEvent(sessions, options, hostLabel, envelope);
        writeJson(res, 200, replies);
      } catch (error) {
        writeJson(res, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  });

  return { server, sessions };
}

async function handleConsoleEvent(
  sessions: Map<string, LiveSession>,
  options: ConsoleRunnerServerOptions,
  hostLabel: string,
  envelope: SessionEnvelope
): Promise<SessionEnvelope[]> {
  const event = envelope.event as ConsoleToRunnerEvent;
  if (event.type === "session.start") {
    const existing = sessions.get(envelope.sessionId);
    if (existing?.closeAcp) await existing.closeAcp();
    const session: LiveSession = {
      sessionId: envelope.sessionId,
      seq: 0,
      envelopes: [],
      workspaceRoot: event.workspaceRoot,
      codingAgent: event.codingAgent,
      mcpServers: event.mcpServers ?? [],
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
        workspaceRoot: event.workspaceRoot,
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
  const launch = await options.resolveLaunch(session.codingAgent);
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

  const chunks: string[] = [];
  const layer = makeAgentClientProtocolLayer({
    command: launch.command,
    args: launch.args,
    cwd: session.workspaceRoot,
    env: launch.env,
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
          mcpServers: session.mcpServers as readonly AcpMcpServerRef[],
        });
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
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      })
    );
  }
  // Keep the ACP child alive after the prompt so session.attach can resume
  // after a console restart. session.close / session.cancel tear it down.
}
