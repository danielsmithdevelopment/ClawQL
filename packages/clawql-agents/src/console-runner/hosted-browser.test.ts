import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  BROWSER_UNAVAILABLE_MESSAGE,
  CHROMIUM_UNAVAILABLE_SKIP,
  HostedBrowserSession,
  hostedBrowserChildEnv,
  hostedBrowserRequestAllowed,
  hostedBrowserTargetNeedsFetch,
  resolveHostedChromiumPath,
} from "./hosted-browser.js";

const chromiumBinary = await resolveHostedChromiumPath(process.env);

function skipWithoutChromium(ctx: { skip: (note?: string) => void }): void {
  if (chromiumBinary) return;
  ctx.skip(CHROMIUM_UNAVAILABLE_SKIP);
}

/** Debug port of the hosted Chromium that currently has this page open. */
async function debugPortForPage(pageUrl: string): Promise<number> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      let command: string;
      try {
        command = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      } catch {
        continue;
      }
      if (!command.includes("clawql-hosted-browser-")) continue;
      const dirs = command
        .split("\0")
        .filter((part) => part.startsWith("--user-data-dir="))
        .map((part) => part.slice("--user-data-dir=".length));
      const dir =
        dirs.find((value) => value.includes("clawql-hosted-browser-")) ?? dirs.at(-1) ?? "";
      if (!dir) continue;
      let port: number;
      try {
        port = Number(readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]);
      } catch {
        continue;
      }
      if (!port) continue;
      try {
        const list = (await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: AbortSignal.timeout(2000),
        }).then((res) => res.json())) as Array<{
          url?: string;
        }>;
        if (list.some((row) => row.url === pageUrl)) return port;
      } catch {
        // A leftover profile can refuse the debug port; keep scanning.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("No hosted Chromium debug port for that page.");
}

