/**
 * Effect Agent Client Protocol client (stdio JSON-RPC).
 *
 * Prefer this over new native clawql-agents adapters when the coding agent
 * speaks ACP (ADR 0017). Not payments ACP.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { Context, Deferred, Effect, Layer, Ref } from "effect";
import { filterAcpChildEnv } from "./child-env.js";
import { toAcpMcpServers } from "./mcp-servers.js";
import { AcpError } from "./errors.js";
import {
  attachAcpReader,
  makeAcpRpcState,
  notifyOverTransport,
  requestOverTransport,
  respondOverTransport,
  writeNdjsonLine,
  type AcpTransport,
  type JsonRpcMessage,
} from "./transport.js";
import {
  ACP_PROTOCOL_VERSION,
  type AcpClientHandlers,
  type AcpClientInfo,
  type AcpInitializeResult,
  type AcpNewSessionResult,
  type AcpPermissionOutcome,
  type AcpPromptResult,
  type AcpSetConfigOptionResult,
  type AcpSetModelResult,
  type AcpSpawnConfig,
  type AcpContentBlock,
  type AcpMcpServerRef,
  type AcpSessionUpdate,
} from "./types.js";

export type AgentClientProtocolApi = {
  readonly initialize: () => Effect.Effect<AcpInitializeResult, AcpError>;
  readonly authenticate: (methodId: string) => Effect.Effect<unknown, AcpError>;
  readonly newSession: (input: {
    readonly cwd: string;
    /** `null` omits `mcpServers` on `session/new` for bridges that reject the field. */
    readonly mcpServers?: readonly AcpMcpServerRef[] | null;
    readonly additionalDirectories?: readonly string[];
    /** Initial config values when the agent advertised session config options. */
    readonly configOptions?: readonly { readonly id: string; readonly value: string }[];
  }) => Effect.Effect<AcpNewSessionResult, AcpError>;
  readonly loadSession: (input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly mcpServers?: readonly AcpMcpServerRef[] | null;
    readonly additionalDirectories?: readonly string[];
  }) => Effect.Effect<AcpNewSessionResult, AcpError>;
  readonly setConfigOption: (input: {
    readonly sessionId: string;
    readonly configId: string;
    readonly value: string;
  }) => Effect.Effect<AcpSetConfigOptionResult, AcpError>;
  readonly setModel: (input: {
    readonly sessionId: string;
    readonly modelId: string;
  }) => Effect.Effect<AcpSetModelResult, AcpError>;
  readonly prompt: (input: {
    readonly sessionId: string;
    readonly prompt: readonly AcpContentBlock[];
  }) => Effect.Effect<AcpPromptResult, AcpError>;
  readonly cancel: (sessionId: string) => Effect.Effect<void, AcpError>;
  readonly close: () => Effect.Effect<void>;
};

export class AgentClientProtocol extends Context.Service<
  AgentClientProtocol,
  AgentClientProtocolApi
>()("clawql/AgentClientProtocol") {}

/** Fail closed when no handler is installed. An explicit handler may still allow. */
const defaultPermission: AcpPermissionOutcome = {
  outcome: "selected",
  optionId: "reject-once",
};

const handleIncoming = (
  transport: AcpTransport,
  handlers: AcpClientHandlers | undefined,
  msg: JsonRpcMessage
): void => {
  if (!("method" in msg) || !msg.method) return;
  const method = msg.method;
  const hasId = "id" in msg && msg.id !== undefined;

  if (method === "session/update") {
    const params = (msg.params ?? {}) as { update?: AcpSessionUpdate };
    handlers?.onUpdate?.(params.update ?? (msg.params as AcpSessionUpdate), {
      method,
      params: msg.params as Record<string, unknown> | undefined,
    });
    return;
  }

  if (!hasId) return;
  const id = msg.id as string | number;

  if (method === "session/request_permission") {
    void Promise.resolve(
      handlers?.onPermission?.({
        id,
        method,
        params: msg.params as Record<string, unknown> | undefined,
      }) ?? defaultPermission
    ).then((outcome) => Effect.runPromise(respondOverTransport(transport, id, { outcome })));
    return;
  }

  if (method.startsWith("cursor/")) {
    void Promise.resolve(
      handlers?.onExtensionRequest?.({
        id,
        method,
        params: msg.params as Record<string, unknown> | undefined,
      }) ?? { outcome: { outcome: "cancelled" } }
    ).then((result) => Effect.runPromise(respondOverTransport(transport, id, result)));
  }
};

/** Refuse new requests and end the ones still waiting for an answer. */
const failPendingRequests = (
  stateRef: Ref.Ref<import("./transport.js").AcpRpcState>,
  reason: string
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const pending = yield* Ref.modify(stateRef, (s) => {
      const waiters = [...s.pending.values()];
      return [waiters, { ...s, closed: true, pending: new Map() }] as const;
    });
    for (const waiter of pending) {
      yield* Deferred.fail(waiter, new AcpError({ reason }));
    }
  });

