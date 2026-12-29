/**
 * T42d runner-side preview browser and managed dev-server controller.
 *
 * Security & resource invariants:
 * - Runs exclusively on the customer's computer (never on Ontologiql's servers).
 * - Browser and managed dev server are tracked as completely separate state objects,
 *   each with its own independent 30-minute idle auto-close timer.
 * - `startDevServer` verifies `expectedCommandHash` (SHA-256 of trimmed command) and
 *   refuses execution if the command changed after approval.
 * - Fresh empty Chromium profile inside runner private state (`~/.ClawQL/runner/preview-profiles`),
 *   deleted cleanly on close (zero customer cookies).
 * - Sandbox invariant via `HostedBrowserSession` + `preview-sandbox.ts` (never runs with neither sandbox).
 * - Navigation confined strictly to discovered loopback dev-server ports for this thread's worktree.
 * - Live frames flow ONLY through the dedicated in-memory `onFrame` callback (NEVER written to
 *   `~/.ClawQL/runner/outbox`, NEVER consuming thread `seq` numbers!), strictly <= 5 fps,
 *   <= 256 KiB, SHA-256 unchanged-frame deduped, and automatically paused after 10 seconds with
 *   no watcher activity (resuming on the next viewer request).
 * - Explicit Capture preserves the real image MIME type (`image/png` or `image/jpeg` on JPEG fallback)
 *   with matching `dataUrl` and `filename`, scrubbed for secrets.
 */
import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  managedDevServerRegistry,
  readManagedDevServerStatus,
  startManagedDevServer,
  stopManagedDevServers,
} from "./dev-server.js";
import {
  BROWSER_NAVIGATION_REFUSED,
  BROWSER_UNAVAILABLE_MESSAGE,
  HOSTED_BROWSER_VIEWPORT,
  HostedBrowserSession,
  confineHostedBrowserUrl,
  hostedBrowserPort,
  type HostedBrowserCapture,
  type HostedBrowserFrame,
  type HostedBrowserStartOptions,
  type HostedBrowserStatus,
} from "./hosted-browser.js";
import { discoverSessionListenPorts, type DiscoveredListenPort } from "./port-discovery.js";
import type { PreviewBrowserSandboxWrapper } from "./preview-sandbox.js";
import type { ConsoleRunnerPtyCommandWrapper } from "./pty.js";
import { ensureRunnerDir } from "./runner-files.js";
import { redactRunnerControlSecrets } from "./runner-session-control.js";
import {
  RUNNER_PREVIEW_CAPTURE_CSS_MAX_CHARS,
  RUNNER_PREVIEW_CAPTURE_HTML_MAX_CHARS,
  RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS,
  RUNNER_PREVIEW_FRAME_ENVELOPE_RAW_MAX_BYTES,
  RUNNER_PREVIEW_FRAME_MAX_BYTES,
  RUNNER_PREVIEW_IDLE_TIMEOUT_MS,
  RUNNER_PREVIEW_KEY_MAX_CHARS,
  RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS,
  RUNNER_PREVIEW_TITLE_MAX_CHARS,
  RUNNER_PREVIEW_TYPE_MAX_CHARS,
  RUNNER_PREVIEW_URL_MAX_CHARS,
  RUNNER_PREVIEW_VIEWPORT_HEIGHT_MAX,
  RUNNER_PREVIEW_VIEWPORT_HEIGHT_MIN,
  RUNNER_PREVIEW_VIEWPORT_WIDTH_MAX,
  RUNNER_PREVIEW_VIEWPORT_WIDTH_MIN,
  RUNNER_PREVIEW_WATCHER_PAUSE_MS,
  type PreviewBrowserInput,
  type PreviewBrowserStateResult,
  type PreviewCaptureMimeType,
  type PreviewCaptureResult,
  type PreviewCloseResult,
  type PreviewDevServerStartResult,
  type PreviewDevServerStateResult,
  type PreviewDiscoveredPortResult,
  type PreviewFramePayload,
  type PreviewStatusResult,
  type RunnerToConsoleEvent,
} from "./session-protocol.js";

export const RUNNER_PREVIEW_IDLE_CLOSED_REASON = "Preview closed after 30 minutes of inactivity.";
export const RUNNER_DEV_SERVER_IDLE_CLOSED_REASON =
  "Managed dev server stopped after 30 minutes of inactivity.";

/** Canonical SHA-256 hex digest of a stored dev server startCommand (shared by server & runner). */
export function hashPreviewStartCommand(command: string): string {
  return createHash("sha256").update(command.trim(), "utf8").digest("hex");
}

