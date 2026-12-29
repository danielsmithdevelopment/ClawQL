/**
 * Per-preview local HTTP + CONNECT + WebSocket loopback proxy (T42d).
 *
 * Primary cross-protocol egress control for the preview browser:
 * - Binds strictly to `127.0.0.1:0`.
 * - Chromium runs with `--proxy-server=http://127.0.0.1:<port>`,
 *   `--proxy-bypass-list=<-loopback>`, and
 *   `--webrtc-ip-handling-policy=disable_non_proxied_udp` /
 *   `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`.
 * - Forwards ONLY to loopback (`127.0.0.1` / `localhost` / `::1`) on a port in
 *   the session's live `allowedLoopbackPorts` set — covering regular HTTP,
 *   `Upgrade: websocket`, and `CONNECT` tunnels across main page, subframes,
 *   popups, and Web/Service Workers.
 * - Rejects every non-loopback host and every unlisted local port with `403 Forbidden`.
 * - Tracks all active proxied sockets by target port so removing a port immediately
 *   destroys open TCP/WebSocket connections to that port.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, type Socket } from "node:net";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type PreviewLoopbackProxy = {
  readonly port: number;
  readonly url: string;
  /** Destroy all active client and upstream sockets targeting any port no longer allowed. */
  pruneDisallowedConnections(): number;
  /** Destroy all active sockets and close the listening server. */
  close(): Promise<void>;
};

export type PreviewLoopbackProxyOptions = {
  /**
   * Returns the live set of allowed loopback ports for this preview session,
   * or `null` when any loopback port is permitted (legacy self-hosted mode).
   */
  readonly getAllowedPorts: () => ReadonlySet<number> | null;
  /**
   * Returns loopback ports that are ALWAYS denied (e.g., Chromium's own
   * DevTools debugging port), even when `getAllowedPorts()` returns `null`.
   */
  readonly getExcludedPorts?: () => ReadonlySet<number> | null;
};

