/**
 * Console ↔ runner HTTP host (Track D2/D4 / L5).
 *
 * Owns ACP children so a console restart can `session.attach` without killing
 * the coding-agent process. The console stays a view; this process supervises.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname } from "node:os";

import { validateAgentChatRunnerTokenEffect } from "clawql-auth";
import { Effect } from "effect";

import { ConsoleRunnerPtyRegistry } from "./pty.js";
import { ensureRunnerSessionWorkspace, RunnerWorkspaceError } from "./workspace.js";
import {
  closeHostedBrowser,
  hostedBrowserRegistry,
  type HostedBrowserInput,
} from "./hosted-browser.js";
import { handleManagedDevServerHttp } from "./dev-server-http.js";
import { managedDevServerRegistry, stopManagedDevServers } from "./dev-server.js";
import { handleHostedBrowserHttp, stopWorkspaceListenServers } from "./hosted-browser-http.js";
import { decodeSessionEnvelopeSync, type SessionEnvelope } from "./session-protocol.js";
import {
  createConsoleRunnerCore,
  type ConsoleRunnerLaunch,
  type ConsoleRunnerCoreOptions,
  type LiveSession,
} from "./session-core.js";

export type { ConsoleRunnerLaunch };
export type ConsoleRunnerServerOptions = {
  readonly hostLabel?: string;
  /** Shared console↔runner secret. Required; `/v1/session` fails closed without it. */
  readonly authToken: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveLaunch: ConsoleRunnerCoreOptions["resolveLaunch"];
};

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
  const ptys = new ConsoleRunnerPtyRegistry();
  const hostLabel = options.hostLabel?.trim() || `runner@${hostname()}`;
  const authToken = options.authToken.trim();
  const env = options.env ?? process.env;
  const core = createConsoleRunnerCore({
    hostLabel,
    env,
    resolveLaunch: options.resolveLaunch,
    workspaceMode: "hosted",
    emit: () => undefined,
  });
  const sessions = core.sessions;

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
        const replies: SessionEnvelope[] = [];
        if (envelope.event.type === "session.close") {
          const live = sessions.get(envelope.sessionId);
          ptys.close(envelope.sessionId);
          await closeHostedBrowser(hostedBrowserRegistry(sessions), envelope.sessionId);
          await stopManagedDevServers({
            registry: managedDevServerRegistry(sessions),
            sessionId: envelope.sessionId,
          });
          if (live?.workspaceRoot) {
            await stopWorkspaceListenServers({ workspaceRoot: live.workspaceRoot });
          }
        }
        await core.handle(envelope, claims.orgId ?? "", (row) => {
          replies.push(row);
        });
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