/** Attach to the popup page and record why its later request failed. */
async function popupRequestFailures(
  debugPort: number,
  secretUrl: string,
  onArmed?: () => void
): Promise<string[]> {
  const deadline = Date.now() + 15_000;
  let popupWs = "";
  while (Date.now() < deadline && !popupWs) {
    const list = (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
      signal: AbortSignal.timeout(2000),
    }).then((res) => res.json())) as Array<{ url?: string; webSocketDebuggerUrl?: string }>;
    popupWs = list.find((row) => row.url?.includes("/popup"))?.webSocketDebuggerUrl ?? "";
    if (!popupWs) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!popupWs) throw new Error("The page did not open a popup.");
  const socket = new WebSocket(popupWs);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("popup debugger open timed out")), 10_000);
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("popup debugger open failed"));
      },
      { once: true }
    );
  });
  const failures: string[] = [];
  const requestUrls = new Map<string, string>();
  let nextId = 1;
  const pending = new Map<number, () => void>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      params?: { requestId?: string; request?: { url?: string }; errorText?: string };
    };
    if (typeof message.id === "number") {
      pending.get(message.id)?.();
      pending.delete(message.id);
      return;
    }
    if (message.method === "Network.requestWillBeSent" && message.params?.requestId) {
      requestUrls.set(message.params.requestId, message.params.request?.url ?? "");
    }
    if (message.method === "Network.loadingFailed") {
      const url = requestUrls.get(message.params?.requestId ?? "") ?? "";
      failures.push(`${url} ${message.params?.errorText ?? ""}`);
    }
  });
  await new Promise<void>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error("Network.enable timed out")), 10_000);
    pending.set(id, () => {
      clearTimeout(timer);
      resolve();
    });
    socket.send(JSON.stringify({ id, method: "Network.enable", params: {} }));
  });
  onArmed?.();
  const waitUntil = Date.now() + 15_000;
  while (Date.now() < waitUntil) {
    if (failures.some((row) => row.includes(secretUrl))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  socket.close();
  return failures;
}

/** Attach to a worker target and record why its later request failed. */
async function workerRequestFailures(
  debugPort: number,
  type: string,
  urlPart: string,
  secretUrl: string,
  onArmed?: () => void
): Promise<string[]> {
  const deadline = Date.now() + 15_000;
  let workerWs = "";
  while (Date.now() < deadline && !workerWs) {
    const list = (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
      signal: AbortSignal.timeout(2000),
    }).then((res) => res.json())) as Array<{
      type?: string;
      url?: string;
      webSocketDebuggerUrl?: string;
    }>;
    workerWs =
      list.find((row) => row.type === type && row.url?.includes(urlPart))?.webSocketDebuggerUrl ??
      "";
    if (!workerWs) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!workerWs) throw new Error(`The page did not start a ${type}.`);
  const socket = new WebSocket(workerWs);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${type} debugger open timed out`)), 10_000);
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error(`${type} debugger open failed`));
      },
      { once: true }
    );
  });
  const failures: string[] = [];
  const requestUrls = new Map<string, string>();
  let nextId = 1;
  const pending = new Map<number, () => void>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      params?: { requestId?: string; request?: { url?: string }; errorText?: string };
    };
    if (typeof message.id === "number") {
      pending.get(message.id)?.();
      pending.delete(message.id);
      return;
    }
    if (message.method === "Network.requestWillBeSent" && message.params?.requestId) {
      requestUrls.set(message.params.requestId, message.params.request?.url ?? "");
    }
    if (message.method === "Network.loadingFailed") {
      const url = requestUrls.get(message.params?.requestId ?? "") ?? "";
      failures.push(`${url} ${message.params?.errorText ?? ""}`);
    }
  });
  await new Promise<void>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${type} Network.enable timed out`)), 10_000);
    pending.set(id, () => {
      clearTimeout(timer);
      resolve();
    });
    socket.send(JSON.stringify({ id, method: "Network.enable", params: {} }));
  });
  onArmed?.();
  const waitUntil = Date.now() + 15_000;
  while (Date.now() < waitUntil) {
    if (failures.some((row) => row.includes(secretUrl))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  socket.close();
  return failures;
}

/**
 * A dedicated worker's own debugger socket accepts a connection and then
 * answers no CDP commands, including Network.enable. The page session can
 * attach that worker and read the failure code from there.
 */
async function dedicatedWorkerRequestFailures(
  debugPort: number,
  pageUrl: string,
  secretUrl: string,
  onArmed?: () => void
): Promise<string[]> {
  const list = (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
    signal: AbortSignal.timeout(2000),
  }).then((res) => res.json())) as Array<{ url?: string; webSocketDebuggerUrl?: string }>;
  const pageWs = list.find((row) => row.url === pageUrl)?.webSocketDebuggerUrl ?? "";
  if (!pageWs) throw new Error("The hosted page debugger was missing.");
  const socket = new WebSocket(pageWs);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("page debugger open timed out")), 10_000);
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("page debugger open failed"));
      },
      { once: true }
    );
  });
  const failures: string[] = [];
  const requestUrls = new Map<string, string>();
  let nextId = 1;
  const pending = new Map<number, () => void>();
  let workerSession = "";
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      sessionId?: string;
      params?: {
        requestId?: string;
        request?: { url?: string };
        errorText?: string;
        sessionId?: string;
        targetInfo?: { type?: string };
      };
    };
    if (typeof message.id === "number") {
      pending.get(message.id)?.();
      pending.delete(message.id);
      return;
    }
    if (
      message.method === "Target.attachedToTarget" &&
      message.params?.targetInfo?.type === "worker"
    ) {
      workerSession = message.params.sessionId ?? "";
    }
    if (message.method === "Network.requestWillBeSent" && message.params?.requestId) {
      requestUrls.set(
        `${message.sessionId ?? ""}:${message.params.requestId}`,
        message.params.request?.url ?? ""
      );
    }
    if (message.method === "Network.loadingFailed") {
      const url =
        requestUrls.get(`${message.sessionId ?? ""}:${message.params?.requestId ?? ""}`) ?? "";
      failures.push(`${url} ${message.params?.errorText ?? ""}`);
    }
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<void>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 10_000);
      pending.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
      socket.send(
        JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })
      );
    });
  await send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  const attachDeadline = Date.now() + 15_000;
  while (!workerSession && Date.now() < attachDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!workerSession) throw new Error("The page did not start a dedicated worker.");
  await send("Network.enable", {}, workerSession);
  onArmed?.();
  const waitUntil = Date.now() + 15_000;
  while (Date.now() < waitUntil) {
    if (failures.some((row) => row.includes(secretUrl))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  socket.close();
  return failures;
}

describe("hosted browser child environment", () => {
  it("copies only the Chromium allowlist and drops everything else", () => {
    const child = hostedBrowserChildEnv({
      PATH: "/usr/bin",
      HOME: "/tmp",
      DISPLAY: ":1",
      XAUTHORITY: "/tmp/xauth",
      TMPDIR: "/tmp",
      TZ: "UTC",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      XDG_RUNTIME_DIR: "/tmp/runtime",
      HTTPS_PROXY: "http://proxy.example",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      PGPASSFILE: "/tmp/pgpass",
      CLAWQL_OBSIDIAN_VAULT_PATH: "/tmp/vault",
      CLAWQL_MEMORY_DB: "/tmp/memory.db",
      CLAWQL_AGENT_CHAT_CONSOLE_URL: "http://127.0.0.1:13040",
      CLAWQL_ADAPTER_ALLOW_UNAUTHENTICATED: "1",
      CLAWQL_AGENT_CHAT_CHROMIUM: "/usr/bin/google-chrome",
      CLAWQL_SYNC_ACCESS_KEY_ID: "sync-id",
      GITHUB_TOKEN: "gh",
      PLATFORM_INJECTED_VALUE: "unexpected",
    });
    expect(child).toEqual({
      PATH: "/usr/bin",
      HOME: "/tmp",
      DISPLAY: ":1",
      XAUTHORITY: "/tmp/xauth",
      TMPDIR: "/tmp",
      TZ: "UTC",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      XDG_RUNTIME_DIR: "/tmp/runtime",
    });
  });
});

describe("hosted browser session lifecycle", () => {
  it("allows loopback page requests and refuses metadata and external hosts", () => {
    expect(hostedBrowserRequestAllowed("http://127.0.0.1:4173/app.js")).toBe(true);
    expect(hostedBrowserRequestAllowed("http://169.254.169.254/latest/meta-data/")).toBe(false);
    expect(hostedBrowserRequestAllowed("https://example.com/")).toBe(false);
    expect(hostedBrowserRequestAllowed("http://metadata.google.internal/")).toBe(false);
    expect(
      hostedBrowserTargetNeedsFetch("service_worker", "http://127.0.0.1:4173/sw.js", "sw", "page")
    ).toBe(true);
    expect(
      hostedBrowserTargetNeedsFetch(
        "shared_worker",
        "http://127.0.0.1:4173/shared.js",
        "sh",
        "page"
      )
    ).toBe(true);
    expect(hostedBrowserTargetNeedsFetch("worker", "", "w", "page")).toBe(true);
    expect(hostedBrowserTargetNeedsFetch("page", "http://127.0.0.1:4173/", "page", "page")).toBe(
      false
    );
    expect(
      hostedBrowserTargetNeedsFetch("service_worker", "chrome-extension://abc/sw.js", "ext", "page")
    ).toBe(false);
  });

  it("treats only a missing Chromium binary as absence", async () => {
    await expect(
      resolveHostedChromiumPath({
        ...process.env,
        CLAWQL_AGENT_CHAT_CHROMIUM: "/no/such/clawql-chromium",
      })
    ).resolves.toBeNull();
  });

  it("reports a resolved binary that cannot launch as unavailable, not absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-broken-chrome-"));
    const binary = join(dir, "chromium");
    await writeFile(binary, "#!/bin/sh\nexit 1\n");
    await chmod(binary, 0o755);
    await expect(
      resolveHostedChromiumPath({ ...process.env, CLAWQL_AGENT_CHAT_CHROMIUM: binary })
    ).resolves.toBe(binary);
    const session = new HostedBrowserSession("acs_broken_chrome");
    const status = await session.start({
      ...process.env,
      CLAWQL_AGENT_CHAT_CHROMIUM: binary,
    });
    expect(status.available).toBe(false);
    expect(status.running).toBe(false);
    await session.close();
  });

  it("reports the browser unavailable when Chromium cannot start", async () => {
    const session = new HostedBrowserSession("acs_missing_chrome");
    const status = await session.start({
      ...process.env,
      CLAWQL_AGENT_CHAT_CHROMIUM: "/no/such/clawql-chromium",
    });
    expect(status.available).toBe(false);
    expect(status.running).toBe(false);
    expect(status.reason).toBe(BROWSER_UNAVAILABLE_MESSAGE);
    await session.close();
  });

  it("starts Chromium, serves a frame, and stops", async (ctx) => {
    skipWithoutChromium(ctx);
    const session = new HostedBrowserSession("acs_browser_life");
    try {
      const started = await session.start(process.env);
      expect(started.available).toBe(true);
      expect(started.running).toBe(true);
      const frame = await session.frame();
      expect(frame.bytes.length).toBeGreaterThan(20);
      expect(frame.mimeType).toBe("image/jpeg");
    } finally {
      await session.close();
    }
    expect(session.running).toBe(false);
  }, 45_000);

  it("captures element HTML, computed CSS, and a cropped PNG", async (ctx) => {
    skipWithoutChromium(ctx);
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body style="margin:0">
          <button id="save" style="position:absolute;left:20px;top:30px;width:120px;height:40px">Save</button>
        </body></html>`
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const session = new HostedBrowserSession("acs_browser_capture");
    try {
      const started = await session.start(process.env);
      expect(started.running).toBe(true);
      await session.navigate(`http://127.0.0.1:${address.port}/`);
      const capture = await session.captureAt({
        x: 40,
        y: 50,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(capture.html).toMatch(/<button[^>]*id="save"/i);
      expect(capture.html).toMatch(/Save/);
      expect(capture.css.length).toBeGreaterThan(10);
      expect(capture.pngBase64.length).toBeGreaterThan(20);
      expect(capture.selector).toContain("button");
    } finally {
      await session.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  }, 45_000);

  it("blocks a page from fetching metadata or an external host", async (ctx) => {
    skipWithoutChromium(ctx);
    const server = createServer((req, res) => {
      if (req.url === "/same") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("local-ok");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body>
        <p id="out">pending</p>
        <script>
          Promise.all([
            fetch("http://169.254.169.254/latest/meta-data/").then((r) => r.text()).catch(() => "blocked-ip"),
            fetch("https://example.com/").then((r) => r.text()).catch(() => "blocked-name"),
            fetch("/same").then((r) => r.text()).catch(() => "blocked-local")
          ]).then((parts) => { document.getElementById("out").textContent = parts.join("|"); });
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const session = new HostedBrowserSession("acs_browser_subresource");
    try {
      const started = await session.start(process.env);
      expect(started.running).toBe(true);
      await session.navigate(`http://127.0.0.1:${address.port}/`);
      const deadline = Date.now() + 15_000;
      let text = "";
      while (Date.now() < deadline) {
        const capture = await session.captureAt({
          x: 10,
          y: 10,
          frameWidth: 1280,
          frameHeight: 800,
        });
        text = capture.html;
        if (text.includes("blocked-ip|blocked-name|local-ok")) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(text).toContain("blocked-ip|blocked-name|local-ok");
    } finally {
      await session.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  }, 45_000);

  it("intercepts requests from a window the page opens", async (ctx) => {
    skipWithoutChromium(ctx);
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
    expect(lan).toBeTruthy();
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.headers.host ?? ""}${req.url ?? ""}`);
      if (req.url === "/popup") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>
            window.addEventListener("message", (event) => {
              if (event.data !== "go") return;
              Promise.all([
                fetch("http://${lan}:" + location.port + "/secret").then((r) => r.text()).catch(() => "lan-blocked"),
                fetch("/same").then((r) => r.text()).catch(() => "loop-blocked")
              ]).then((parts) => {
                if (window.opener) window.opener.postMessage("res:" + parts.join("|"), "*");
              });
            });
            if (window.opener) window.opener.postMessage("popup-ready", "*");
          </script>
        </body></html>`);
        return;
      }
      if (req.url === "/secret" || req.url === "/same") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "access-control-allow-origin": "*",
        });
        res.end(req.url === "/same" ? "local-ok" : "SECRET-OK");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body style="margin:0">
        <button id="go" style="position:absolute;left:20px;top:20px;width:160px;height:40px">open</button>
        <button id="trigger" style="position:absolute;left:200px;top:20px;width:160px;height:40px">trigger</button>
        <p id="out" style="position:absolute;left:20px;top:80px">pending</p>
        <script>
          let popupRef = null;
          window.addEventListener("message", (event) => {
            if (event.data === "popup-ready") {
              document.getElementById("out").textContent = "popup-ready";
              return;
            }
            if (typeof event.data === "string" && event.data.startsWith("res:")) {
              document.getElementById("out").textContent = "msg:" + event.data.slice(4);
            }
          });
          document.getElementById("go").onclick = () => { popupRef = window.open("/popup", "p"); };
          document.getElementById("trigger").onclick = () => { if (popupRef) popupRef.postMessage("go", "*"); };
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const session = new HostedBrowserSession("acs_browser_popup");
    try {
      const started = await session.start(process.env);
      expect(started.running).toBe(true);
      const pageUrl = `http://127.0.0.1:${address.port}/`;
      await session.navigate(pageUrl);
      const debugPort = await debugPortForPage(pageUrl);
      await session.input({
        kind: "click",
        x: 40,
        y: 40,
        frameWidth: 1280,
        frameHeight: 800,
      });
      const readyDeadline = Date.now() + 15_000;
      let readyText = "";
      while (Date.now() < readyDeadline) {
        const capture = await session.captureAt({
          x: 30,
          y: 90,
          frameWidth: 1280,
          frameHeight: 800,
        });
        readyText = capture.html;
        if (readyText.includes("popup-ready")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(readyText).toContain("popup-ready");
      const secretUrl = `http://${lan}:${address.port}/secret`;
      let armed = false;
      const failuresPromise = popupRequestFailures(debugPort, secretUrl, () => {
        armed = true;
      });
      const armDeadline = Date.now() + 15_000;
      while (!armed && Date.now() < armDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(armed).toBe(true);
      await session.input({
        kind: "click",
        x: 240,
        y: 40,
        frameWidth: 1280,
        frameHeight: 800,
      });
      const failures = await failuresPromise;
      const deadline = Date.now() + 15_000;
      let text = "";
      while (Date.now() < deadline) {
        const capture = await session.captureAt({
          x: 30,
          y: 90,
          frameWidth: 1280,
          frameHeight: 800,
        });
        text = capture.html;
        if (text.includes("msg:lan-blocked|local-ok")) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(text).toContain("msg:lan-blocked|local-ok");
      const second = await session.captureAt({
        x: 30,
        y: 90,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(second.html).toContain("msg:lan-blocked|local-ok");
      expect(text).not.toContain("SECRET-OK");
      expect(hits.some((hit) => hit.includes(`${lan}:`) && hit.includes("/secret"))).toBe(false);
      expect(
        failures.some((row) => row.includes(secretUrl) && row.includes("BLOCKED_BY_CLIENT"))
      ).toBe(true);
    } finally {
      await session.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  }, 60_000);

  it("intercepts requests from workers the page starts", async (ctx) => {
    skipWithoutChromium(ctx);
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
    expect(lan).toBeTruthy();
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.headers.host ?? ""}${req.url ?? ""}`);
      if (req.url === "/secret" || req.url === "/same") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "access-control-allow-origin": "*",
        });
        res.end(req.url === "/same" ? "local-ok" : "SECRET-OK");
        return;
      }
      if (req.url === "/worker.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(`postMessage("ready");
        onmessage = () => {
          Promise.all([
            fetch("http://${lan}:" + location.port + "/secret").then((r) => r.text()).catch(() => "lan-blocked"),
            fetch("/same").then((r) => r.text()).catch(() => "loop-blocked")
          ]).then((parts) => postMessage("worker:" + parts.join("|")));
        };`);
        return;
      }
      if (req.url === "/shared.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(`onconnect = (event) => {
          const port = event.ports[0];
          port.onmessage = () => {
            Promise.all([
              fetch("http://${lan}:" + location.port + "/secret").then((r) => r.text()).catch(() => "lan-blocked"),
              fetch("/same").then((r) => r.text()).catch(() => "loop-blocked")
            ]).then((parts) => port.postMessage("shared:" + parts.join("|")));
          };
          port.start();
          port.postMessage("ready");
        };`);
        return;
      }
      if (req.url === "/sw.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(`
          const announce = (client) => { if (client) client.postMessage("sw-ready"); };
          self.addEventListener("install", () => self.skipWaiting());
          self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim().then(() => self.clients.matchAll()).then((clients) => {
            for (const client of clients) announce(client);
          })));
          self.addEventListener("message", (event) => {
            if (event.data === "announce") {
              announce(event.source);
              return;
            }
            event.waitUntil(Promise.all([
              fetch("http://${lan}:" + self.location.port + "/secret").then((r) => r.text()).catch(() => "lan-blocked"),
              fetch("/same").then((r) => r.text()).catch(() => "loop-blocked")
            ]).then((parts) => event.source && event.source.postMessage("sw:" + parts.join("|"))));
          });
        `);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body style="margin:0">
        <button id="go" style="position:absolute;left:20px;top:40px;width:160px;height:40px">go</button>
        <p id="out" style="position:absolute;left:8px;top:8px">pending</p>
        <script>
          const out = [];
          const announced = new Set();
          const done = () => { document.getElementById("out").textContent = out.join(" "); };
          const mark = (name) => {
            announced.add(name);
            if (announced.size === 3 && out.length === 0) document.getElementById("out").textContent = "ready";
          };
          const worker = new Worker("/worker.js");
          worker.onmessage = (event) => {
            if (event.data === "ready") mark("worker");
            else { out.push(event.data); done(); }
          };
          const shared = new SharedWorker("/shared.js");
          shared.port.onmessage = (event) => {
            if (event.data === "ready") mark("shared");
            else { out.push(event.data); done(); }
          };
          shared.port.start();
          let registration;
          navigator.serviceWorker.addEventListener("message", (event) => {
            if (event.data === "sw-ready") mark("sw");
            else { out.push(event.data); done(); }
          });
          navigator.serviceWorker.register("/sw.js").then(async (reg) => {
            await navigator.serviceWorker.ready;
            registration = reg;
            const active = reg.active || navigator.serviceWorker.controller;
            if (active) active.postMessage("announce");
          }).catch((error) => { out.push("sw-error:" + error.message); done(); });
          document.getElementById("go").onclick = () => {
            worker.postMessage("go");
            shared.port.postMessage("go");
            const active = registration && (registration.active || navigator.serviceWorker.controller);
            if (active) active.postMessage("go");
          };
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const session = new HostedBrowserSession("acs_browser_worker");
    try {
      const started = await session.start(process.env);
      expect(started.running).toBe(true);
      const pageUrl = `http://127.0.0.1:${address.port}/`;
      await session.navigate(pageUrl);
      const debugPort = await debugPortForPage(pageUrl);
      const secretUrl = `http://${lan}:${address.port}/secret`;
      // A worker can run only after the session enables Fetch and resumes it.
      // Opening the observer while that enable is still in flight can leave the
      // shared worker's later request unpaused.
      const readyDeadline = Date.now() + 15_000;
      let readyText = "";
      while (Date.now() < readyDeadline) {
        const capture = await session.captureAt({
          x: 20,
          y: 16,
          frameWidth: 1280,
          frameHeight: 800,
        });
        readyText = capture.html;
        if (readyText.includes(">ready<") || readyText.includes(">ready</")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(readyText).toContain("ready");
      let armed = 0;
      const markArmed = () => {
        armed += 1;
      };
      const dedicatedFailures = dedicatedWorkerRequestFailures(
        debugPort,
        pageUrl,
        secretUrl,
        markArmed
      );
      const sharedFailures = workerRequestFailures(
        debugPort,
        "shared_worker",
        "/shared.js",
        secretUrl,
        markArmed
      );
      const serviceFailures = workerRequestFailures(
        debugPort,
        "service_worker",
        "/sw.js",
        secretUrl,
        markArmed
      );
      const armDeadline = Date.now() + 15_000;
      while (armed < 3 && Date.now() < armDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(armed).toBe(3);
      await session.input({
        kind: "click",
        x: 40,
        y: 60,
        frameWidth: 1280,
        frameHeight: 800,
      });
      const deadline = Date.now() + 15_000;
      let text = "";
      while (Date.now() < deadline) {
        const capture = await session.captureAt({
          x: 20,
          y: 16,
          frameWidth: 1280,
          frameHeight: 800,
        });
        text = capture.html;
        if (
          text.includes("worker:lan-blocked|local-ok") &&
          text.includes("shared:lan-blocked|local-ok") &&
          text.includes("sw:lan-blocked|local-ok")
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const [dedicated, shared, service] = await Promise.all([
        dedicatedFailures,
        sharedFailures,
        serviceFailures,
      ]);
      expect(text).toContain("worker:lan-blocked|local-ok");
      expect(text).toContain("shared:lan-blocked|local-ok");
      expect(text).toContain("sw:lan-blocked|local-ok");
      expect(text).not.toContain("SECRET-OK");
      expect(hits.some((hit) => hit.includes(`${lan}:`) && hit.includes("/secret"))).toBe(false);
      expect(
        dedicated.some((row) => row.includes(secretUrl) && row.includes("BLOCKED_BY_CLIENT"))
      ).toBe(true);
      // ACB-12: read through the page's own session, so this is Chromium's exact reason.
      expect(dedicated).toEqual([`${secretUrl} net::ERR_BLOCKED_BY_CLIENT.Inspector`]);
      expect(
        shared.some((row) => row.includes(secretUrl) && row.includes("BLOCKED_BY_CLIENT")),
        shared.join(" | ")
      ).toBe(true);
      expect(
        service.some((row) => row.includes(secretUrl) && row.includes("BLOCKED_BY_CLIENT"))
      ).toBe(true);
    } finally {
      await session.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  }, 60_000);
});

describe("a page's own request to the local network (ACB-07)", () => {
  it("fails as blocked by the client, not as a name or network error, and never arrives", async (ctx) => {
    skipWithoutChromium(ctx);
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
    expect(lan).toBeTruthy();
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.headers.host ?? ""}${req.url ?? ""}`);
      res.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" });
      res.end("<!doctype html><title>page</title><p>SECRET-OK</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const session = new HostedBrowserSession("acs_browser_page_lan");
    let socket: WebSocket | null = null;
    try {
      expect((await session.start(process.env)).running).toBe(true);
      const pageUrl = `http://127.0.0.1:${address.port}/`;
      const secretUrl = `http://${lan}:${address.port}/secret`;
      await session.navigate(pageUrl);
      const debugPort = await debugPortForPage(pageUrl);
      const listed = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((res) =>
        res.json()
      )) as { url?: string; webSocketDebuggerUrl?: string }[];
      const page = listed.find((row) => row.url === pageUrl)?.webSocketDebuggerUrl;
      const opened = new WebSocket(page!);
      socket = opened;
      await new Promise((resolve) => opened.addEventListener("open", resolve, { once: true }));

      const urls = new Map<string, string>();
      const failures: string[] = [];
      const pageConsole: string[] = [];
      const answers = new Map<number, (value: unknown) => void>();
      opened.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        const answer = answers.get(message.id);
        if (typeof answer === "function") answer(message.result);
        if (message.method === "Network.requestWillBeSent") {
          urls.set(message.params.requestId, message.params.request.url);
        }
        if (message.method === "Network.loadingFailed") {
          failures.push(`${urls.get(message.params.requestId)} ${message.params.errorText}`);
        }
        if (message.method === "Log.entryAdded") pageConsole.push(message.params.entry.text);
      });
      let nextId = 0;
      const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
        new Promise((resolve) => {
          nextId += 1;
          answers.set(nextId, resolve);
          opened.send(JSON.stringify({ id: nextId, method, params }));
        });
      await send("Network.enable");
      await send("Log.enable");
      const fetchFromPage = async (url: string): Promise<unknown> => {
        const answer = (await send("Runtime.evaluate", {
          expression: `fetch(${JSON.stringify(url)}).then((r) => r.text(), (e) => "failed: " + e.message)`,
          awaitPromise: true,
          returnByValue: true,
        })) as { result: { value: unknown } };
        return answer.result.value;
      };
      expect(await fetchFromPage(secretUrl)).toBe("failed: Failed to fetch");
      // The same page can still reach its own server, so the network is not just down.
      expect(await fetchFromPage(`${pageUrl}same`)).toContain("SECRET-OK");
      expect(failures).toEqual([`${secretUrl} net::ERR_BLOCKED_BY_CLIENT.Inspector`]);
      expect(pageConsole.join("\n")).toContain("ERR_BLOCKED_BY_CLIENT");
      expect(hits.filter((hit) => hit.startsWith(lan!))).toEqual([]);
    } finally {
      socket?.close();
      await session.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 45_000);
});
