#!/usr/bin/env node
/**
 * Opens every page of the built website in Chrome and lists each other host that the page
 * contacts while it loads. Only the hosts in ALLOWED_HOSTS may appear.
 *
 * Every such request gives the other host the visitor's IP address, so a host that is not ours
 * must also be named in the privacy policy before it is added here.
 *
 * Nothing leaves this machine: names of other hosts do not resolve during the check. A request
 * that only starts after an answer from another host is therefore not found. `--online` lets
 * them resolve, to see those requests too.
 *
 * Needs the built website and Chrome (set CHROME_PATH when it is not in a usual place).
 * Run: node scripts/docs-checks/check-outside-hosts.mjs [--dist <folder>] [--online]
 */
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { neutralName, rootFrom, routeOf, walk } from "./sites.mjs";

export const ALLOWED_HOSTS = {
  "gateway.clawql.app": "Ours. The status page asks the gateway whether it is up.",
  "cloud.clawql.com": "Ours. The status page asks the console whether it is up.",
};

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".txt": "text/plain; charset=utf-8",
};

function chromePath() {
  const found = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((path) => path && existsSync(path));
  if (!found) throw new Error("Chrome was not found. Set CHROME_PATH.");
  return found;
}

function serve(dist) {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    let file = join(dist, normalize(path));
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!existsSync(file)) file += ".html";
    if (!file.startsWith(dist) || !existsSync(file)) return response.writeHead(404).end();
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(response);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }))
  );
}

/** Chrome over its own debugging socket, so the check needs no browser package. */
async function openChrome({ online }) {
  const profile = mkdtempSync(join(tmpdir(), "outside-hosts-"));
  const chrome = spawn(
    chromePath(),
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--disable-background-networking",
      "--disable-component-update",
      ...(online ? [] : ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"]),
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  const address = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${output}`)), 30_000);
    chrome.on("error", reject);
    chrome.stderr.on("data", (chunk) => {
      output += chunk;
      const match = /DevTools listening on (ws:\S+)/.exec(output);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]);
    });
  });
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Could not connect to Chrome"));
  });
  const waiting = new Map();
  const listeners = new Set();
  let lastId = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) return listeners.forEach((listener) => listener(message));
    const { resolve, reject } = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      waiting.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const close = async () => {
    const ended = new Promise((resolve) => chrome.once("exit", resolve));
    await send("Browser.close").catch(() => {});
    await ended;
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // A helper process of Chrome can still be writing here. A leftover folder is no reason to fail.
    }
  };
  return { send, listeners, close };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestsOf(browser, url) {
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const requests = [];
  let loaded = false;
  let lastRequest = Date.now();
  const listener = (message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === "Page.loadEventFired") loaded = true;
    if (message.method === "Network.requestWillBeSent") {
      requests.push(message.params.request.url);
      lastRequest = Date.now();
    }
  };
  browser.listeners.add(listener);
  const call = (method, params) => browser.send(method, params, sessionId);
  await call("Network.enable");
  await call("Page.enable");
  await call("Page.navigate", { url });
  for (const end = Date.now() + 30_000; !loaded; await pause(50)) {
    if (Date.now() > end) throw new Error(`${url} did not finish loading`);
  }
  // Pictures and videos lower on the page load only when they come into view.
  await call("Runtime.evaluate", {
    expression: `(async () => {
      for (let y = 0; y < document.documentElement.scrollHeight; y += innerHeight) {
        scrollTo(0, y);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })()`,
    awaitPromise: true,
  });
  // Chrome connects to these hosts early, but does not report it as a request.
  const early = await call("Runtime.evaluate", {
    expression: `[...document.querySelectorAll("link[rel~=preconnect], link[rel~=dns-prefetch]")]
      .map((link) => link.href)`,
    returnByValue: true,
  });
  requests.push(...early.result.value.filter(Boolean));
  while (Date.now() - lastRequest < 400) await pause(50);
  browser.listeners.delete(listener);
  await browser.send("Target.closeTarget", { targetId });
  return requests;
}

/** Host → the pages that contact it, for every HTML file in the folder. */
export async function outsideHosts(dist, { online = false } = {}) {
  const routes = walk(dist)
    .filter((file) => file.endsWith(".html"))
    .map((file) => routeOf(dist, file));
  const { server, port } = await serve(dist);
  const hosts = new Map();
  let browser;
  try {
    browser = await openChrome({ online });
    for (const route of routes) {
      for (const url of await requestsOf(browser, `http://127.0.0.1:${port}${route}`)) {
        const { protocol, hostname } = new URL(url);
        if (!/^(?:https?|wss?):$/.test(protocol) || hostname === "127.0.0.1") continue;
        if (!hosts.has(hostname)) hosts.set(hostname, new Set());
        hosts.get(hostname).add(route);
      }
    }
  } finally {
    await browser?.close();
    server.close();
  }
  return { hosts, pages: routes.length };
}

export function hostsNotAllowed(hosts) {
  const allowed = new Set(Object.keys(ALLOWED_HOSTS).map(neutralName));
  return [...hosts].filter(([host]) => !allowed.has(neutralName(host)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--dist");
  const dist =
    at === -1 ? join(rootFrom(process.argv), "apps/www/out") : resolve(process.argv[at + 1]);
  const { hosts, pages } = await outsideHosts(dist, { online: process.argv.includes("--online") });
  for (const [host, routes] of [...hosts].sort()) {
    const shown = [...routes].slice(0, 3).join(", ");
    console.log(`${host}: ${routes.size} page(s), such as ${shown}`);
  }
  const bad = hostsNotAllowed(hosts);
  if (bad.length > 0) {
    console.error(`\nNot allowed: ${bad.map(([host]) => host).join(", ")}`);
    console.error(
      "Serve the file from the website instead. If that is not possible, name the host in the" +
        " privacy policy, then add it to ALLOWED_HOSTS in scripts/docs-checks/check-outside-hosts.mjs."
    );
    process.exit(1);
  }
  console.log(`outside hosts: ${pages} pages opened, only allowed hosts contacted.`);
}
