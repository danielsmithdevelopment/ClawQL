/**
 * Authenticated HTTP surface for the runner-hosted browser.
 * The console stays a view: it streams frames and forwards input.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import { discoverSessionListenPorts } from "./port-discovery.js";
import {
  BROWSER_NAVIGATION_REFUSED,
  BROWSER_UNAVAILABLE_MESSAGE,
  closeHostedBrowser,
  confineHostedBrowserUrl,
  getOrStartHostedBrowser,
  hostedBrowserPort,
  hostedBrowserRegistry,
  type HostedBrowserInput,
} from "./hosted-browser.js";

export type HostedBrowserHttpContext = {
  readonly owner: object;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly workspaceRoot: string | null;
  readonly excludePorts?: readonly number[];
};

type BrowserBody = {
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
};

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function handleHostedBrowserHttp(input: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly body: BrowserBody | null;
  readonly ctx: HostedBrowserHttpContext;
}): Promise<void> {
  const { res, url, ctx } = input;
  const registry = hostedBrowserRegistry(ctx.owner);
  const action =
    input.body?.action ??
    (url.pathname.endsWith("/frame")
      ? "frame"
      : url.pathname.endsWith("/ports")
        ? "ports"
        : url.pathname.endsWith("/status")
          ? "status"
          : "");

  if (action === "ports") {
    const workspaceRoot = ctx.workspaceRoot;
    const ports = await discoverSessionListenPorts({
      workspaceRoot,
      excludePorts: ctx.excludePorts,
    });
    const existing = registry.get(ctx.sessionId);
    if (existing?.running) {
      existing.setAllowedLoopbackPorts(ports.map((row) => row.port));
    }
    writeJson(res, 200, { ports, source: "runner" });
    return;
  }

  if (action === "close") {
    await closeHostedBrowser(registry, ctx.sessionId);
    writeJson(res, 200, { ok: true, running: false });
    return;
  }

  const session = await getOrStartHostedBrowser(registry, ctx.sessionId, ctx.env);
  const status = session.status();
  if (!status.available || !status.running) {
    writeJson(res, 503, {
      error: "browser_unavailable",
      message: BROWSER_UNAVAILABLE_MESSAGE,
      status,
    });
    return;
  }

  if (action === "status" || action === "start") {
    const discovered = await discoverSessionListenPorts({
      workspaceRoot: ctx.workspaceRoot,
      excludePorts: ctx.excludePorts,
    });
    session.setAllowedLoopbackPorts(discovered.map((row) => row.port));
    writeJson(res, 200, { status: session.status() });
    return;
  }

  if (action === "frame") {
    try {
      await session.assertLoopbackLocation();
    } catch {
      writeJson(res, 400, {
        error: "navigation_refused",
        message: BROWSER_NAVIGATION_REFUSED,
      });
      return;
    }
    const frame = await session.frame();
    res.writeHead(200, {
      "content-type": frame.mimeType,
      "cache-control": "no-store",
      "x-clawql-browser-url": frame.url ?? "",
      "x-clawql-browser-width": String(frame.width),
      "x-clawql-browser-height": String(frame.height),
    });
    res.end(frame.bytes);
    return;
  }

  if (action === "navigate") {
    const workspaceRoot = ctx.workspaceRoot?.trim() || "";
    if (!workspaceRoot) {
      writeJson(res, 400, {
        error: "workspace_required",
        message: BROWSER_NAVIGATION_REFUSED,
      });
      return;
    }
    let confined: URL;
    try {
      if (typeof input.body?.url === "string" && input.body.url.trim()) {
        confined = confineHostedBrowserUrl(input.body.url.trim());
      } else if (typeof input.body?.port === "number") {
        confined = confineHostedBrowserUrl(`http://127.0.0.1:${input.body.port}/`);
      } else {
        writeJson(res, 400, { error: "url_or_port_required" });
        return;
      }
    } catch {
      writeJson(res, 400, {
        error: "navigation_refused",
        message: BROWSER_NAVIGATION_REFUSED,
      });
      return;
    }
    if (typeof input.body?.port === "number" && hostedBrowserPort(confined) !== input.body.port) {
      writeJson(res, 400, {
        error: "navigation_refused",
        message: BROWSER_NAVIGATION_REFUSED,
      });
      return;
    }
    const ports = await discoverSessionListenPorts({
      workspaceRoot,
      excludePorts: ctx.excludePorts,
    });
    session.setAllowedLoopbackPorts(ports.map((row) => row.port));
    if (!ports.some((row) => row.port === hostedBrowserPort(confined))) {
      writeJson(res, 400, {
        error: "port_not_discovered",
        message: "Open a discovered server from the list. The browser does not guess ports.",
      });
      return;
    }
    try {
      const next = await session.navigate(confined.toString());
      writeJson(res, 200, { status: next });
    } catch {
      writeJson(res, 400, {
        error: "navigation_refused",
        message: BROWSER_NAVIGATION_REFUSED,
      });
    }
    return;
  }

  if (action === "input") {
    if (!input.body?.input) {
      writeJson(res, 400, { error: "input_required" });
      return;
    }
    await session.input(input.body.input);
    try {
      await session.assertLoopbackLocation();
    } catch {
      writeJson(res, 400, {
        error: "navigation_refused",
        message: BROWSER_NAVIGATION_REFUSED,
      });
      return;
    }
    writeJson(res, 200, { ok: true, status: session.status() });
    return;
  }

  if (action === "capture") {
    const x = Number(input.body?.x);
    const y = Number(input.body?.y);
    const frameWidth = Number(input.body?.frameWidth) || 1280;
    const frameHeight = Number(input.body?.frameHeight) || 800;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      writeJson(res, 400, { error: "coordinates_required" });
      return;
    }
    try {
      await session.assertLoopbackLocation();
    } catch {
      writeJson(res, 400, {
        error: "navigation_refused",
        message: BROWSER_NAVIGATION_REFUSED,
      });
      return;
    }
    const capture = await session.captureAt({ x, y, frameWidth, frameHeight });
    writeJson(res, 200, { capture });
    return;
  }

  writeJson(res, 400, { error: "unknown_browser_action" });
}

export async function stopWorkspaceListenServers(input: {
  readonly workspaceRoot: string;
  readonly excludePids?: readonly number[];
}): Promise<readonly number[]> {
  const ports = await discoverSessionListenPorts({ workspaceRoot: input.workspaceRoot });
  const exclude = new Set(input.excludePids ?? [process.pid]);
  const stopped: number[] = [];
  for (const row of ports) {
    if (!row.pid || exclude.has(row.pid)) continue;
    try {
      process.kill(row.pid, "SIGTERM");
      stopped.push(row.pid);
    } catch {
      // Already gone.
    }
  }
  return stopped;
}