/** Time for an answer that is already in the pipe to be read after the agent exits. */
const AGENT_EXIT_DRAIN_MS = 250;

const makeApi = (
  transport: AcpTransport,
  stateRef: Ref.Ref<import("./transport.js").AcpRpcState>,
  clientInfo: AcpClientInfo,
  clientCapabilities: AcpSpawnConfig["clientCapabilities"],
  onClose: () => Effect.Effect<void>
): AgentClientProtocolApi => ({
  initialize: () =>
    requestOverTransport(transport, stateRef, "initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: clientCapabilities ?? {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo,
    }).pipe(Effect.map((r) => r as AcpInitializeResult)),

  authenticate: (methodId) =>
    requestOverTransport(transport, stateRef, "authenticate", { methodId }),

  newSession: (input) =>
    requestOverTransport(transport, stateRef, "session/new", {
      cwd: input.cwd,
      ...(input.mcpServers === null ? {} : { mcpServers: toAcpMcpServers(input.mcpServers) }),
      ...(input.additionalDirectories
        ? { additionalDirectories: input.additionalDirectories }
        : {}),
      ...(input.configOptions && input.configOptions.length > 0
        ? { configOptions: input.configOptions }
        : {}),
    }).pipe(Effect.map((r) => r as AcpNewSessionResult)),

  loadSession: (input) =>
    requestOverTransport(transport, stateRef, "session/load", {
      sessionId: input.sessionId,
      cwd: input.cwd,
      ...(input.mcpServers === null ? {} : { mcpServers: toAcpMcpServers(input.mcpServers) }),
      ...(input.additionalDirectories
        ? { additionalDirectories: input.additionalDirectories }
        : {}),
    }).pipe(
      Effect.map((r) => {
        const row = (r ?? {}) as AcpNewSessionResult;
        return { ...row, sessionId: row.sessionId || input.sessionId };
      })
    ),

  setConfigOption: (input) =>
    requestOverTransport(transport, stateRef, "session/set_config_option", {
      sessionId: input.sessionId,
      configId: input.configId,
      value: input.value,
    }).pipe(Effect.map((r) => (r ?? {}) as AcpSetConfigOptionResult)),

  setModel: (input) =>
    requestOverTransport(transport, stateRef, "session/set_model", {
      sessionId: input.sessionId,
      modelId: input.modelId,
    }).pipe(Effect.map((r) => (r ?? {}) as AcpSetModelResult)),

  prompt: (input) =>
    requestOverTransport(transport, stateRef, "session/prompt", {
      sessionId: input.sessionId,
      prompt: input.prompt,
    }).pipe(Effect.map((r) => r as AcpPromptResult)),

  cancel: (sessionId) => notifyOverTransport(transport, "session/cancel", { sessionId }),

  close: () =>
    Effect.gen(function* () {
      yield* failPendingRequests(stateRef, "ACP client closed");
      yield* onClose();
      yield* transport.close();
    }),
});

export type AcpDuplexConfig = {
  readonly readable: import("node:stream").Readable;
  readonly writable: import("node:stream").Writable;
  readonly clientInfo?: AcpClientInfo;
  readonly clientCapabilities?: AcpSpawnConfig["clientCapabilities"];
  readonly handlers?: AcpClientHandlers;
  readonly onClose?: () => Effect.Effect<void>;
};

/** Layer over an existing duplex (tests / custom spawn). */
export const makeAgentClientProtocolDuplexLayer = (
  config: AcpDuplexConfig
): Layer.Layer<AgentClientProtocol> =>
  Layer.effect(
    AgentClientProtocol,
    Effect.gen(function* () {
      const stateRef = yield* makeAcpRpcState();
      const transport: AcpTransport = {
        write: (message) => writeNdjsonLine(config.writable, message),
        close: () => Effect.void,
      };
      const reader = yield* attachAcpReader(config.readable, stateRef, (msg) =>
        handleIncoming(transport, config.handlers, msg)
      );
      const clientInfo = config.clientInfo ?? {
        name: "clawql-agent-client-protocol",
        version: "0.1.0",
      };
      return AgentClientProtocol.of(
        makeApi(transport, stateRef, clientInfo, config.clientCapabilities, () =>
          Effect.sync(() => {
            reader.stop();
          }).pipe(Effect.andThen(config.onClose?.() ?? Effect.void))
        )
      );
    })
  );

function descendantPids(root: number): number[] {
  const found: number[] = [];
  const walk = (pid: number): void => {
    let output: string;
    try {
      output = execFileSync("ps", ["-o", "pid=", "--ppid", String(pid)], {
        encoding: "utf8",
      });
    } catch {
      return;
    }
    for (const line of output.split("\n")) {
      const childPid = Number(line.trim());
      if (!Number.isInteger(childPid) || childPid <= 1) continue;
      found.push(childPid);
      walk(childPid);
    }
  };
  walk(root);
  return found;
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // The process already exited.
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stop the ACP child and any process it started. Some CLIs ignore SIGTERM. */
function stopAcpChild(child: ChildProcess, stopReader: () => void): Effect.Effect<void> {
  return Effect.sync(() => {
    stopReader();
    const pid = child.pid;
    const tree = pid ? [pid, ...descendantPids(pid)] : [];
    for (const id of tree) signalPid(id, "SIGTERM");
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    return tree;
  }).pipe(
    Effect.flatMap((tree) =>
      Effect.sleep("400 millis").pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const id of tree) {
              if (pidAlive(id)) signalPid(id, "SIGKILL");
            }
          })
        )
      )
    )
  );
}

