import { createHash } from "node:crypto";
import { createSocket as createUdpSocket } from "node:dgram";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { describe, expect, it } from "vitest";

import {
  BROWSER_UNAVAILABLE_MESSAGE,
  CHROMIUM_UNAVAILABLE_SKIP,
  HostedBrowserSession,
  resolveHostedChromiumPath,
} from "./hosted-browser.js";
import { createPreviewLoopbackProxy, parseProxyAuthority } from "./preview-proxy.js";

const chromiumBinary = await resolveHostedChromiumPath(process.env);

function skipWithoutChromium(ctx: { skip: (note?: string) => void }): void {
  if (chromiumBinary) return;
  ctx.skip(CHROMIUM_UNAVAILABLE_SKIP);
}

function findNonLoopbackIpv4(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && entry.address !== "127.0.0.1") {
        return entry.address;
      }
    }
  }
  return null;
}

/** Minimal RFC 6455 text frame helper for test WebSocket servers. */
function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

/** Attach a RFC 6455 WebSocket upgrade handler that greets the client and stays open until closed. */
function attachTestWebSocketServer(
  server: Server,
  options: {
    readonly greeting: string;
    readonly onUpgrade?: (req: IncomingMessage) => void;
    readonly onClose?: () => void;
  }
): Set<Socket> {
  const openSockets = new Set<Socket>();
  server.on("upgrade", (req, socket: Socket) => {
    options.onUpgrade?.(req);
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );
    openSockets.add(socket);
    socket.resume();
    socket.once("end", () => {
      socket.destroy();
    });
    socket.once("close", () => {
      openSockets.delete(socket);
      options.onClose?.();
    });
    socket.on("error", () => {
      openSockets.delete(socket);
    });
    socket.write(encodeWsTextFrame(options.greeting));
  });
  return openSockets;
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  return addr.port;
}

