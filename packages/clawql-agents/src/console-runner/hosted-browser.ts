/**
 * Headless Chromium hosted on the console runner (ADR 0024).
 *
 * Launches a fresh profile. It does not read an existing browser cookie store
 * or another application's credential files.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { Context, Effect, Layer } from "effect";

export const BROWSER_UNAVAILABLE_MESSAGE = "The browser is unavailable.";

/** Chromium gets a normal process environment without proxy or credential variables. */
export function hostedBrowserChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value == null) continue;
    if (/^(https?|all|no)_proxy$/i.test(key)) continue;
    if (/^(AWS_|AZURE_|GCP_|GOOGLE_APPLICATION_|GITHUB_TOKEN)/i.test(key)) continue;
    if (/(_KEY|_TOKEN|_SECRET|_PASSWORD|_PASS)$/i.test(key)) continue;
    child[key] = value;
  }
  return child;
}

export const BROWSER_NAVIGATION_REFUSED =
  "Open a discovered server from the list. The browser does not open other addresses.";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** A navigation target is a discovered loopback port plus a path. */
export function confineHostedBrowserUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(BROWSER_NAVIGATION_REFUSED);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(BROWSER_NAVIGATION_REFUSED);
  }
  if (parsed.username || parsed.password) {
    throw new Error(BROWSER_NAVIGATION_REFUSED);
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(BROWSER_NAVIGATION_REFUSED);
  }
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const confined = new URL(parsed.toString());
  confined.hostname = "127.0.0.1";
  confined.port = port;
  confined.username = "";
  confined.password = "";
  return confined;
}

export function hostedBrowserPort(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? "443" : "80"));
}

/** Non-loopback names do not resolve. IP literals still need the request interceptor. */
export const HOSTED_BROWSER_RESOLVER_RULES = "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1";

export function hostedBrowserRequestAllowed(raw: string): boolean {
  const value = raw.trim();
  if (
    value === "about:blank" ||
    value.startsWith("data:") ||
    value.startsWith("blob:") ||
    value.startsWith("about:")
  ) {
    return true;
  }
  try {
    confineHostedBrowserUrl(value);
    return true;
  } catch {
    return false;
  }
}

export const HOSTED_BROWSER_VIEWPORT = { width: 1280, height: 800 } as const;

export type HostedBrowserStatus = {
  readonly available: boolean;
  readonly running: boolean;
  readonly url: string | null;
  readonly title: string | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly reason: string | null;
};

export type HostedBrowserFrame = {
  readonly mimeType: "image/jpeg";
  readonly bytes: Buffer;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
};

export type HostedBrowserCapture = {
  readonly url: string;
  readonly selector: string;
  readonly html: string;
  readonly css: string;
  readonly pngBase64: string;
  readonly box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
};

export type HostedBrowserInput =
  | {
      readonly kind: "click";
      readonly x: number;
      readonly y: number;
      readonly frameWidth: number;
      readonly frameHeight: number;
    }
  | { readonly kind: "type"; readonly text: string }
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "scroll"; readonly deltaY: number; readonly x?: number; readonly y?: number };