/** Spawn `command args` (default: `agent acp`) and speak ACP over stdio. */
export const makeAgentClientProtocolLayer = (
  config: AcpSpawnConfig
): Layer.Layer<AgentClientProtocol> =>
  Layer.effect(
    AgentClientProtocol,
    Effect.sync(() => {
      // Audit 5.05: never pass the full process env (secrets) into ACP children.
      const childEnv = filterAcpChildEnv(process.env, config.env ?? {});
      const child = spawn(config.command, [...(config.args ?? ["acp"])], {
        cwd: config.cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "inherit"],
      });
      const stdin = child.stdin;
      const stdout = child.stdout;
      if (!stdin || !stdout) {
        throw new Error("ACP child missing stdio pipes");
      }
      // A failed spawn emits `error`. Without a listener that event kills the runner.
      // Closing the pipes makes the pending ACP request fail instead of hanging.
      child.on("error", () => {
        stdin.destroy();
        stdout.destroy();
      });

      // Writing to an agent that just died is reported by its exit below.
      stdin.on("error", () => undefined);

      // Sync Ref + reader bootstrap (forced host spawn boundary).
      const stateRef = Effect.runSync(makeAcpRpcState());
      child.once("exit", (code, signal) => {
        const how = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
        setTimeout(() => {
          Effect.runSync(
            failPendingRequests(stateRef, `The coding agent stopped before it answered (${how}).`)
          );
        }, AGENT_EXIT_DRAIN_MS).unref();
      });
      const transport: AcpTransport = {
        write: (message) => writeNdjsonLine(stdin, message),
        close: () =>
          Effect.sync(() => {
            try {
              stdin.end();
            } catch {
              /* ignore */
            }
          }),
      };
      const reader = Effect.runSync(
        attachAcpReader(stdout, stateRef, (msg) => handleIncoming(transport, config.handlers, msg))
      );
      const clientInfo = config.clientInfo ?? {
        name: "clawql-agent-client-protocol",
        version: "0.1.0",
      };
      return AgentClientProtocol.of(
        makeApi(transport, stateRef, clientInfo, config.clientCapabilities, () =>
          stopAcpChild(child, () => reader.stop())
        )
      );
    })
  );

/**
 * In-memory agent stub for unit tests: echoes prompts and answers permissions.
 * Pair with {@link makeAgentClientProtocolDuplexLayer} via {@link makeAcpTestPair}.
 */
export const makeAcpTestPair = (
  handlers?: AcpClientHandlers
): {
  readonly clientLayer: Layer.Layer<AgentClientProtocol>;
  readonly agentInbox: PassThrough;
  readonly agentOut: PassThrough;
  /** Drive a minimal fake agent that answers initialize / session / prompt. */
  readonly runFakeAgent: () => void;
} => {
  const toClient = new PassThrough();
  const toAgent = new PassThrough();
  const clientLayer = makeAgentClientProtocolDuplexLayer({
    readable: toClient,
    writable: toAgent,
    handlers,
  });

  const runFakeAgent = () => {
    let buf = "";
    toAgent.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as JsonRpcMessage;
        if (!("method" in msg) || !("id" in msg) || msg.id === undefined) continue;
        const id = msg.id;
        if (msg.method === "initialize") {
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: ACP_PROTOCOL_VERSION,
                agentInfo: { name: "fake-acp-agent", version: "0.0.0" },
                authMethods: [{ id: "cursor_login" }],
              },
            })}\n`
          );
        } else if (msg.method === "authenticate") {
          toClient.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: {} })}\n`);
        } else if (msg.method === "session/new") {
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { sessionId: "sess_test_1" },
            })}\n`
          );
        } else if (msg.method === "session/set_config_option") {
          const params = (msg.params ?? {}) as { configId?: string; value?: string };
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                configOptions: [
                  {
                    id: params.configId ?? "model",
                    category: "model",
                    currentValue: params.value ?? "",
                  },
                ],
              },
            })}\n`
          );
        } else if (msg.method === "session/set_model") {
          const params = (msg.params ?? {}) as { modelId?: string };
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { models: { currentModelId: params.modelId ?? "" } },
            })}\n`
          );
        } else if (msg.method === "session/prompt") {
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "hello from fake agent" },
                },
              },
            })}\n`
          );
          toClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "end_turn" },
            })}\n`
          );
        }
      }
    });
  };

  return { clientLayer, agentInbox: toAgent, agentOut: toClient, runFakeAgent };
};