async function closeServer(server: Server, sockets?: Set<Socket>): Promise<void> {
  if (sockets) {
    for (const sock of [...sockets]) {
      sock.destroy();
    }
    sockets.clear();
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function sendProxyConnect(
  proxyPort: number,
  authority: string
): Promise<{ readonly statusLine: string; readonly socket: Socket }> {
  return await new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port: proxyPort });
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`CONNECT ${authority} timed out`));
    }, 5_000);
    socket.once("connect", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const str = buf.toString("latin1");
      const headerEnd = str.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      clearTimeout(timer);
      socket.off("data", onData);
      const statusLine = str.slice(0, str.indexOf("\r\n"));
      resolve({ statusLine, socket });
    };
    socket.on("data", onData);
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function sendProxyHttp(
  proxyPort: number,
  targetUrl: string
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        headers: { host: new URL(targetUrl).host },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("T42d per-preview local loopback proxy & real Chromium cross-protocol isolation", () => {
  it("parses CONNECT and Host authorities for IPv4, localhost, and IPv6 loopback", () => {
    expect(parseProxyAuthority("127.0.0.1:3000")).toEqual({ host: "127.0.0.1", port: 3000 });
    expect(parseProxyAuthority("localhost:5173")).toEqual({ host: "localhost", port: 5173 });
    expect(parseProxyAuthority("[::1]:8080")).toEqual({ host: "::1", port: 8080 });
    expect(parseProxyAuthority("example.com:443")).toEqual({ host: "example.com", port: 443 });
    expect(parseProxyAuthority("127.0.0.1:99999")).toBeNull();
    expect(parseProxyAuthority("127.0.0.1:abc")).toBeNull();
    expect(parseProxyAuthority("bad host:3000")).toBeNull();
  });

  it("enforces allowedLoopbackPorts for HTTP, CONNECT, and Upgrade while returning 403 for non-loopback and unlisted ports", async () => {
    const allowedServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("allowed-http");
    });
    const unlistedServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("unlisted-http");
    });
    const allowedSockets = attachTestWebSocketServer(allowedServer, { greeting: "ws-allowed" });
    let unlistedHits = 0;
    const unlistedSockets = attachTestWebSocketServer(unlistedServer, {
      greeting: "ws-unlisted",
      onUpgrade: () => {
        unlistedHits += 1;
      },
    });
    unlistedServer.on("request", () => {
      unlistedHits += 1;
    });

    const allowedPort = await listenLoopback(allowedServer);
    const unlistedPort = await listenLoopback(unlistedServer);
    const liveAllowed = new Set<number>([allowedPort]);
    const proxy = await createPreviewLoopbackProxy({
      getAllowedPorts: () => liveAllowed,
    });

    try {
      // Allowed HTTP succeeds
      const okHttp = await sendProxyHttp(proxy.port, `http://127.0.0.1:${allowedPort}/`);
      expect(okHttp).toEqual({ statusCode: 200, body: "allowed-http" });

      // Unlisted loopback HTTP -> 403
      const blockedHttp = await sendProxyHttp(proxy.port, `http://127.0.0.1:${unlistedPort}/`);
      expect(blockedHttp.statusCode).toBe(403);

      // Non-loopback HTTP -> 403
      const externalHttp = await sendProxyHttp(proxy.port, "http://1.1.1.1:80/");
      expect(externalHttp.statusCode).toBe(403);
      const metadataHttp = await sendProxyHttp(proxy.port, "http://169.254.169.254/latest/");
      expect(metadataHttp.statusCode).toBe(403);

      // Proxy self-recursion -> 403
      const selfHttp = await sendProxyHttp(proxy.port, `http://127.0.0.1:${proxy.port}/`);
      expect(selfHttp.statusCode).toBe(403);

      // CONNECT to allowed port -> 200
      const okConnect = await sendProxyConnect(proxy.port, `127.0.0.1:${allowedPort}`);
      expect(okConnect.statusLine).toContain("200");
      okConnect.socket.destroy();

      // CONNECT to unlisted local port -> 403
      const blockedConnect = await sendProxyConnect(proxy.port, `127.0.0.1:${unlistedPort}`);
      expect(blockedConnect.statusLine).toContain("403");
      blockedConnect.socket.destroy();

      // CONNECT to non-loopback host -> 403
      const externalConnect = await sendProxyConnect(proxy.port, "example.com:443");
      expect(externalConnect.statusLine).toContain("403");
      externalConnect.socket.destroy();

      expect(unlistedHits).toBe(0);
    } finally {
      await proxy.close();
      await closeServer(allowedServer, allowedSockets);
      await closeServer(unlistedServer, unlistedSockets);
    }
  });

  it("fails closed without launching Chromium if the local preview proxy fails to start", async () => {
    const session = new HostedBrowserSession("proxy-fail-closed");
    try {
      const status = await session.start({
        env: process.env,
        allowedLoopbackPorts: [3000],
        createProxy: async () => {
          throw new Error("EADDRINUSE simulated proxy bind failure");
        },
      });
      expect(status.available).toBe(false);
      expect(status.reason).toBe(BROWSER_UNAVAILABLE_MESSAGE);
      expect(session.running).toBe(false);
      expect(session.proxyPort).toBeNull();
    } finally {
      await session.close();
    }
  });

  it("in real Chromium: allows WebSocket to allowed port and blocks WebSocket to unlisted local port across main page, popup, and Web Worker", async (ctx) => {
    skipWithoutChromium(ctx);

    let unlistedConnections = 0;
    const unlistedServer = createServer((_req, res) => {
      unlistedConnections += 1;
      res.writeHead(200);
      res.end("secret-local-service");
    });
    const unlistedSockets = attachTestWebSocketServer(unlistedServer, {
      greeting: "secret-ws",
      onUpgrade: () => {
        unlistedConnections += 1;
      },
    });
    const unlistedPort = await listenLoopback(unlistedServer);

    const reports = new Map<string, { allowed: string; unlisted: string }>();
    let allowedPort = 0;

    const allowedServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${allowedPort}`);
      if (url.pathname === "/report") {
        const ctxName = url.searchParams.get("ctx") ?? "unknown";
        reports.set(ctxName, {
          allowed: url.searchParams.get("allowed") ?? "",
          unlisted: url.searchParams.get("unlisted") ?? "",
        });
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/worker.js") {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end(`
          function probe(port) {
            return new Promise((resolve) => {
              let done = false;
              const finish = (v) => { if (!done) { done = true; resolve(v); } };
              const timer = setTimeout(() => finish("timeout"), 5000);
              const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws");
              ws.onmessage = (e) => { clearTimeout(timer); ws.close(); finish("ok:" + e.data); };
              ws.onerror = () => { clearTimeout(timer); finish("error"); };
              ws.onclose = () => { clearTimeout(timer); finish("closed"); };
            });
          }
          Promise.all([probe(${allowedPort}), probe(${unlistedPort})]).then(([a, u]) => {
            postMessage({ allowed: a, unlisted: u });
          });
        `);
        return;
      }
      if (url.pathname === "/popup") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body>popup<script>
          function probe(port) {
            return new Promise((resolve) => {
              let done = false;
              const finish = (v) => { if (!done) { done = true; resolve(v); } };
              const timer = setTimeout(() => finish("timeout"), 5000);
              const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws");
              ws.onmessage = (e) => { clearTimeout(timer); ws.close(); finish("ok:" + e.data); };
              ws.onerror = () => { clearTimeout(timer); finish("error"); };
              ws.onclose = () => { clearTimeout(timer); finish("closed"); };
            });
          }
          Promise.all([probe(${allowedPort}), probe(${unlistedPort})]).then(([a, u]) => {
            fetch("/report?ctx=popup&allowed=" + encodeURIComponent(a) + "&unlisted=" + encodeURIComponent(u));
          });
        </script></body></html>`);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body style="margin:0"><button id="open-popup" style="width:200px;height:120px" onclick="window.open('http://127.0.0.1:${allowedPort}/popup','p')">open</button><script>
        function probe(port) {
          return new Promise((resolve) => {
            let done = false;
            const finish = (v) => { if (!done) { done = true; resolve(v); } };
            const timer = setTimeout(() => finish("timeout"), 5000);
            const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws");
            ws.onmessage = (e) => { clearTimeout(timer); ws.close(); finish("ok:" + e.data); };
            ws.onerror = () => { clearTimeout(timer); finish("error"); };
            ws.onclose = () => { clearTimeout(timer); finish("closed"); };
          });
        }
        Promise.all([probe(${allowedPort}), probe(${unlistedPort})]).then(([a, u]) => {
          fetch("/report?ctx=main&allowed=" + encodeURIComponent(a) + "&unlisted=" + encodeURIComponent(u));
        });
        const w = new Worker("/worker.js");
        w.onmessage = (e) => {
          fetch("/report?ctx=worker&allowed=" + encodeURIComponent(e.data.allowed) + "&unlisted=" + encodeURIComponent(e.data.unlisted));
        };
      </script></body></html>`);
    });
    const allowedSockets = attachTestWebSocketServer(allowedServer, { greeting: "hmr-ready" });
    allowedPort = await listenLoopback(allowedServer);

    const session = new HostedBrowserSession("real-chromium-ws-isolation");
    let proxyPortDuringRun: number | null = null;
    try {
      const status = await session.start({
        env: process.env,
        allowedLoopbackPorts: [allowedPort],
      });
      expect(status.available).toBe(true);
      proxyPortDuringRun = session.proxyPort;
      expect(proxyPortDuringRun).toBeGreaterThan(0);

      await session.navigate(`http://127.0.0.1:${allowedPort}/`);
      // User-gesture click opens the popup without hitting Chromium's popup blocker.
      await session.input({ kind: "click", x: 60, y: 60, frameWidth: 1280, frameHeight: 800 });

      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && reports.size < 3) {
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(reports.get("main")).toEqual({ allowed: "ok:hmr-ready", unlisted: "error" });
      expect(reports.get("popup")).toEqual({ allowed: "ok:hmr-ready", unlisted: "error" });
      expect(reports.get("worker")).toEqual({ allowed: "ok:hmr-ready", unlisted: "error" });
      expect(unlistedConnections).toBe(0);
    } finally {
      await session.close();
      await closeServer(allowedServer, allowedSockets);
      await closeServer(unlistedServer, unlistedSockets);
    }

    // Verify the local proxy closed cleanly when the preview browser closed.
    expect(proxyPortDuringRun).not.toBeNull();
    await expect(
      new Promise<void>((resolve, reject) => {
        const sock = netConnect({ host: "127.0.0.1", port: proxyPortDuringRun! });
        sock.once("connect", () => {
          sock.destroy();
          resolve();
        });
        sock.once("error", reject);
      })
    ).rejects.toThrow();
  }, 45_000);

  it("in real Chromium: WebRTC STUN sends ZERO UDP packets to a non-localhost address from main page and popup", async (ctx) => {
    skipWithoutChromium(ctx);

    const lanIp = findNonLoopbackIpv4();
    if (!lanIp) {
      ctx.skip("No non-loopback IPv4 interface available in test environment.");
      return;
    }

    let udpPacketsReceived = 0;
    const udpSocket = createUdpSocket("udp4");
    await new Promise<void>((resolve, reject) => {
      udpSocket.once("error", reject);
      udpSocket.bind(0, lanIp, () => {
        udpSocket.off("error", reject);
        resolve();
      });
    });
    udpSocket.on("message", () => {
      udpPacketsReceived += 1;
    });
    const udpPort = udpSocket.address().port;

    const webrtcReports = new Map<string, { state: string; candidates: string[] }>();
    let allowedPort = 0;

    const webrtcProbeScript = (ctxName: string) => `
      (async () => {
        const candidates = [];
        const pc = new RTCPeerConnection({
          iceServers: [{ urls: "stun:${lanIp}:${udpPort}" }]
        });
        pc.createDataChannel("stun-probe");
        const done = new Promise((resolve) => {
          const timer = setTimeout(() => resolve("timer"), 3000);
          pc.onicecandidate = (e) => {
            if (e.candidate && e.candidate.candidate) {
              candidates.push(e.candidate.candidate);
            } else if (!e.candidate) {
              clearTimeout(timer);
              resolve("complete");
            }
          };
          pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === "complete") {
              clearTimeout(timer);
              resolve("complete");
            }
          };
        });
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const state = await done;
        pc.close();
        await fetch("/webrtc-report?ctx=${ctxName}", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state, candidates })
        });
      })();
    `;

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${allowedPort}`);
      if (url.pathname === "/webrtc-report" && req.method === "POST") {
        const ctxName = url.searchParams.get("ctx") ?? "unknown";
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              state: string;
              candidates: string[];
            };
            webrtcReports.set(ctxName, parsed);
          } catch {
            // ignore malformed
          }
          res.writeHead(204);
          res.end();
        });
        return;
      }
      if (url.pathname === "/popup") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html><html><body>popup<script>${webrtcProbeScript("popup")}</script></body></html>`
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body style="margin:0"><button id="open-popup" style="width:200px;height:120px" onclick="window.open('http://127.0.0.1:${allowedPort}/popup','p')">open</button><script>${webrtcProbeScript("main")}</script></body></html>`
      );
    });
    allowedPort = await listenLoopback(server);

    const session = new HostedBrowserSession("real-chromium-webrtc-zero-udp");
    try {
      const status = await session.start({
        env: process.env,
        allowedLoopbackPorts: [allowedPort],
      });
      expect(status.available).toBe(true);

      await session.navigate(`http://127.0.0.1:${allowedPort}/`);
      await session.input({ kind: "click", x: 60, y: 60, frameWidth: 1280, frameHeight: 800 });

      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && webrtcReports.size < 2) {
        await new Promise((r) => setTimeout(r, 100));
      }

      // Brief grace period to catch any delayed STUN retransmit packets.
      await new Promise((r) => setTimeout(r, 400));

      expect(webrtcReports.has("main")).toBe(true);
      expect(webrtcReports.has("popup")).toBe(true);
      // Zero UDP STUN packets sent to the non-localhost UDP socket!
      expect(udpPacketsReceived).toBe(0);
      for (const ctxName of ["main", "popup"]) {
        const report = webrtcReports.get(ctxName)!;
        for (const cand of report.candidates) {
          expect(cand).not.toContain("typ srflx");
          expect(cand).not.toContain(lanIp);
        }
      }
    } finally {
      await session.close();
      await closeServer(server);
      await new Promise<void>((resolve) => udpSocket.close(() => resolve()));
    }
  }, 45_000);

  it("in real Chromium: removing a port via setAllowedLoopbackPorts immediately terminates an already-open WebSocket connection to that port", async (ctx) => {
    skipWithoutChromium(ctx);

    let wsServerClosed = false;
    const secondaryServer = createServer((_req, res) => {
      res.writeHead(200);
      res.end("secondary");
    });
    const secondarySockets = attachTestWebSocketServer(secondaryServer, {
      greeting: "secondary-open",
      onClose: () => {
        wsServerClosed = true;
      },
    });
    const secondaryPort = await listenLoopback(secondaryServer);

    const events: string[] = [];
    let primaryPort = 0;
    const primaryServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${primaryPort}`);
      if (url.pathname === "/event") {
        events.push(url.searchParams.get("name") ?? "");
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body>primary<script>
        const ws = new WebSocket("ws://127.0.0.1:${secondaryPort}/ws");
        ws.onmessage = (e) => {
          fetch("/event?name=" + encodeURIComponent("msg:" + e.data));
        };
        ws.onclose = () => {
          fetch("/event?name=ws-closed");
        };
      </script></body></html>`);
    });
    primaryPort = await listenLoopback(primaryServer);

    const session = new HostedBrowserSession("real-chromium-port-removal-close");
    try {
      const status = await session.start({
        env: process.env,
        allowedLoopbackPorts: [primaryPort, secondaryPort],
      });
      expect(status.available).toBe(true);

      await session.navigate(`http://127.0.0.1:${primaryPort}/`);

      // Wait for WebSocket to secondaryPort to open and deliver its greeting.
      const openDeadline = Date.now() + 10_000;
      while (Date.now() < openDeadline && !events.includes("msg:secondary-open")) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(events).toContain("msg:secondary-open");
      expect(events).not.toContain("ws-closed");
      expect(wsServerClosed).toBe(false);

      // Remove secondaryPort from allowedLoopbackPorts -> must immediately close the open WS!
      session.setAllowedLoopbackPorts([primaryPort]);

      const closeDeadline = Date.now() + 5_000;
      while (Date.now() < closeDeadline && (!events.includes("ws-closed") || !wsServerClosed)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(events).toContain("ws-closed");
      expect(wsServerClosed).toBe(true);
    } finally {
      await session.close();
      await closeServer(primaryServer);
      await closeServer(secondaryServer, secondarySockets);
    }
  }, 45_000);
});