type CdpResult = Record<string, unknown>;

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: CdpResult) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Set<
    (method: string, params: CdpResult, sessionId?: string) => void
  >();
  private readonly socket: WebSocket;

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let parsed: {
        id?: number;
        method?: string;
        params?: CdpResult;
        result?: CdpResult;
        error?: { message?: string };
        sessionId?: string;
      };
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        return;
      }
      if (typeof parsed.id !== "number") {
        if (typeof parsed.method === "string") {
          const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : undefined;
          for (const listener of this.listeners) {
            listener(parsed.method, parsed.params ?? {}, sessionId);
          }
        }
        return;
      }
      const waiter = this.pending.get(parsed.id);
      if (!waiter) return;
      this.pending.delete(parsed.id);
      if (parsed.error) {
        waiter.reject(new Error(parsed.error.message ?? "CDP error"));
        return;
      }
      waiter.resolve(parsed.result ?? {});
    });
    this.socket.addEventListener("close", () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error("Chromium DevTools connection closed."));
      }
      this.pending.clear();
    });
  }

  async open(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Chromium DevTools timed out.")), 10_000);
      this.socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      this.socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("Chromium DevTools connection failed."));
        },
        { once: true }
      );
    });
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<CdpResult> {
    const id = this.nextId++;
    const payload = JSON.stringify(
      sessionId ? { id, method, params, sessionId } : { id, method, params }
    );
    const result = new Promise<CdpResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chromium DevTools ${method} timed out.`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    this.socket.send(payload);
    return result;
  }

  onEvent(listener: (method: string, params: CdpResult, sessionId?: string) => void): void {
    this.listeners.add(listener);
  }

  close(): void {
    this.socket.close();
  }
}

export async function resolveHostedChromiumPath(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const override = env.CLAWQL_AGENT_CHAT_CHROMIUM?.trim();
  if (override) {
    try {
      await access(override, constants.X_OK);
      return override;
    } catch {
      return null;
    }
  }
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Keep looking.
      }
    }
  }
  return null;
}

/** Suite skip reason when the runner cannot launch Chromium. */
export const CHROMIUM_UNAVAILABLE_SKIP = "skipped: no Chromium available";

export type HostedChromiumLaunchProbe =
  { readonly ok: true; readonly binary: string } | { readonly ok: false; readonly reason: string };

/**
 * Launch Chromium the same way a hosted session does and wait for DevTools.
 * A missing or unlaunchable binary is reported as unavailable, not as a test failure.
 */
export async function probeHostedChromiumLaunch(
  env: NodeJS.ProcessEnv = process.env
): Promise<HostedChromiumLaunchProbe> {
  const binary = await resolveHostedChromiumPath(env);
  if (!binary) {
    return { ok: false, reason: "no Chromium binary on PATH" };
  }
  const profileDir = await mkdtemp(join(tmpdir(), "clawql-hosted-browser-probe-"));
  const child = spawn(
    binary,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--user-data-dir=" + profileDir,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      env: hostedBrowserChildEnv({ ...process.env, ...env }),
    }
  );
  try {
    await waitForDebuggerUrl(child);
    return { ok: true, binary };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: detail };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function continueOrBlockPausedRequest(cdp: CdpClient, params: CdpResult, sessionId?: string): void {
  const requestId = typeof params.requestId === "string" ? params.requestId : "";
  const request = params.request as { url?: string } | undefined;
  const target = typeof request?.url === "string" ? request.url : "";
  if (!requestId) return;
  if (hostedBrowserRequestAllowed(target)) {
    void cdp.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => undefined);
    return;
  }
  void cdp
    .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId)
    .catch(() => undefined);
}

/** Extra pages, frames, and workers get Fetch before they run. The primary page already has it. */
export function hostedBrowserTargetNeedsFetch(
  type: string,
  url: string,
  targetId: string,
  primaryTargetId: string
): boolean {
  if (!targetId || targetId === primaryTargetId) return false;
  if (url.startsWith("chrome://") || url.startsWith("chrome-extension://")) return false;
  return (
    type === "page" ||
    type === "iframe" ||
    type === "worker" ||
    type === "shared_worker" ||
    type === "service_worker"
  );
}

function pageTargetId(pageWs: string): string {
  const id = new URL(pageWs).pathname.split("/").filter(Boolean).at(-1) ?? "";
  if (!id) throw new Error(BROWSER_UNAVAILABLE_MESSAGE);
  return id;
}

function waitForDebuggerUrl(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(BROWSER_UNAVAILABLE_MESSAGE));
    }, 15_000);
    let stderr = "";
    const onData = (chunk: Buffer | string) => {
      stderr += String(chunk);
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (match?.[1]) {
        clearTimeout(timer);
        child.stderr?.off("data", onData);
        resolve(match[1]);
      }
    };
    child.stderr?.on("data", onData);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(BROWSER_UNAVAILABLE_MESSAGE));
    });
  });
}

async function pageWebSocketUrl(browserWs: string): Promise<string> {
  const parsed = new URL(browserWs);
  const listUrl = `http://${parsed.hostname}:${parsed.port}/json/list`;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(listUrl, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const rows = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = rows.find((row) => row.type === "page" && row.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Chromium is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(BROWSER_UNAVAILABLE_MESSAGE);
}

