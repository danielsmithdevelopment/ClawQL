/**
 * Authenticated HTTP surface for runner-owned managed dev servers.
 * The console journals the start. This host owns the process.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  DEV_SERVER_COMMAND_REQUIRED,
  DEV_SERVER_UNAVAILABLE,
  DEV_SERVER_URL_REFUSED,
  DEV_SERVER_WORKSPACE_REQUIRED,
  managedDevServerRegistry,
  readManagedDevServerStatus,
  startManagedDevServer,
  stopManagedDevServers,
} from "./dev-server.js";

export type DevServerHttpContext = {
  readonly owner: object;
  readonly orgId: string;
  readonly sessionId: string;
  readonly workspaceRoot: string | null;
};

type DevServerBody = {
  action?: string;
  sessionId?: string;
  workspaceRoot?: string;
  command?: string;
  url?: string;
};

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function errorCode(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return fallback;
}

export async function handleManagedDevServerHttp(input: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly body: DevServerBody | null;
  readonly ctx: DevServerHttpContext;
}): Promise<void> {
  const { res, ctx } = input;
  const registry = managedDevServerRegistry(ctx.owner);
  const action = input.body?.action?.trim() || "status";
  // The HTTP host derives this path. A body workspaceRoot is not a cwd.
  const workspaceRoot = ctx.workspaceRoot?.trim() || "";

  if (typeof input.body?.url === "string" && input.body.url.trim()) {
    writeJson(res, 400, {
      error: DEV_SERVER_URL_REFUSED,
      message: "A typed URL does not start a managed dev server.",
    });
    return;
  }

  if (action === "status") {
    const status = await readManagedDevServerStatus({
      registry,
      sessionId: ctx.sessionId,
      workspaceRoot: workspaceRoot || null,
    });
    writeJson(res, 200, { ...status, source: "runner" });
    return;
  }

  if (action === "stop" || action === "settle") {
    const stopped = await stopManagedDevServers({ registry, sessionId: ctx.sessionId });
    writeJson(res, 200, { ok: true, running: false, ...stopped, source: "runner" });
    return;
  }

  if (action === "start") {
    const command = typeof input.body?.command === "string" ? input.body.command : "";
    if (!workspaceRoot) {
      writeJson(res, 400, {
        error: DEV_SERVER_WORKSPACE_REQUIRED,
        message: "A session workspace is required.",
      });
      return;
    }
    try {
      const started = await startManagedDevServer({
        registry,
        orgId: ctx.orgId,
        sessionId: ctx.sessionId,
        workspaceRoot,
        command,
      });
      writeJson(res, 200, {
        ok: true,
        running: true,
        pid: started.record.pid,
        command: started.record.command,
        ports: started.ports,
        source: "runner",
      });
    } catch (error) {
      const code = errorCode(error, DEV_SERVER_UNAVAILABLE);
      const status =
        code === DEV_SERVER_COMMAND_REQUIRED ||
        code === DEV_SERVER_URL_REFUSED ||
        code === DEV_SERVER_WORKSPACE_REQUIRED
          ? 400
          : 503;
      writeJson(res, status, {
        error: code,
        message: error instanceof Error ? error.message : "The runner could not start the server.",
      });
    }
    return;
  }

  writeJson(res, 400, { error: "unknown_dev_server_action" });
}