export type PreviewBrowserSessionLike = {
  readonly sessionId: string;
  readonly running: boolean;
  readonly profileDirPath?: string | null;
  status(): HostedBrowserStatus;
  start(options?: HostedBrowserStartOptions): Promise<HostedBrowserStatus>;
  setAllowedLoopbackPorts?(ports: readonly number[]): void;
  navigate(url: string): Promise<HostedBrowserStatus>;
  resize(width: number, height: number): Promise<HostedBrowserStatus>;
  frame(options?: { readonly maxBytes?: number }): Promise<HostedBrowserFrame>;
  input(event: PreviewBrowserInput): Promise<void>;
  assertLoopbackLocation(): Promise<void>;
  captureAt(input: {
    readonly x: number;
    readonly y: number;
    readonly frameWidth: number;
    readonly frameHeight: number;
  }): Promise<HostedBrowserCapture>;
  captureFullPage(): Promise<HostedBrowserCapture>;
  close(): Promise<void>;
};

export type RunnerPreviewController = {
  status(input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly requestFrame?: boolean;
  }): Promise<PreviewStatusResult>;
  start(input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
  }): Promise<PreviewStatusResult>;
  startDevServer(input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly command: string;
    readonly expectedCommandHash?: string;
  }): Promise<PreviewDevServerStartResult>;
  navigate(input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly url?: string;
    readonly port?: number;
  }): Promise<PreviewStatusResult>;
  input(input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly input: PreviewBrowserInput;
  }): Promise<{ readonly ok: true; readonly status: PreviewStatusResult }>;
  resize(input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly width: number;
    readonly height: number;
  }): Promise<PreviewStatusResult>;
  capture(input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly x?: number;
    readonly y?: number;
    readonly frameWidth?: number;
    readonly frameHeight?: number;
  }): Promise<PreviewCaptureResult>;
  close(input: {
    readonly sessionId: string;
    readonly target?: "all" | "browser" | "dev_server";
    readonly reason?: string;
  }): Promise<PreviewCloseResult>;
  closeAll(reason?: string): Promise<void>;
  /** Extend the 10-second watcher heartbeat and resume paused screenshot capture. */
  touchWatcher(sessionId: string): void;
  hasActive(sessionId?: string): boolean;
  hasActiveBrowser(sessionId?: string): boolean;
  hasActiveDevServer(sessionId?: string): boolean;
};

export type RunnerPreviewManagerOptions = {
  readonly env?: NodeJS.ProcessEnv;
  /** Minimum interval between emitted frames (clamped >= 200 ms, i.e. <= 5 fps). */
  readonly frameIntervalMs?: number;
  /** Auto-close timeout for idle preview browser (defaults to 30 min). */
  readonly idleTimeoutMs?: number;
  /** Auto-stop timeout for idle managed dev server (defaults to idleTimeoutMs / 30 min). */
  readonly devServerIdleTimeoutMs?: number;
  /** Pause screenshot capture after this many ms with no viewer activity (defaults to 10s). */
  readonly watcherPauseMs?: number;
  /** Max raw bytes per frame (clamped <= 180 KiB so payload stays strictly <= 256 KiB). */
  readonly maxFrameRawBytes?: number;
  /** Parent directory for fresh empty browser profiles (defaults to ~/.ClawQL/runner/preview-profiles). */
  readonly profileParentDir?: string;
  /** Optional outer sandbox wrapper for Chromium. */
  readonly outerBrowserSandbox?: PreviewBrowserSandboxWrapper | null;
  /** Optional sandbox wrapper for managed dev server commands. */
  readonly wrapDevServerCommand?: ConsoleRunnerPtyCommandWrapper;
  /** Ports excluded from discovery (e.g. runner's own port). */
  readonly excludePorts?: readonly number[];
  /** Lifecycle events (`preview.closed`) sent on the reliable event stream. */
  readonly emitEvent: (sessionId: string, event: RunnerToConsoleEvent) => void;
  /**
   * Dedicated in-memory frame push callback.
   * Frames MUST NEVER go into `~/.ClawQL/runner/outbox` or consume thread `seq`.
   */
  readonly onFrame?: (frame: PreviewFramePayload) => void;
  /** Test/runtime dependency injection hooks. */
  readonly createBrowserSession?: (sessionId: string) => PreviewBrowserSessionLike;
  readonly discoverPorts?: (input: {
    readonly workspaceRoot?: string | null;
    readonly excludePorts?: readonly number[];
  }) => Promise<readonly DiscoveredListenPort[]>;
  readonly startDevServerImpl?: (input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly command: string;
  }) => Promise<{ readonly pid: number; readonly ports: readonly DiscoveredListenPort[] }>;
  readonly stopDevServerImpl?: (input: {
    readonly sessionId: string;
  }) => Promise<{ readonly stoppedPids: readonly number[]; readonly command: string | null }>;
  readonly nowMs?: () => number;
};

