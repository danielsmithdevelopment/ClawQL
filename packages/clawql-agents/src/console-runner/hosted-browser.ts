/**
 * Headless Chromium hosted on the console runner (ADR 0024).
 *
 * Launches a fresh profile. It does not read an existing browser cookie store
 * or another application's credential files.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { Context, Effect, Layer } from "effect";

import {
  createPreviewLoopbackProxy,
  type PreviewLoopbackProxy,
  type PreviewLoopbackProxyOptions,
} from "./preview-proxy.js";
import {
  assertPreviewBrowserSandboxInvariant,
  resolvePreviewBrowserSandboxPlan,
  type PreviewBrowserSandboxMode,
  type PreviewBrowserSandboxWrapper,
} from "./preview-sandbox.js";

export const BROWSER_UNAVAILABLE_MESSAGE = "The browser is unavailable.";

/**
 * Chromium receives only the process environment it needs to start.
 * Names outside this allowlist stay out, including proxy variables and
 * credentials whose names do not look like secrets.
 */
const HOSTED_BROWSER_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_DISPLAY",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "LANG",
]);

export function hostedBrowserChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value == null) continue;
    if (HOSTED_BROWSER_ENV_ALLOWLIST.has(key) || key.startsWith("LC_") || key.startsWith("XDG_")) {
      child[key] = value;
    }
  }
  return child;
}

export const BROWSER_NAVIGATION_REFUSED =
  "Open a discovered server from the list. The browser does not open other addresses.";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Extract the literal authority host before WHATWG `new URL()` normalizes octal
 * (`0177.0.0.1`), hex (`0x7f000001`), decimal integer (`2130706433`), or short (`127.1`) IPv4.
 */
function rawUrlAuthorityHost(raw: string): string | null {
  const trimmed = raw.trim();
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd < 0) return null;
  const afterScheme = trimmed.slice(schemeEnd + 3);
  const slashIdx = afterScheme.search(/[/?#]/);
  const authority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
  if (!authority || authority.includes("@")) return null;
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return null;
    return authority.slice(0, closeIdx + 1).toLowerCase();
  }
  const colonIdx = authority.lastIndexOf(":");
  return (colonIdx >= 0 ? authority.slice(0, colonIdx) : authority).toLowerCase();
}

/** A navigation target is a discovered loopback port plus a path. */
export function confineHostedBrowserUrl(raw: string): URL {
  const literalHost = rawUrlAuthorityHost(raw);
  if (!literalHost || !LOOPBACK_HOSTS.has(literalHost)) {
    throw new Error(BROWSER_NAVIGATION_REFUSED);
  }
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

function normalizeAllowedLoopbackPorts(ports: readonly number[]): Set<number> {
  const out = new Set<number>();
  for (const raw of ports) {
    const port = Math.floor(raw);
    if (Number.isFinite(port) && port >= 1 && port <= 65535) {
      out.add(port);
    }
  }
  return out;
}

/**
 * Defense-in-depth CDP Fetch request filter enforced across the main page,
 * subframes, popups, and Web/Service Workers.
 *
 * NOTE: Because CDP Fetch does not observe WebSocket (`ws://`) or WebRTC STUN
 * traffic and macOS Seatbelt network rules are fixed at Chromium launch, the
 * per-preview local HTTP+CONNECT loopback proxy (`createPreviewLoopbackProxy`)
 * combined with `--webrtc-ip-handling-policy=disable_non_proxied_udp` is the
 * primary cross-protocol control for per-worktree loopback port isolation,
 * backed by this CDP Fetch filter and OS/Seatbelt sandbox as defense-in-depth.
 */
export function hostedBrowserRequestAllowed(
  raw: string,
  allowedLoopbackPorts?: ReadonlySet<number> | readonly number[] | null
): boolean {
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
    const confined = confineHostedBrowserUrl(value);
    if (allowedLoopbackPorts != null) {
      const port = hostedBrowserPort(confined);
      if (allowedLoopbackPorts instanceof Set) {
        return allowedLoopbackPorts.has(port);
      }
      return (allowedLoopbackPorts as readonly number[]).includes(port);
    }
    return true;
  } catch {
    return false;
  }
}

export const HOSTED_BROWSER_VIEWPORT = { width: 1280, height: 800 } as const;
export const HOSTED_BROWSER_VIEWPORT_MIN = { width: 320, height: 240 } as const;
export const HOSTED_BROWSER_VIEWPORT_MAX = { width: 1920, height: 1200 } as const;
export const HOSTED_BROWSER_FRAME_MAX_BYTES = 256 * 1024;