export class HostedBrowserSession {
  readonly sessionId: string;
  private child: ChildProcess | null = null;
  private cdp: CdpClient | null = null;
  private browserCdp: CdpClient | null = null;
  private profileDir: string | null = null;
  private unavailableReason: string | null = null;
  currentUrl: string | null = null;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  get running(): boolean {
    return Boolean(this.cdp && this.child && this.child.exitCode === null);
  }

  status(): HostedBrowserStatus {
    return {
      available: this.unavailableReason === null,
      running: this.running,
      url: this.currentUrl,
      title: null,
      viewport: HOSTED_BROWSER_VIEWPORT,
      reason: this.unavailableReason,
    };
  }

  async start(env: NodeJS.ProcessEnv = process.env): Promise<HostedBrowserStatus> {
    if (this.running) return this.status();
    const binary = await resolveHostedChromiumPath(env);
    if (!binary) {
      this.unavailableReason = BROWSER_UNAVAILABLE_MESSAGE;
      return this.status();
    }
    this.profileDir = await mkdtemp(join(tmpdir(), "clawql-hosted-browser-"));
    const child = spawn(
      binary,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-extensions",
        "--no-proxy-server",
        `--host-resolver-rules=${HOSTED_BROWSER_RESOLVER_RULES}`,
        `--user-data-dir=${this.profileDir}`,
        "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1",
        `--window-size=${HOSTED_BROWSER_VIEWPORT.width},${HOSTED_BROWSER_VIEWPORT.height}`,
        "about:blank",
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: hostedBrowserChildEnv({ ...process.env, ...env }),
      }
    );
    this.child = child;
    try {
      const browserWs = await waitForDebuggerUrl(child);
      const pageWs = await pageWebSocketUrl(browserWs);
      const primaryTargetId = pageTargetId(pageWs);
      const cdp = new CdpClient(pageWs);
      const browserCdp = new CdpClient(browserWs);
      await cdp.open();
      await browserCdp.open();
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("DOM.enable");
      cdp.onEvent((method, params) => {
        if (method !== "Fetch.requestPaused") return;
        continueOrBlockPausedRequest(cdp, params);
      });
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      let attachChain = Promise.resolve();
      browserCdp.onEvent((method, params, sessionId) => {
        if (method === "Fetch.requestPaused") {
          continueOrBlockPausedRequest(browserCdp, params, sessionId);
          return;
        }
        if (method !== "Target.attachedToTarget") return;
        attachChain = attachChain
          .then(() => this.prepareAttachedTarget(browserCdp, params, primaryTargetId))
          .catch(() => undefined);
      });
      await browserCdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: HOSTED_BROWSER_VIEWPORT.width,
        height: HOSTED_BROWSER_VIEWPORT.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      this.cdp = cdp;
      this.browserCdp = browserCdp;
      this.unavailableReason = null;
      this.currentUrl = "about:blank";
      return this.status();
    } catch {
      this.unavailableReason = BROWSER_UNAVAILABLE_MESSAGE;
      await this.close();
      this.unavailableReason = BROWSER_UNAVAILABLE_MESSAGE;
      return this.status();
    }
  }

  /** Pause is already on. Enable interception, then let the target run. */
  private async prepareAttachedTarget(
    browser: CdpClient,
    params: CdpResult,
    primaryTargetId: string
  ): Promise<void> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const info = (params.targetInfo ?? {}) as CdpResult;
    const type = typeof info.type === "string" ? info.type : "";
    const targetId = typeof info.targetId === "string" ? info.targetId : "";
    if (!sessionId) return;
    const url = typeof info.url === "string" ? info.url : "";
    if (hostedBrowserTargetNeedsFetch(type, url, targetId, primaryTargetId)) {
      await browser.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
    }
    if (params.waitingForDebugger === true) {
      await browser.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
    }
  }

  private requireCdp(): CdpClient {
    if (!this.cdp || !this.running) {
      throw new Error(this.unavailableReason ?? BROWSER_UNAVAILABLE_MESSAGE);
    }
    return this.cdp;
  }

  async navigate(url: string): Promise<HostedBrowserStatus> {
    const cdp = this.requireCdp();
    const parsed = confineHostedBrowserUrl(url);
    await cdp.send("Page.navigate", { url: parsed.toString() });
    await this.waitForLoad();
    try {
      await this.assertLoopbackLocation();
    } catch (error) {
      await cdp.send("Page.navigate", { url: "about:blank" }).catch(() => undefined);
      this.currentUrl = "about:blank";
      throw error;
    }
    this.currentUrl = (await this.readLocation()) || parsed.toString();
    return this.status();
  }

  private async readLocation(): Promise<string> {
    const cdp = this.requireCdp();
    const evaluated = await cdp.send("Runtime.evaluate", {
      expression: "location.href",
      returnByValue: true,
    });
    const value = (evaluated.result as { value?: string } | undefined)?.value;
    return typeof value === "string" ? value : "";
  }

  /** Refuse a frame or capture after the page left loopback, including by redirect. */
  async assertLoopbackLocation(): Promise<void> {
    const href = await this.readLocation();
    if (!href || href === "about:blank") return;
    confineHostedBrowserUrl(href);
  }

  private async waitForLoad(): Promise<void> {
    const cdp = this.requireCdp();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const ready = await cdp.send("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      });
      const value = (ready.result as { value?: string } | undefined)?.value;
      if (value === "complete" || value === "interactive") return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async frame(): Promise<HostedBrowserFrame> {
    await this.assertLoopbackLocation();
    const cdp = this.requireCdp();
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 55,
      fromSurface: true,
    });
    const data = typeof shot.data === "string" ? shot.data : "";
    return {
      mimeType: "image/jpeg",
      bytes: Buffer.from(data, "base64"),
      width: HOSTED_BROWSER_VIEWPORT.width,
      height: HOSTED_BROWSER_VIEWPORT.height,
      url: this.currentUrl,
    };
  }

  private scalePoint(
    x: number,
    y: number,
    frameWidth: number,
    frameHeight: number
  ): {
    x: number;
    y: number;
  } {
    const width = frameWidth > 0 ? frameWidth : HOSTED_BROWSER_VIEWPORT.width;
    const height = frameHeight > 0 ? frameHeight : HOSTED_BROWSER_VIEWPORT.height;
    return {
      x: (x / width) * HOSTED_BROWSER_VIEWPORT.width,
      y: (y / height) * HOSTED_BROWSER_VIEWPORT.height,
    };
  }

  async input(event: HostedBrowserInput): Promise<void> {
    const cdp = this.requireCdp();
    if (event.kind === "click") {
      const point = this.scalePoint(event.x, event.y, event.frameWidth, event.frameHeight);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: point.x,
        y: point.y,
        button: "left",
        clickCount: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: point.x,
        y: point.y,
        button: "left",
        clickCount: 1,
      });
      return;
    }
    if (event.kind === "type") {
      await cdp.send("Input.insertText", { text: event.text });
      return;
    }
    if (event.kind === "key") {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: event.key });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: event.key });
      return;
    }
    const x = event.x ?? HOSTED_BROWSER_VIEWPORT.width / 2;
    const y = event.y ?? HOSTED_BROWSER_VIEWPORT.height / 2;
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX: 0,
      deltaY: event.deltaY,
    });
  }

  async captureAt(input: {
    readonly x: number;
    readonly y: number;
    readonly frameWidth: number;
    readonly frameHeight: number;
  }): Promise<HostedBrowserCapture> {
    await this.assertLoopbackLocation();
    const cdp = this.requireCdp();
    const point = this.scalePoint(input.x, input.y, input.frameWidth, input.frameHeight);
    const evaluated = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const el = document.elementFromPoint(${JSON.stringify(point.x)}, ${JSON.stringify(point.y)});
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const keys = [
          "display","position","color","background-color","font-family","font-size","font-weight",
          "line-height","margin","padding","border","width","height","box-sizing","opacity"
        ];
        const css = keys.map((key) => key + ": " + style.getPropertyValue(key) + ";").join(" ");
        const id = el.id ? "#" + el.id : "";
        const cls = typeof el.className === "string" && el.className.trim()
          ? "." + el.className.trim().split(/\\s+/).join(".")
          : "";
        return {
          selector: (el.tagName || "NODE").toLowerCase() + id + cls,
          html: el.outerHTML.slice(0, 20000),
          css,
          box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          url: location.href
        };
      })()`,
      returnByValue: true,
    });
    const value = (
      evaluated.result as
        | {
            value?: {
              url: string;
              selector: string;
              html: string;
              css: string;
              box: HostedBrowserCapture["box"];
            } | null;
          }
        | undefined
    )?.value;
    if (!value) throw new Error("No element at that point.");
    const width = Math.max(1, Math.ceil(value.box.width));
    const height = Math.max(1, Math.ceil(value.box.height));
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      clip: {
        x: Math.max(0, value.box.x),
        y: Math.max(0, value.box.y),
        width,
        height,
        scale: 1,
      },
    });
    const pngBase64 = typeof shot.data === "string" ? shot.data : "";
    return {
      url: value.url,
      selector: value.selector,
      html: value.html,
      css: value.css,
      pngBase64,
      box: value.box,
    };
  }

  async close(): Promise<void> {
    this.cdp?.close();
    this.cdp = null;
    this.browserCdp?.close();
    this.browserCdp = null;
    if (this.child && this.child.exitCode === null) {
      this.child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (this.child.exitCode === null) this.child.kill("SIGKILL");
    }
    this.child = null;
    if (this.profileDir) {
      await rm(this.profileDir, { recursive: true, force: true }).catch(() => undefined);
      this.profileDir = null;
    }
    this.currentUrl = null;
  }
}

type BrowserRegistry = Map<string, HostedBrowserSession>;

const registries = new WeakMap<object, BrowserRegistry>();

export function hostedBrowserRegistry(owner: object): BrowserRegistry {
  const existing = registries.get(owner);
  if (existing) return existing;
  const created: BrowserRegistry = new Map();
  registries.set(owner, created);
  return created;
}

export async function getOrStartHostedBrowser(
  registry: BrowserRegistry,
  sessionId: string,
  env: NodeJS.ProcessEnv
): Promise<HostedBrowserSession> {
  const existing = registry.get(sessionId);
  if (existing?.running) return existing;
  const session = existing ?? new HostedBrowserSession(sessionId);
  registry.set(sessionId, session);
  await session.start(env);
  return session;
}

export async function closeHostedBrowser(
  registry: BrowserRegistry,
  sessionId: string
): Promise<void> {
  const session = registry.get(sessionId);
  if (!session) return;
  await session.close();
  registry.delete(sessionId);
}

export type HostedBrowserApi = {
  readonly start: (
    sessionId: string,
    env?: NodeJS.ProcessEnv
  ) => Effect.Effect<HostedBrowserStatus, Error>;
};

export class ConsoleRunnerBrowser extends Context.Service<ConsoleRunnerBrowser, HostedBrowserApi>()(
  "clawql/ConsoleRunnerBrowser"
) {}

export const ConsoleRunnerBrowserLive = (registry: BrowserRegistry) =>
  Layer.succeed(
    ConsoleRunnerBrowser,
    ConsoleRunnerBrowser.of({
      start: (sessionId, env) =>
        Effect.tryPromise({
          try: async () => {
            const session = await getOrStartHostedBrowser(registry, sessionId, env ?? process.env);
            return session.status();
          },
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
    })
  );