/** Parse `host:port` from HTTP `CONNECT` authority or `Host` header. */
export function parseProxyAuthority(
  authority: string,
  defaultPort?: number
): { readonly host: string; readonly port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let host: string;
  let portText = "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) return null;
    host = trimmed.slice(1, closeIdx).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.startsWith(":")) {
      portText = rest.slice(1);
    } else if (rest.length > 0) {
      return null;
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx >= 0) {
      host = trimmed.slice(0, colonIdx).toLowerCase();
      portText = trimmed.slice(colonIdx + 1);
    } else {
      host = trimmed.toLowerCase();
    }
  }
  if (!host) return null;
  const port = portText ? Number.parseInt(portText, 10) : (defaultPort ?? Number.NaN);
  if (portText && !/^\d+$/.test(portText)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function resolveLoopbackConnectHost(host: string): "127.0.0.1" | "::1" {
  const lower = host.toLowerCase();
  return lower === "::1" || lower === "[::1]" ? "::1" : "127.0.0.1";
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Extract the raw authority host before WHATWG `new URL()` normalizes octal
 * (`0177.0.0.1`), hex (`0x7f000001`), integer (`2130706433`), or short (`127.1`) IPv4.
 */
function rawAuthorityHost(rawUrl: string): string | null {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) return null;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const slashIdx = afterScheme.search(/[/?#]/);
  const authority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
  if (!authority || authority.includes("@")) return null;
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return null;
    return authority.slice(1, closeIdx).toLowerCase();
  }
  const colonIdx = authority.lastIndexOf(":");
  return (colonIdx >= 0 ? authority.slice(0, colonIdx) : authority).toLowerCase();
}

function parseHttpTarget(
  req: IncomingMessage
): { readonly host: string; readonly port: number; readonly path: string } | null {
  const rawUrl = req.url?.trim() ?? "";
  if (!rawUrl) return null;
  if (/^https?:\/\//i.test(rawUrl)) {
    const rawHost = rawAuthorityHost(rawUrl);
    if (!rawHost || !isLoopbackHost(rawHost)) {
      return null;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" || parsed.username || parsed.password) {
      return null;
    }
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      host: parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase(),
      port,
      path: `${parsed.pathname || "/"}${parsed.search}`,
    };
  }
  const hostHeader = typeof req.headers.host === "string" ? req.headers.host : "";
  const parsedAuth = parseProxyAuthority(hostHeader, 80);
  if (!parsedAuth) return null;
  return {
    host: parsedAuth.host,
    port: parsedAuth.port,
    path: rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`,
  };
}

function filteredForwardHeaders(
  headers: IncomingMessage["headers"]
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
    out[key] = value;
  }
  return out;
}

function rejectRawSocket(socket: Socket, statusLine = "403 Forbidden"): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
      socket.destroy();
    });
  } else {
    socket.destroy();
  }
}

export async function createPreviewLoopbackProxy(
  options: PreviewLoopbackProxyOptions
): Promise<PreviewLoopbackProxy> {
  const activeSocketsByPort = new Map<number, Set<Socket>>();
  const allServerSockets = new Set<Socket>();
  let proxyPort = 0;

  const isTargetAllowed = (host: string, port: number): boolean => {
    if (!isLoopbackHost(host)) return false;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (proxyPort > 0 && port === proxyPort) return false;
    const excluded = options.getExcludedPorts?.();
    if (excluded?.has(port)) return false;
    const allowed = options.getAllowedPorts();
    if (allowed === null) return true;
    return allowed.has(port);
  };

  const trackPortSocket = (port: number, socket: Socket): void => {
    let bucket = activeSocketsByPort.get(port);
    if (!bucket) {
      bucket = new Set();
      activeSocketsByPort.set(port, bucket);
    }
    bucket.add(socket);
    const untrack = () => {
      const current = activeSocketsByPort.get(port);
      if (current) {
        current.delete(socket);
        if (current.size === 0) activeSocketsByPort.delete(port);
      }
    };
    socket.once("close", untrack);
    socket.once("error", untrack);
  };

  const server: Server = createServer((req, res) => {
    const target = parseHttpTarget(req);
    if (!target || !isTargetAllowed(target.host, target.port)) {
      res.writeHead(403, { "content-type": "text/plain", connection: "close" });
      res.end("Forbidden by preview loopback proxy.");
      return;
    }

    const clientSock = req.socket;
    trackPortSocket(target.port, clientSock);

    const upstream = httpRequest(
      {
        host: resolveLoopbackConnectHost(target.host),
        port: target.port,
        method: req.method,
        path: target.path,
        headers: filteredForwardHeaders(req.headers),
        agent: false,
      },
      (upstreamRes) => {
        if (upstreamRes.socket) {
          trackPortSocket(target.port, upstreamRes.socket);
        }
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );

    upstream.on("socket", (sock) => {
      trackPortSocket(target.port, sock);
    });

    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain", connection: "close" });
        res.end("Bad gateway.");
      } else {
        res.destroy();
      }
    });

    req.on("aborted", () => {
      upstream.destroy();
    });

    req.pipe(upstream);
  });

  server.on("connection", (socket) => {
    allServerSockets.add(socket);
    socket.once("close", () => allServerSockets.delete(socket));
  });

  // Tunnel handler for `CONNECT host:port` (WebSocket ws://, wss://, https://).
  server.on("connect", (req, clientSocket: Socket, head) => {
    const parsed = parseProxyAuthority(req.url ?? "");
    if (!parsed || !isTargetAllowed(parsed.host, parsed.port)) {
      rejectRawSocket(clientSocket, "403 Forbidden");
      return;
    }

    trackPortSocket(parsed.port, clientSocket);
    const upstream = netConnect({
      host: resolveLoopbackConnectHost(parsed.host),
      port: parsed.port,
    });
    trackPortSocket(parsed.port, upstream);

    let established = false;
    upstream.once("connect", () => {
      // Re-check port allowlist after async TCP connect in case ports changed mid-handshake.
      if (!isTargetAllowed(parsed.host, parsed.port)) {
        upstream.destroy();
        rejectRawSocket(clientSocket, "403 Forbidden");
        return;
      }
      established = true;
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on("error", () => {
      if (!established) {
        rejectRawSocket(clientSocket, "502 Bad Gateway");
      } else {
        clientSocket.destroy();
      }
    });

    clientSocket.on("error", () => {
      upstream.destroy();
    });

    clientSocket.on("close", () => {
      upstream.destroy();
    });

    upstream.on("close", () => {
      clientSocket.destroy();
    });
  });

  // Direct HTTP Upgrade handler (`GET http://127.0.0.1:port/ws` with `Upgrade: websocket`).
  server.on("upgrade", (req, clientSocket: Socket, head) => {
    const target = parseHttpTarget(req);
    if (!target || !isTargetAllowed(target.host, target.port)) {
      rejectRawSocket(clientSocket, "403 Forbidden");
      return;
    }

    trackPortSocket(target.port, clientSocket);
    const upstream = netConnect({
      host: resolveLoopbackConnectHost(target.host),
      port: target.port,
    });
    trackPortSocket(target.port, upstream);

    let established = false;
    upstream.once("connect", () => {
      if (!isTargetAllowed(target.host, target.port)) {
        upstream.destroy();
        rejectRawSocket(clientSocket, "403 Forbidden");
        return;
      }
      established = true;
      const headerLines: string[] = [`${req.method ?? "GET"} ${target.path} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1] ?? "";
        if (!name) continue;
        const lower = name.toLowerCase();
        if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
        headerLines.push(`${name}: ${value}`);
      }
      upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on("error", () => {
      if (!established) {
        rejectRawSocket(clientSocket, "502 Bad Gateway");
      } else {
        clientSocket.destroy();
      }
    });

    clientSocket.on("error", () => {
      upstream.destroy();
    });

    clientSocket.on("close", () => {
      upstream.destroy();
    });

    upstream.on("close", () => {
      clientSocket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const addr = server.address();
  if (!addr || typeof addr === "string" || !Number.isInteger(addr.port) || addr.port <= 0) {
    server.close();
    throw new Error("Could not bind preview loopback proxy on 127.0.0.1.");
  }
  proxyPort = addr.port;

  return {
    port: proxyPort,
    url: `http://127.0.0.1:${proxyPort}`,

    pruneDisallowedConnections(): number {
      let closed = 0;
      const allowed = options.getAllowedPorts();
      if (allowed === null) return 0;
      for (const [port, sockets] of activeSocketsByPort) {
        if (!allowed.has(port)) {
          for (const sock of [...sockets]) {
            sock.destroy();
            closed += 1;
          }
          activeSocketsByPort.delete(port);
        }
      }
      return closed;
    },

    async close(): Promise<void> {
      for (const sockets of activeSocketsByPort.values()) {
        for (const sock of [...sockets]) {
          sock.destroy();
        }
      }
      activeSocketsByPort.clear();
      for (const sock of [...allServerSockets]) {
        sock.destroy();
      }
      allServerSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