export type HostedBrowserStatus = {
  readonly available: boolean;
  readonly running: boolean;
  readonly url: string | null;
  readonly title: string | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly reason: string | null;
  readonly sandboxMode?: PreviewBrowserSandboxMode;
};

export type HostedBrowserFrame = {
  readonly mimeType: "image/jpeg";
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
  readonly title: string | null;
};

export type HostedBrowserStartOptions = {
  readonly env?: NodeJS.ProcessEnv;
  /** Parent directory for the fresh empty browser profile (defaults to OS tmpdir). */
  readonly profileParentDir?: string;
  /** Optional outer sandbox wrapper (e.g. Seatbelt / container / bwrap). */
  readonly outerSandbox?: PreviewBrowserSandboxWrapper | null;
  /** Loopback ports the Seatbelt outer sandbox may connect to (empty => localhost:*). */
  readonly allowedLoopbackPorts?: readonly number[];
  /** Override platform / sandbox checks for tests. */
  readonly platform?: NodeJS.Platform;
  readonly sandboxExecAvailable?: boolean;
  readonly browserSandboxAvailable?: boolean;
  readonly viewport?: { readonly width: number; readonly height: number };
  /** Test hook to override local loopback proxy creation (e.g. simulate bind failure). */
  readonly createProxy?: (options: PreviewLoopbackProxyOptions) => Promise<PreviewLoopbackProxy>;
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
      const timer = setTimeout(() => reject(new Error("Chromium DevTools timed out.")), 15_000);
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
      }, 25_000);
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

export function macOsChromiumBundleCandidates(homeDir: string = homedir()): readonly string[] {
  return [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    join(homeDir, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    join(homeDir, "Applications/Chromium.app/Contents/MacOS/Chromium"),
  ];
}

export type ResolveHostedChromiumOptions = {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly isExecutable?: (path: string) => Promise<boolean>;
};

async function defaultIsExecutable(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveHostedChromiumPath(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveHostedChromiumOptions
): Promise<string | null> {
  const isExec = options?.isExecutable ?? defaultIsExecutable;
  const override = env.CLAWQL_AGENT_CHAT_CHROMIUM?.trim();
  if (override) {
    return (await isExec(override)) ? override : null;
  }
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (await isExec(candidate)) return candidate;
    }
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "darwin") {
    const home = options?.homeDir ?? (env.HOME?.trim() || homedir());
    for (const candidate of macOsChromiumBundleCandidates(home)) {
      if (await isExec(candidate)) return candidate;
    }
  }
  return null;
}

/** Suite skip reason when no Chromium binary resolves. Launch failure is not absence. */
export const CHROMIUM_UNAVAILABLE_SKIP = "skipped: no Chromium available";

function continueOrBlockPausedRequest(
  cdp: CdpClient,
  params: CdpResult,
  allowedLoopbackPorts: ReadonlySet<number> | null,
  sessionId?: string,
  excludedPorts?: ReadonlySet<number> | null
): void {
  const requestId = typeof params.requestId === "string" ? params.requestId : "";
  const request = params.request as { url?: string } | undefined;
  const target = typeof request?.url === "string" ? request.url : "";
  if (!requestId) return;
  let allowed = hostedBrowserRequestAllowed(target, allowedLoopbackPorts);
  if (allowed && excludedPorts && excludedPorts.size > 0) {
    try {
      const confined = confineHostedBrowserUrl(target);
      if (excludedPorts.has(hostedBrowserPort(confined))) allowed = false;
    } catch {
      // Non-URL schemes (about:/data:/blob:) are not loopback ports.
    }
  }
  if (allowed) {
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
    }, 25_000);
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
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(listUrl, { signal: AbortSignal.timeout(2000) });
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

