/**
 * Boots the built gateway (`dist/server-http.js`) next to console route handlers
 * that run in the test process. Console and gateway get separate disks and share
 * one Postgres state database, as they do on Cloud.
 *
 * Needs `npm run build` at the repo root and `CLAWQL_STATE_DATABASE_URL`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const GATEWAY_ENTRY = join(repoRoot, "dist", "server-http.js");
const MCP_PROTOCOL_VERSION = "2025-06-18";

export async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

export type RecordedRequest = {
  readonly method: string;
  readonly path: string;
  readonly authorization: string;
  readonly body: string;
};

export type FakeProvider = {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  /** Bearer tokens the provider accepts. Anything else gets its 401. */
  readonly validTokens: Set<string>;
  /** Runs before the default answer. Return true when it answered. */
  intercept?: (
    req: RecordedRequest,
    res: import("node:http").ServerResponse
  ) => Promise<boolean> | boolean;
  readonly close: () => Promise<void>;
};

/** One HTTP server that answers as GitHub and Slack do for a good and a bad token. */
export async function startFakeProvider(): Promise<FakeProvider> {
  const requests: RecordedRequest[] = [];
  const validTokens = new Set<string>();
  const server = createServer((req, res) => {
    void (async () => {
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        path: (req.url ?? "/").split("?")[0]!,
        authorization: req.headers.authorization ?? "",
        body: await readRequestBody(req),
      };
      requests.push(recorded);
      if (provider.intercept && (await provider.intercept(recorded, res))) return;
      const token = recorded.authorization.replace(/^Bearer /, "");
      const ok = validTokens.has(token);
      res.setHeader("content-type", "application/json");
      if (!ok) {
        res.statusCode = 401;
        res.end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      if (recorded.path === "/conversations.list") {
        res.end(JSON.stringify({ ok: true, channels: [{ id: "C_GENERAL" }] }));
        return;
      }
      res.end(JSON.stringify([{ id: 1, full_name: "acme/robots" }]));
    })();
  });
  const provider: FakeProvider = {
    baseUrl: await listen(server),
    requests,
    validTokens,
    close: () => closeServer(server),
  };
  return provider;
}

export type GatewayProcess = {
  readonly baseUrl: string;
  readonly pid: number;
  readonly logs: () => string;
  readonly kill: (signal: NodeJS.Signals) => Promise<void>;
  readonly close: () => Promise<void>;
};

export class GatewayBootError extends Error {
  readonly exitCode: number | null;
  readonly logs: string;
  constructor(exitCode: number | null, logs: string) {
    super(`gateway did not start (exit ${String(exitCode)}): ${logs.slice(-1500)}`);
    this.name = "GatewayBootError";
    this.exitCode = exitCode;
    this.logs = logs;
  }
}

/** Start the built gateway and wait until it answers `/healthz`. */
export async function startGateway(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly port?: number;
}): Promise<GatewayProcess> {
  const port = input.port ?? (await freePort());
  const child: ChildProcess = spawn(process.execPath, [GATEWAY_ENTRY], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      HOME: input.env.CLAWQL_HOME,
      NODE_ENV: "production",
      MCP_HOST: "127.0.0.1",
      PORT: String(port),
      CLAWQL_AUTH_MODE: "apiKey",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      // Hosted gateway startup refuses to boot without this. Callers may override it.
      CLAWQL_RATE_LIMIT_HMAC_SECRET: "gateway-harness-hmac-secret-0123456789ab",
      CLAWQL_BUNDLED_PROVIDERS: "github,slack",
      CLAWQL_BUNDLED_OFFLINE: "1",
      CLAWQL_CATALOG_SQLITE: "0",
      CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE: "1",
      CLAWQL_ENABLE_MCP_EVENTS: "0",
      // The Postgres suite names each write by this test file. The gateway is a
      // child process, so it has to carry the same name.
      ...(process.env.PGAPPNAME ? { PGAPPNAME: process.env.PGAPPNAME } : {}),
      ...input.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout?.on("data", (chunk: Buffer) => (logs += chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => (logs += chunk.toString("utf8")));
  let exitCode: number | null | undefined;
  const exited = new Promise<void>((resolve) =>
    child.once("exit", (code) => {
      exitCode = code;
      resolve();
    })
  );
  const kill = async (signal: NodeJS.Signals): Promise<void> => {
    if (exitCode === undefined) child.kill(signal);
    await exited;
  };

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (exitCode !== undefined) throw new GatewayBootError(exitCode, logs);
    const up = await fetch(`${baseUrl}/healthz`).then(
      (res) => res.ok,
      () => false
    );
    if (up) {
      return {
        baseUrl,
        pid: child.pid ?? 0,
        logs: () => logs,
        kill,
        close: () => kill("SIGKILL"),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  await kill("SIGKILL");
  throw new GatewayBootError(null, logs);
}

export type McpReply = {
  readonly status: number;
  readonly headers: Headers;
  readonly body: {
    readonly result?: {
      readonly isError?: boolean;
      readonly content?: readonly { readonly text?: string }[];
      readonly tools?: readonly { readonly name: string }[];
    };
    readonly error?: unknown;
  };
  /** First text block of the tool result. */
  readonly text: string;
};

async function postMcp(
  target: { readonly baseUrl: string; readonly apiKey?: string; readonly headers?: HeadersInit },
  body: Record<string, unknown>,
  sessionId?: string
): Promise<McpReply> {
  const headers = new Headers(target.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json, text/event-stream");
  if (target.apiKey) headers.set("authorization", `Bearer ${target.apiKey}`);
  if (sessionId) {
    headers.set("mcp-session-id", sessionId);
    headers.set("mcp-protocol-version", MCP_PROTOCOL_VERSION);
  }
  const res = await fetch(`${target.baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
  const raw = await res.text();
  const parsed = (raw ? JSON.parse(raw) : {}) as McpReply["body"];
  return {
    status: res.status,
    headers: res.headers,
    body: parsed,
    text: parsed.result?.content?.[0]?.text ?? "",
  };
}

/**
 * One MCP request in a session of its own, the way a client starts one. When the
 * gateway refuses the session, that refusal is the reply.
 */
export async function mcpRequest(input: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: HeadersInit;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}): Promise<McpReply> {
  const started = await postMcp(input, {
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "gateway-harness", version: "1.0.0" },
    },
  });
  const sessionId = started.headers.get("mcp-session-id");
  if (started.status !== 200 || !sessionId) return started;
  return postMcp(input, { id: 2, method: input.method, params: input.params ?? {} }, sessionId);
}

export function callTool(
  target: { readonly baseUrl: string; readonly apiKey?: string },
  name: string,
  args: Record<string, unknown>
): Promise<McpReply> {
  return mcpRequest({ ...target, method: "tools/call", params: { name, arguments: args } });
}