type ManagedBrowserEntry = {
  readonly sessionId: string;
  readonly previewId: string;
  readonly workspaceRoot: string;
  readonly browser: PreviewBrowserSessionLike;
  readonly startedAt: string;
  lastActivityAt: string;
  idleDeadlineAt: string;
  frameSeq: number;
  lastSentSha256: string | null;
  lastEmitMs: number;
  lastWatcherActivityMs: number;
  paused: boolean;
  capturing: boolean;
  frameTimer: ReturnType<typeof setInterval> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closedEmitted: boolean;
};

type ManagedDevServerEntry = {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly pid: number;
  port: number | null;
  readonly commandHash: string;
  readonly startedAt: string;
  lastActivityAt: string;
  idleDeadlineAt: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

function clampDim(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function scrubOptionalText(value: string | null | undefined, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = redactRunnerControlSecrets(value).trim();
  return trimmed ? trimmed.slice(0, maxChars) : null;
}

function sanitizePorts(ports: readonly DiscoveredListenPort[]): PreviewDiscoveredPortResult[] {
  return ports.map((row) => ({
    port: row.port,
    address: row.address,
    pid: row.pid,
    cwd: row.cwd ? redactRunnerControlSecrets(basename(row.cwd)).slice(0, 500) : null,
    url: `http://127.0.0.1:${row.port}/`,
  }));
}

function validatePreviewInput(event: PreviewBrowserInput): PreviewBrowserInput {
  if (event.kind === "click") {
    if (
      !Number.isFinite(event.x) ||
      !Number.isFinite(event.y) ||
      !Number.isFinite(event.frameWidth) ||
      !Number.isFinite(event.frameHeight) ||
      event.frameWidth <= 0 ||
      event.frameHeight <= 0
    ) {
      throw new Error("Invalid click coordinates.");
    }
    return event;
  }
  if (event.kind === "type") {
    if (event.text.length > RUNNER_PREVIEW_TYPE_MAX_CHARS) {
      throw new Error(
        `Typed preview text is too large. The limit is ${RUNNER_PREVIEW_TYPE_MAX_CHARS} characters.`
      );
    }
    return event;
  }
  if (event.kind === "key") {
    if (!event.key.trim() || event.key.length > RUNNER_PREVIEW_KEY_MAX_CHARS) {
      throw new Error("Invalid preview key input.");
    }
    return event;
  }
  if (!Number.isFinite(event.deltaY)) {
    throw new Error("Invalid scroll delta.");
  }
  return event;
}

export function createRunnerPreviewManager(
  options: RunnerPreviewManagerOptions
): RunnerPreviewController {
  const env = options.env ?? process.env;
  const devOwner = {};
  const devRegistry = managedDevServerRegistry(devOwner);
  const browsers = new Map<string, ManagedBrowserEntry>();
  const devServers = new Map<string, ManagedDevServerEntry>();

  // Enforce <= 5 fps strictly (min 200 ms between frames).
  const frameIntervalMs = Math.max(
    RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS,
    Math.floor(options.frameIntervalMs ?? RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS)
  );
  const browserIdleTimeoutMs = Math.max(
    10,
    Math.floor(options.idleTimeoutMs ?? RUNNER_PREVIEW_IDLE_TIMEOUT_MS)
  );
  const devServerIdleTimeoutMs = Math.max(
    10,
    Math.floor(options.devServerIdleTimeoutMs ?? browserIdleTimeoutMs)
  );
  const watcherPauseMs = Math.max(
    50,
    Math.floor(options.watcherPauseMs ?? RUNNER_PREVIEW_WATCHER_PAUSE_MS)
  );
  // Enforce both raw 256 KiB cap and envelope-safe raw cap.
  const maxFrameRawBytes = Math.min(
    RUNNER_PREVIEW_FRAME_MAX_BYTES,
    RUNNER_PREVIEW_FRAME_ENVELOPE_RAW_MAX_BYTES,
    Math.max(
      1024,
      Math.floor(options.maxFrameRawBytes ?? RUNNER_PREVIEW_FRAME_ENVELOPE_RAW_MAX_BYTES)
    )
  );
  const nowMs = options.nowMs ?? (() => Date.now());
  const discoverPorts = options.discoverPorts ?? discoverSessionListenPorts;
  const createBrowser = options.createBrowserSession ?? ((id) => new HostedBrowserSession(id));

  const resolveProfileParentDir = (): string => {
    if (options.profileParentDir?.trim()) return options.profileParentDir.trim();
    return join(ensureRunnerDir(env), "preview-profiles");
  };

  const clearBrowserTimers = (entry: ManagedBrowserEntry): void => {
    if (entry.frameTimer) {
      clearInterval(entry.frameTimer);
      entry.frameTimer = null;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };

  const clearDevServerTimer = (entry: ManagedDevServerEntry): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };

  const emitBrowserClosedOnce = (entry: ManagedBrowserEntry, reason: string | null): void => {
    if (entry.closedEmitted) return;
    entry.closedEmitted = true;
    clearBrowserTimers(entry);
    if (browsers.get(entry.sessionId) === entry) {
      browsers.delete(entry.sessionId);
    }
    options.emitEvent(entry.sessionId, {
      type: "preview.closed",
      previewId: entry.previewId,
      reason: scrubOptionalText(reason, 300),
    });
  };

  const closeBrowserEntry = async (
    sessionId: string,
    reason: string | null
  ): Promise<{ readonly closed: boolean; readonly previewId: string | null }> => {
    const entry = browsers.get(sessionId);
    const previewId = entry?.previewId ?? null;
    if (!entry) return { closed: false, previewId: null };
    clearBrowserTimers(entry);
    if (browsers.get(sessionId) === entry) {
      browsers.delete(sessionId);
    }
    const profilePath = entry.browser.profileDirPath ?? null;
    await entry.browser.close().catch(() => undefined);
    if (profilePath) {
      await rm(profilePath, { recursive: true, force: true }).catch(() => undefined);
    }
    emitBrowserClosedOnce(entry, reason);
    return { closed: true, previewId };
  };

  const closeDevServerEntry = async (sessionId: string): Promise<boolean> => {
    const entry = devServers.get(sessionId);
    if (entry) {
      clearDevServerTimer(entry);
      devServers.delete(sessionId);
    }
    const stopped = options.stopDevServerImpl
      ? await options.stopDevServerImpl({ sessionId }).catch(() => ({
          stoppedPids: [],
          command: null,
        }))
      : await stopManagedDevServers({ registry: devRegistry, sessionId }).catch(() => ({
          stoppedPids: [],
          command: null,
        }));
    return Boolean(entry) || stopped.stoppedPids.length > 0 || stopped.command !== null;
  };

  const armBrowserIdleTimer = (entry: ManagedBrowserEntry): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.closedEmitted) return;
    const now = nowMs();
    entry.lastActivityAt = new Date(now).toISOString();
    entry.idleDeadlineAt = new Date(now + browserIdleTimeoutMs).toISOString();
    entry.idleTimer = setTimeout(() => {
      if (browsers.get(entry.sessionId) !== entry) return;
      void closeBrowserEntry(entry.sessionId, RUNNER_PREVIEW_IDLE_CLOSED_REASON);
    }, browserIdleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const armDevServerIdleTimer = (entry: ManagedDevServerEntry): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const now = nowMs();
    entry.lastActivityAt = new Date(now).toISOString();
    entry.idleDeadlineAt = new Date(now + devServerIdleTimeoutMs).toISOString();
    entry.idleTimer = setTimeout(() => {
      if (devServers.get(entry.sessionId) !== entry) return;
      void closeDevServerEntry(entry.sessionId);
    }, devServerIdleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const maybeEmitFrame = async (entry: ManagedBrowserEntry, force = false): Promise<boolean> => {
    if (entry.closedEmitted || !entry.browser.running || entry.capturing) return false;
    const now = nowMs();
    // Item 6: pause screenshots automatically after 10 seconds with no watcher activity.
    if (!force && now - entry.lastWatcherActivityMs >= watcherPauseMs) {
      entry.paused = true;
      return false;
    }
    entry.paused = false;
    if (entry.lastEmitMs > 0 && now - entry.lastEmitMs < frameIntervalMs) {
      return false;
    }
    entry.capturing = true;
    try {
      const frame = await entry.browser.frame({ maxBytes: maxFrameRawBytes });
      if (entry.closedEmitted) return false;
      if (
        frame.bytes.byteLength === 0 ||
        frame.bytes.byteLength > RUNNER_PREVIEW_FRAME_MAX_BYTES ||
        frame.bytes.byteLength > maxFrameRawBytes
      ) {
        return false;
      }
      const sha256 = frame.sha256 || createHash("sha256").update(frame.bytes).digest("hex");
      if (!force && entry.lastSentSha256 === sha256) {
        return false;
      }
      entry.lastSentSha256 = sha256;
      entry.lastEmitMs = nowMs();
      entry.frameSeq += 1;
      const payload: PreviewFramePayload = {
        sessionId: entry.sessionId,
        previewId: entry.previewId,
        frameSeq: entry.frameSeq,
        mimeType: "image/jpeg",
        dataBase64: frame.bytes.toString("base64"),
        sha256,
        width: frame.width,
        height: frame.height,
        url: scrubOptionalText(frame.url, RUNNER_PREVIEW_URL_MAX_CHARS),
        title: scrubOptionalText(frame.title, RUNNER_PREVIEW_TITLE_MAX_CHARS),
      };
      // Item 2: frames go ONLY through the dedicated in-memory push callback — never outbox/disk/seq.
      options.onFrame?.(payload);
      return true;
    } catch {
      return false;
    } finally {
      entry.capturing = false;
    }
  };

  const startFrameLoop = (entry: ManagedBrowserEntry): void => {
    if (entry.frameTimer || entry.closedEmitted) return;
    entry.frameTimer = setInterval(() => {
      void maybeEmitFrame(entry, false);
    }, frameIntervalMs);
    entry.frameTimer.unref?.();
  };

  const buildStatus = async (input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly browserEntry: ManagedBrowserEntry | undefined;
  }): Promise<PreviewStatusResult> => {
    const devEntry = devServers.get(input.sessionId);
    const osDevStatus = options.startDevServerImpl
      ? {
          running: Boolean(devEntry),
          pid: devEntry?.pid ?? null,
          command: null,
          ports: [] as readonly DiscoveredListenPort[],
        }
      : await readManagedDevServerStatus({
          registry: devRegistry,
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
        });
    if (devEntry && !osDevStatus.running) {
      clearDevServerTimer(devEntry);
      devServers.delete(input.sessionId);
    }
    const liveDevEntry = devServers.get(input.sessionId);
    const discovered = await discoverPorts({
      workspaceRoot: input.workspaceRoot,
      excludePorts: options.excludePorts,
    });
    const mergedPorts = sanitizePorts(discovered.length > 0 ? discovered : osDevStatus.ports);
    // Dynamically keep the active browser's per-worktree allowed loopback ports in sync.
    if (input.browserEntry && input.browserEntry.browser.running) {
      input.browserEntry.browser.setAllowedLoopbackPorts?.(mergedPorts.map((row) => row.port));
    }
    if (liveDevEntry && mergedPorts[0]?.port) {
      liveDevEntry.port = mergedPorts[0].port;
    }
    const browserStatus = input.browserEntry?.browser.status();
    const browserOpen = Boolean(input.browserEntry && browserStatus?.running);
    const viewport = browserStatus?.viewport ?? {
      width: HOSTED_BROWSER_VIEWPORT.width,
      height: HOSTED_BROWSER_VIEWPORT.height,
    };
    const url = scrubOptionalText(browserStatus?.url ?? null, RUNNER_PREVIEW_URL_MAX_CHARS);
    const title = scrubOptionalText(browserStatus?.title ?? null, RUNNER_PREVIEW_TITLE_MAX_CHARS);

    const browserState: PreviewBrowserStateResult = {
      open: browserOpen,
      previewId: input.browserEntry?.previewId ?? null,
      url,
      title,
      viewport,
      paused: input.browserEntry?.paused ?? false,
      sandboxMode: browserStatus?.sandboxMode ?? null,
      startedAt: input.browserEntry?.startedAt ?? null,
      lastActivityAt: input.browserEntry?.lastActivityAt ?? null,
      idleDeadlineAt: input.browserEntry?.idleDeadlineAt ?? null,
      frameSeq: input.browserEntry?.frameSeq ?? 0,
    };
    const devServerState: PreviewDevServerStateResult = {
      running: Boolean(liveDevEntry && osDevStatus.running),
      pid: osDevStatus.running ? (liveDevEntry?.pid ?? osDevStatus.pid) : null,
      port: osDevStatus.running ? (liveDevEntry?.port ?? mergedPorts[0]?.port ?? null) : null,
      commandHash: liveDevEntry?.commandHash ?? null,
      startedAt: liveDevEntry?.startedAt ?? null,
      lastActivityAt: liveDevEntry?.lastActivityAt ?? null,
      idleDeadlineAt: liveDevEntry?.idleDeadlineAt ?? null,
    };
    return {
      previewId: browserState.previewId,
      available: browserStatus ? browserStatus.available : true,
      running: browserState.open,
      url: browserState.url,
      title: browserState.title,
      viewport: browserState.viewport,
      reason: scrubOptionalText(browserStatus?.reason ?? null, 300),
      sandboxMode: browserState.sandboxMode,
      ports: mergedPorts,
      devServerRunning: devServerState.running,
      devServerPid: devServerState.pid,
      frameSeq: browserState.frameSeq,
      browser: browserState,
      devServer: devServerState,
    };
  };

  const requireRunningBrowser = (sessionId: string): ManagedBrowserEntry => {
    const entry = browsers.get(sessionId);
    if (!entry || !entry.browser.running || entry.closedEmitted) {
      throw new Error("preview_closed: Preview browser is not running.");
    }
    return entry;
  };

  const touchWatcherNow = (sessionId: string): void => {
    const entry = browsers.get(sessionId);
    if (!entry || !entry.browser.running || entry.closedEmitted) return;
    const wasPaused = entry.paused;
    entry.lastWatcherActivityMs = nowMs();
    entry.paused = false;
    if (wasPaused) {
      void maybeEmitFrame(entry, false);
    }
  };

  return {
    async status(input) {
      const browserEntry = browsers.get(input.sessionId);
      if (browserEntry && browserEntry.browser.running) {
        if (input.requestFrame) {
          browserEntry.lastWatcherActivityMs = nowMs();
          browserEntry.paused = false;
          armBrowserIdleTimer(browserEntry);
          await maybeEmitFrame(browserEntry, true);
        }
      }
      return buildStatus({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        browserEntry,
      });
    },

    async start(input) {
      const viewport = {
        width: clampDim(
          input.viewportWidth,
          RUNNER_PREVIEW_VIEWPORT_WIDTH_MIN,
          RUNNER_PREVIEW_VIEWPORT_WIDTH_MAX,
          HOSTED_BROWSER_VIEWPORT.width
        ),
        height: clampDim(
          input.viewportHeight,
          RUNNER_PREVIEW_VIEWPORT_HEIGHT_MIN,
          RUNNER_PREVIEW_VIEWPORT_HEIGHT_MAX,
          HOSTED_BROWSER_VIEWPORT.height
        ),
      };

      const existing = browsers.get(input.sessionId);
      if (existing && existing.browser.running && !existing.closedEmitted) {
        existing.lastWatcherActivityMs = nowMs();
        existing.paused = false;
        armBrowserIdleTimer(existing);
        if (input.viewportWidth !== undefined || input.viewportHeight !== undefined) {
          await existing.browser.resize(viewport.width, viewport.height);
        }
        await maybeEmitFrame(existing, true);
        return buildStatus({
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
          browserEntry: existing,
        });
      }
      if (existing) {
        clearBrowserTimers(existing);
        await existing.browser.close().catch(() => undefined);
        browsers.delete(input.sessionId);
      }

      const initialDiscovered = await discoverPorts({
        workspaceRoot: input.workspaceRoot,
        excludePorts: options.excludePorts,
      });
      const initialAllowedPorts = initialDiscovered.map((row) => row.port);

      const browser = createBrowser(input.sessionId);
      const started = await browser.start({
        env,
        profileParentDir: resolveProfileParentDir(),
        outerSandbox: options.outerBrowserSandbox ?? null,
        allowedLoopbackPorts: initialAllowedPorts,
        viewport,
      });
      if (!started.available || !started.running) {
        await browser.close().catch(() => undefined);
        throw new Error(started.reason || BROWSER_UNAVAILABLE_MESSAGE);
      }

      const now = nowMs();
      const nowIso = new Date(now).toISOString();
      const entry: ManagedBrowserEntry = {
        sessionId: input.sessionId,
        previewId: `prv_${randomBytes(6).toString("hex")}`,
        workspaceRoot: input.workspaceRoot,
        browser,
        startedAt: nowIso,
        lastActivityAt: nowIso,
        idleDeadlineAt: new Date(now + browserIdleTimeoutMs).toISOString(),
        frameSeq: 0,
        lastSentSha256: null,
        lastEmitMs: 0,
        lastWatcherActivityMs: now,
        paused: false,
        capturing: false,
        frameTimer: null,
        idleTimer: null,
        closedEmitted: false,
      };
      browsers.set(input.sessionId, entry);
      armBrowserIdleTimer(entry);
      startFrameLoop(entry);
      await maybeEmitFrame(entry, true);
      return buildStatus({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        browserEntry: entry,
      });
    },

    async startDevServer(input) {
      const command = input.command.trim();
      const actualHash = hashPreviewStartCommand(command);
      if (input.expectedCommandHash !== undefined) {
        const expected = input.expectedCommandHash.trim().toLowerCase();
        if (!expected || expected !== actualHash) {
          throw new Error(
            "command_changed: The stored start command changed after approval. Review the command and approve again."
          );
        }
      }
      const started = options.startDevServerImpl
        ? await options.startDevServerImpl({
            orgId: input.orgId,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            command,
          })
        : await startManagedDevServer({
            registry: devRegistry,
            orgId: input.orgId,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            command,
            wrapCommand: options.wrapDevServerCommand,
            env,
          }).then((res) => ({ pid: res.record.pid, ports: res.ports }));

      const existing = devServers.get(input.sessionId);
      if (existing) clearDevServerTimer(existing);
      const now = nowMs();
      const nowIso = new Date(now).toISOString();
      const ports = sanitizePorts(started.ports);
      const liveBrowser = browsers.get(input.sessionId);
      if (liveBrowser && liveBrowser.browser.running) {
        const discoveredNow = await discoverPorts({
          workspaceRoot: input.workspaceRoot,
          excludePorts: options.excludePorts,
        });
        const allowedPorts = [
          ...new Set([...ports.map((row) => row.port), ...discoveredNow.map((row) => row.port)]),
        ];
        liveBrowser.browser.setAllowedLoopbackPorts?.(allowedPorts);
      }
      const entry: ManagedDevServerEntry = {
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        pid: started.pid,
        port: ports[0]?.port ?? null,
        commandHash: actualHash,
        startedAt: nowIso,
        lastActivityAt: nowIso,
        idleDeadlineAt: new Date(now + devServerIdleTimeoutMs).toISOString(),
        idleTimer: null,
      };
      devServers.set(input.sessionId, entry);
      armDevServerIdleTimer(entry);
      return {
        running: true,
        pid: entry.pid,
        port: entry.port,
        commandHash: actualHash,
        startedAt: entry.startedAt,
        lastActivityAt: entry.lastActivityAt,
        idleDeadlineAt: entry.idleDeadlineAt,
        ports,
      };
    },

    async navigate(input) {
      const entry = requireRunningBrowser(input.sessionId);
      entry.lastWatcherActivityMs = nowMs();
      entry.paused = false;
      armBrowserIdleTimer(entry);
      const devEntry = devServers.get(input.sessionId);
      if (devEntry) armDevServerIdleTimer(devEntry);

      let confined: URL;
      if (typeof input.url === "string" && input.url.trim()) {
        confined = confineHostedBrowserUrl(input.url.trim());
      } else if (typeof input.port === "number" && Number.isFinite(input.port)) {
        confined = confineHostedBrowserUrl(`http://127.0.0.1:${Math.floor(input.port)}/`);
      } else {
        throw new Error("A discovered loopback port or URL is required.");
      }
      if (
        typeof input.port === "number" &&
        hostedBrowserPort(confined) !== Math.floor(input.port)
      ) {
        throw new Error(BROWSER_NAVIGATION_REFUSED);
      }
      const ports = await discoverPorts({
        workspaceRoot: input.workspaceRoot,
        excludePorts: options.excludePorts,
      });
      entry.browser.setAllowedLoopbackPorts?.(ports.map((row) => row.port));
      const targetPort = hostedBrowserPort(confined);
      if (!ports.some((row) => row.port === targetPort)) {
        throw new Error(
          "port_not_discovered: Open a discovered server from the list. The browser does not guess ports."
        );
      }
      await entry.browser.navigate(confined.toString());
      await maybeEmitFrame(entry, false);
      return buildStatus({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        browserEntry: entry,
      });
    },

    async input(input) {
      const entry = requireRunningBrowser(input.sessionId);
      entry.lastWatcherActivityMs = nowMs();
      entry.paused = false;
      armBrowserIdleTimer(entry);
      const devEntry = devServers.get(input.sessionId);
      if (devEntry) armDevServerIdleTimer(devEntry);

      const validated = validatePreviewInput(input.input);
      await entry.browser.input(validated);
      await entry.browser.assertLoopbackLocation();
      await maybeEmitFrame(entry, false);
      return {
        ok: true,
        status: await buildStatus({
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
          browserEntry: entry,
        }),
      };
    },

    async resize(input) {
      const entry = requireRunningBrowser(input.sessionId);
      entry.lastWatcherActivityMs = nowMs();
      entry.paused = false;
      armBrowserIdleTimer(entry);
      const width = clampDim(
        input.width,
        RUNNER_PREVIEW_VIEWPORT_WIDTH_MIN,
        RUNNER_PREVIEW_VIEWPORT_WIDTH_MAX,
        HOSTED_BROWSER_VIEWPORT.width
      );
      const height = clampDim(
        input.height,
        RUNNER_PREVIEW_VIEWPORT_HEIGHT_MIN,
        RUNNER_PREVIEW_VIEWPORT_HEIGHT_MAX,
        HOSTED_BROWSER_VIEWPORT.height
      );
      await entry.browser.resize(width, height);
      await maybeEmitFrame(entry, false);
      return buildStatus({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        browserEntry: entry,
      });
    },

    async capture(input) {
      const entry = requireRunningBrowser(input.sessionId);
      entry.lastWatcherActivityMs = nowMs();
      entry.paused = false;
      armBrowserIdleTimer(entry);
      await entry.browser.assertLoopbackLocation();
      const rawCapture =
        typeof input.x === "number" &&
        typeof input.y === "number" &&
        Number.isFinite(input.x) &&
        Number.isFinite(input.y)
          ? await entry.browser.captureAt({
              x: input.x,
              y: input.y,
              frameWidth:
                typeof input.frameWidth === "number" && input.frameWidth > 0
                  ? input.frameWidth
                  : entry.browser.status().viewport.width,
              frameHeight:
                typeof input.frameHeight === "number" && input.frameHeight > 0
                  ? input.frameHeight
                  : entry.browser.status().viewport.height,
            })
          : await entry.browser.captureFullPage();

      // Item 7: store and report the REAL MIME type, dataUrl, and filename when falling back to JPEG!
      let mimeType: PreviewCaptureMimeType = "image/png";
      let imageBase64 = rawCapture.pngBase64;
      if (imageBase64.length > RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS) {
        const compact = await entry.browser.frame({ maxBytes: 120 * 1024 });
        imageBase64 = compact.bytes.toString("base64");
        mimeType = "image/jpeg";
      }
      const boundedBase64 = imageBase64.slice(0, RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS);
      const filename = mimeType === "image/jpeg" ? "preview-capture.jpg" : "preview-capture.png";
      const dataUrl = `data:${mimeType};base64,${boundedBase64}`;

      return {
        url: scrubOptionalText(rawCapture.url, RUNNER_PREVIEW_URL_MAX_CHARS) ?? "about:blank",
        selector: scrubOptionalText(rawCapture.selector, 500) ?? "document",
        html: redactRunnerControlSecrets(rawCapture.html).slice(
          0,
          RUNNER_PREVIEW_CAPTURE_HTML_MAX_CHARS
        ),
        css: redactRunnerControlSecrets(rawCapture.css).slice(
          0,
          RUNNER_PREVIEW_CAPTURE_CSS_MAX_CHARS
        ),
        mimeType,
        filename,
        dataUrl,
        pngBase64: boundedBase64,
        box: rawCapture.box,
      };
    },

    async close(input) {
      const target = input.target ?? "all";
      const reason = input.reason?.trim() || "Preview closed.";
      const browserRes =
        target === "all" || target === "browser"
          ? await closeBrowserEntry(input.sessionId, reason)
          : { closed: false, previewId: null };
      const devServerStopped =
        target === "all" || target === "dev_server"
          ? await closeDevServerEntry(input.sessionId)
          : false;
      return {
        closed: browserRes.closed || devServerStopped,
        previewId: browserRes.previewId,
        devServerStopped,
      };
    },

    async closeAll(reason = "Computer disconnected.") {
      const sessionIds = new Set<string>([
        ...browsers.keys(),
        ...devServers.keys(),
        ...devRegistry.keys(),
      ]);
      for (const sessionId of sessionIds) {
        await closeBrowserEntry(sessionId, reason);
        await closeDevServerEntry(sessionId);
      }
    },

    touchWatcher(sessionId) {
      touchWatcherNow(sessionId);
    },

    hasActiveBrowser(sessionId) {
      if (sessionId !== undefined) {
        const entry = browsers.get(sessionId);
        return Boolean(entry && entry.browser.running && !entry.closedEmitted);
      }
      for (const entry of browsers.values()) {
        if (entry.browser.running && !entry.closedEmitted) return true;
      }
      return false;
    },

    hasActiveDevServer(sessionId) {
      if (sessionId !== undefined) {
        return devServers.has(sessionId);
      }
      return devServers.size > 0;
    },

    hasActive(sessionId) {
      return this.hasActiveBrowser(sessionId) || this.hasActiveDevServer(sessionId);
    },
  };
}