function clampViewportDim(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export class HostedBrowserSession {
  readonly sessionId: string;
  private child: ChildProcess | null = null;
  private cdp: CdpClient | null = null;
  private browserCdp: CdpClient | null = null;
  private proxy: PreviewLoopbackProxy | null = null;
  private profileDir: string | null = null;
  private unavailableReason: string | null = null;
  private currentSandboxMode: PreviewBrowserSandboxMode = "browser_sandbox";
  private allowedLoopbackPorts: Set<number> | null = null;
  private devtoolsPort: number | null = null;
  private currentViewport: { width: number; height: number } = {
    width: HOSTED_BROWSER_VIEWPORT.width,
    height: HOSTED_BROWSER_VIEWPORT.height,
  };
  currentUrl: string | null = null;
  currentTitle: string | null = null;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  get running(): boolean {
    return Boolean(this.cdp && this.child && this.child.exitCode === null);
  }

  get profileDirPath(): string | null {
    return this.profileDir;
  }

  get sandboxMode(): PreviewBrowserSandboxMode {
    return this.currentSandboxMode;
  }

  get proxyPort(): number | null {
    return this.proxy?.port ?? null;
  }

  /**
   * Dynamically update the allowed loopback ports enforced by BOTH the per-preview
   * local HTTP+CONNECT proxy and the CDP Fetch defense-in-depth filter, and
   * immediately close any open proxied sockets targeting removed ports.
   */
  setAllowedLoopbackPorts(ports: readonly number[]): void {
    this.allowedLoopbackPorts = normalizeAllowedLoopbackPorts(ports);
    this.proxy?.pruneDisallowedConnections();
  }

  getAllowedLoopbackPorts(): readonly number[] | null {
    return this.allowedLoopbackPorts ? [...this.allowedLoopbackPorts].sort((a, b) => a - b) : null;
  }

  status(): HostedBrowserStatus {
    return {
      available: this.unavailableReason === null,
      running: this.running,
      url: this.currentUrl,
      title: this.currentTitle,
      viewport: { width: this.currentViewport.width, height: this.currentViewport.height },
      reason: this.unavailableReason,
      sandboxMode: this.currentSandboxMode,
    };
  }

  async start(
    envOrOptions: NodeJS.ProcessEnv | HostedBrowserStartOptions = process.env
  ): Promise<HostedBrowserStatus> {
    if (this.running) return this.status();
    const isStartOptions =
      typeof envOrOptions === "object" &&
      envOrOptions !== null &&
      ("env" in envOrOptions ||
        "profileParentDir" in envOrOptions ||
        "outerSandbox" in envOrOptions ||
        "allowedLoopbackPorts" in envOrOptions ||
        "platform" in envOrOptions ||
        "sandboxExecAvailable" in envOrOptions ||
        "browserSandboxAvailable" in envOrOptions ||
        "viewport" in envOrOptions ||
        "createProxy" in envOrOptions);
    const startOpts: HostedBrowserStartOptions = isStartOptions
      ? (envOrOptions as HostedBrowserStartOptions)
      : { env: envOrOptions as NodeJS.ProcessEnv };
    const env = startOpts.env ?? process.env;

    if (startOpts.allowedLoopbackPorts !== undefined) {
      this.allowedLoopbackPorts = normalizeAllowedLoopbackPorts(startOpts.allowedLoopbackPorts);
    }

    if (startOpts.viewport) {
      this.currentViewport = {
        width: clampViewportDim(
          startOpts.viewport.width,
          HOSTED_BROWSER_VIEWPORT_MIN.width,
          HOSTED_BROWSER_VIEWPORT_MAX.width,
          HOSTED_BROWSER_VIEWPORT.width
        ),
        height: clampViewportDim(
          startOpts.viewport.height,
          HOSTED_BROWSER_VIEWPORT_MIN.height,
          HOSTED_BROWSER_VIEWPORT_MAX.height,
          HOSTED_BROWSER_VIEWPORT.height
        ),
      };
    }

    const binary = await resolveHostedChromiumPath(env);
    if (!binary) {
      this.unavailableReason = BROWSER_UNAVAILABLE_MESSAGE;
      return this.status();
    }

    const parentDir = startOpts.profileParentDir ?? tmpdir();
    await mkdir(parentDir, { recursive: true, mode: 0o700 });
    const profileDir = await mkdtemp(join(parentDir, "clawql-hosted-browser-"));
    await chmod(profileDir, 0o700).catch(() => undefined);
    this.profileDir = profileDir;

    const isolatedHome = join(profileDir, "home");
    const xdgConfig = join(profileDir, "xdg-config");
    const xdgCache = join(profileDir, "xdg-cache");
    const xdgData = join(profileDir, "xdg-data");
    await Promise.all([
      mkdir(isolatedHome, { recursive: true, mode: 0o700 }),
      mkdir(xdgConfig, { recursive: true, mode: 0o700 }),
      mkdir(xdgCache, { recursive: true, mode: 0o700 }),
      mkdir(xdgData, { recursive: true, mode: 0o700 }),
    ]);

    const realHome = env.HOME?.trim() || homedir();
    // Start the per-preview local HTTP+CONNECT loopback proxy BEFORE launching Chromium.
    // Fail closed if the proxy cannot start so Chromium never launches unproxied!
    const buildProxy = startOpts.createProxy ?? createPreviewLoopbackProxy;
    let proxy: PreviewLoopbackProxy;
    try {
      proxy = await buildProxy({
        getAllowedPorts: () => this.allowedLoopbackPorts,
        getExcludedPorts: () => (this.devtoolsPort !== null ? new Set([this.devtoolsPort]) : null),
      });
    } catch {
      this.unavailableReason = BROWSER_UNAVAILABLE_MESSAGE;
      await this.close();
      this.unavailableReason = BROWSER_UNAVAILABLE_MESSAGE;
      return this.status();
    }
    this.proxy = proxy;

    // macOS Seatbelt network rules are fixed at Chromium launch time, so Seatbelt restricts
    // network egress strictly to loopback (`localhost:*`) while the per-preview local
    // HTTP+CONNECT loopback proxy + WebRTC non-proxied-UDP disablement is the primary
    // cross-protocol control (HTTP, WebSocket, WebRTC across pages, popups, and workers),
    // backed by the CDP Fetch filter and OS sandbox as defense-in-depth.
    const sandboxPlan = resolvePreviewBrowserSandboxPlan({
      profileDir,
      homeDir: realHome,
      proxyPort: proxy.port,
      platform: startOpts.platform,
      sandboxExecAvailable: startOpts.sandboxExecAvailable,
      outerWrapper: startOpts.outerSandbox ?? null,
      browserSandboxAvailable: startOpts.browserSandboxAvailable,
    });
    this.currentSandboxMode = sandboxPlan.mode;
    if (!sandboxPlan.allowed) {
      this.unavailableReason = sandboxPlan.reason;
      await this.close();
      this.unavailableReason = sandboxPlan.reason;
      this.currentSandboxMode = "refused";
      return this.status();
    }

    const chromiumArgs: string[] = [
      "--headless=new",
      "--disable-gpu",
      ...(sandboxPlan.browserSandboxOn ? [] : ["--no-sandbox"]),
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      `--proxy-server=${proxy.url}`,
      "--proxy-bypass-list=<-loopback>",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--password-store=basic",
      "--use-mock-keychain",
      `--host-resolver-rules=${HOSTED_BROWSER_RESOLVER_RULES}`,
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      `--window-size=${this.currentViewport.width},${this.currentViewport.height}`,
      "about:blank",
    ];

    // Enforce sandbox invariant right before spawning Chromium (never neither sandbox).
    assertPreviewBrowserSandboxInvariant({ plan: sandboxPlan, chromiumArgs });

    const baseEnv = hostedBrowserChildEnv({ ...process.env, ...env });
    // Keep TMPDIR short (OS tmpdir) so Chromium's POSIX SingletonSocket stays < 104 bytes.
    const shortTmp = tmpdir();
    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      HOME: isolatedHome,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      XDG_DATA_HOME: xdgData,
      TMPDIR: shortTmp,
      TMP: shortTmp,
      TEMP: shortTmp,
    };

    let spawnCommand = binary;
    let spawnArgs: readonly string[] = chromiumArgs;
    let spawnEnv = childEnv;

    if (sandboxPlan.mode === "outer_seatbelt_loopback_only" && sandboxPlan.seatbeltProfile) {
      const seatbeltPath = join(profileDir, "preview-browser.sb");
      await writeFile(seatbeltPath, sandboxPlan.seatbeltProfile, { mode: 0o600 });
      spawnCommand = "/usr/bin/sandbox-exec";
      spawnArgs = ["-f", seatbeltPath, "--", binary, ...chromiumArgs];
    } else if (sandboxPlan.mode === "outer_wrapper" && sandboxPlan.wrapper) {
      const wrapped = sandboxPlan.wrapper.wrap({
        command: binary,
        args: chromiumArgs,
        env: childEnv,
        profileDir,
        allowedLoopbackPorts: startOpts.allowedLoopbackPorts,
      });
      spawnCommand = wrapped.command;
      spawnArgs = wrapped.args;
      spawnEnv = wrapped.env ?? childEnv;
    }

    const child = spawn(spawnCommand, [...spawnArgs], {
      stdio: ["ignore", "ignore", "pipe"],
      env: spawnEnv,
    });
    this.child = child;
    try {
      const browserWs = await waitForDebuggerUrl(child);
      const parsedBrowserWsPort = Number.parseInt(new URL(browserWs).port, 10);
      this.devtoolsPort =
        Number.isInteger(parsedBrowserWsPort) && parsedBrowserWsPort > 0
          ? parsedBrowserWsPort
          : null;
      const pageWs = await pageWebSocketUrl(browserWs);
      const primaryTargetId = pageTargetId(pageWs);
      const cdp = new CdpClient(pageWs);
      const browserCdp = new CdpClient(browserWs);
      await cdp.open();
      await browserCdp.open();
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("DOM.enable");
      const excludedPorts = () =>
        this.devtoolsPort !== null ? new Set([this.devtoolsPort]) : null;
      cdp.onEvent((method, params) => {
        if (method !== "Fetch.requestPaused") return;
        continueOrBlockPausedRequest(
          cdp,
          params,
          this.allowedLoopbackPorts,
          undefined,
          excludedPorts()
        );
      });
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      browserCdp.onEvent((method, params, sessionId) => {
        if (method === "Fetch.requestPaused") {
          continueOrBlockPausedRequest(
            browserCdp,
            params,
            this.allowedLoopbackPorts,
            sessionId,
            excludedPorts()
          );
          return;
        }
        if (method !== "Target.attachedToTarget") return;
        // Shared-worker Fetch.enable intercepts only when it is sent as soon as
        // the target attaches. Waiting on another target's setup lets the worker
        // run without interception. The loopback proxy still drops a LAN request,
        // and Chromium reports that failure as net::ERR_FAILED.
        void this.prepareAttachedTarget(browserCdp, params, primaryTargetId).catch(() => undefined);
      });
      await browserCdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: this.currentViewport.width,
        height: this.currentViewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      this.cdp = cdp;
      this.browserCdp = browserCdp;
      this.unavailableReason = null;
      this.currentUrl = "about:blank";
      this.currentTitle = null;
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

  async resize(width: number, height: number): Promise<HostedBrowserStatus> {
    const cdp = this.requireCdp();
    const nextWidth = clampViewportDim(
      width,
      HOSTED_BROWSER_VIEWPORT_MIN.width,
      HOSTED_BROWSER_VIEWPORT_MAX.width,
      this.currentViewport.width
    );
    const nextHeight = clampViewportDim(
      height,
      HOSTED_BROWSER_VIEWPORT_MIN.height,
      HOSTED_BROWSER_VIEWPORT_MAX.height,
      this.currentViewport.height
    );
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: nextWidth,
      height: nextHeight,
      deviceScaleFactor: 1,
      mobile: false,
    });
    this.currentViewport = { width: nextWidth, height: nextHeight };
    return this.status();
  }

  async navigate(url: string): Promise<HostedBrowserStatus> {
    const cdp = this.requireCdp();
    const parsed = confineHostedBrowserUrl(url);
    const targetPort = hostedBrowserPort(parsed);
    if (
      (this.devtoolsPort !== null && targetPort === this.devtoolsPort) ||
      (this.allowedLoopbackPorts !== null && !this.allowedLoopbackPorts.has(targetPort))
    ) {
      throw new Error(BROWSER_NAVIGATION_REFUSED);
    }
    await cdp.send("Page.navigate", { url: parsed.toString() });
    await this.waitForLoad();
    try {
      await this.assertLoopbackLocation();
    } catch (error) {
      await cdp.send("Page.navigate", { url: "about:blank" }).catch(() => undefined);
      this.currentUrl = "about:blank";
      this.currentTitle = null;
      throw error;
    }
    this.currentUrl = (await this.readLocation()) || parsed.toString();
    this.currentTitle = await this.readTitle().catch(() => null);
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

  async readTitle(): Promise<string | null> {
    const cdp = this.requireCdp();
    const evaluated = await cdp.send("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    });
    const value = (evaluated.result as { value?: string } | undefined)?.value;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  /** Refuse a frame or capture after the page left loopback or an allowed port, including by redirect. */
  async assertLoopbackLocation(): Promise<void> {
    const href = await this.readLocation();
    if (!href || href === "about:blank") return;
    const confined = confineHostedBrowserUrl(href);
    if (
      this.allowedLoopbackPorts !== null &&
      !this.allowedLoopbackPorts.has(hostedBrowserPort(confined))
    ) {
      throw new Error(BROWSER_NAVIGATION_REFUSED);
    }
  }

  private async waitForLoad(): Promise<void> {
    const cdp = this.requireCdp();
    const deadline = Date.now() + 15_000;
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

  /** A popup can leave the opener in the background, and the next screenshot then never returns. */
  private async capturePrimaryPage(
    cdp: CdpClient,
    params: Record<string, unknown>
  ): Promise<CdpResult> {
    await cdp.send("Page.bringToFront");
    return cdp.send("Page.captureScreenshot", params);
  }

  async frame(options?: { readonly maxBytes?: number }): Promise<HostedBrowserFrame> {
    await this.assertLoopbackLocation();
    const cdp = this.requireCdp();
    const maxBytes = Math.min(
      HOSTED_BROWSER_FRAME_MAX_BYTES,
      Math.max(1024, Math.floor(options?.maxBytes ?? HOSTED_BROWSER_FRAME_MAX_BYTES))
    );
    const qualities = [55, 40, 28, 18, 10] as const;
    let bytes: Buffer = Buffer.alloc(0);
    for (const quality of qualities) {
      const shot = await this.capturePrimaryPage(cdp, {
        format: "jpeg",
        quality,
        fromSurface: true,
      });
      const data = typeof shot.data === "string" ? shot.data : "";
      bytes = Buffer.from(data, "base64");
      if (bytes.byteLength <= maxBytes) break;
    }
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Preview frame exceeds the ${maxBytes}-byte size limit.`);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    this.currentUrl = (await this.readLocation().catch(() => "")) || this.currentUrl;
    this.currentTitle = await this.readTitle().catch(() => this.currentTitle);
    return {
      mimeType: "image/jpeg",
      bytes,
      sha256,
      width: this.currentViewport.width,
      height: this.currentViewport.height,
      url: this.currentUrl,
      title: this.currentTitle,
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
    const width = frameWidth > 0 ? frameWidth : this.currentViewport.width;
    const height = frameHeight > 0 ? frameHeight : this.currentViewport.height;
    return {
      x: (x / width) * this.currentViewport.width,
      y: (y / height) * this.currentViewport.height,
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
    const x = event.x ?? this.currentViewport.width / 2;
    const y = event.y ?? this.currentViewport.height / 2;
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX: 0,
      deltaY: event.deltaY,
    });
  }

  async captureFullPage(): Promise<HostedBrowserCapture> {
    await this.assertLoopbackLocation();
    const cdp = this.requireCdp();
    const href = (await this.readLocation()) || this.currentUrl || "about:blank";
    const shot = await this.capturePrimaryPage(cdp, {
      format: "png",
      fromSurface: true,
    });
    const pngBase64 = typeof shot.data === "string" ? shot.data : "";
    const title = (await this.readTitle().catch(() => null)) ?? "Preview page";
    return {
      url: href,
      selector: "document",
      html: `<title>${title.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</title>`,
      css: `width: ${this.currentViewport.width}px; height: ${this.currentViewport.height}px;`,
      pngBase64,
      box: {
        x: 0,
        y: 0,
        width: this.currentViewport.width,
        height: this.currentViewport.height,
      },
    };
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
    const shot = await this.capturePrimaryPage(cdp, {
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
    const proxy = this.proxy;
    this.proxy = null;
    if (proxy) {
      await proxy.close().catch(() => undefined);
    }
    const child = this.child;
    this.child = null;
    if (child) {
      child.stderr?.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(sigkillTimer);
            clearTimeout(hardTimer);
            child.off("exit", finish);
            child.off("close", finish);
            resolve();
          };
          child.once("exit", finish);
          child.once("close", finish);
          const sigkillTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                finish();
              }
            }
          }, 500);
          const hardTimer = setTimeout(finish, 2_500);
          try {
            child.kill("SIGTERM");
          } catch {
            finish();
          }
        });
      }
    }
    if (this.profileDir) {
      await rm(this.profileDir, { recursive: true, force: true }).catch(() => undefined);
      this.profileDir = null;
    }
    this.currentUrl = null;
    this.currentTitle = null;
    this.devtoolsPort = null;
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
