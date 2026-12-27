/**
 * T42d runner-side preview browser and managed dev-server controller.
 *
 * Security & resource invariants:
 * - Runs exclusively on the customer's computer (never on Ontologiql's servers).
 * - Fresh empty Chromium profile inside runner private state (`~/.ClawQL/runner/preview-profiles`),
 *   deleted cleanly on close (zero customer cookies).
 * - Sandbox invariant via `HostedBrowserSession` + `preview-sandbox.ts` (never runs with neither sandbox).
 * - Navigation confined strictly to discovered loopback dev-server ports for this thread's worktree.
 * - Frame streaming strictly <= 5 fps (min 200 ms interval), <= 256 KiB raw & envelope cap,
 *   and SHA-256 unchanged-frame dedupe (sends 0 frames when nothing changes).
 * - Every URL, title, error, and explicit capture payload is secret-scrubbed and size-limited.
 * - Clean teardown (browser + dev server + empty profile) on close, thread close, disconnect, or 30-min idle.
 */
import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";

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
  type PreviewBrowserInput,
  type PreviewCaptureResult,
  type PreviewCloseResult,
  type PreviewDevServerStartResult,
  type PreviewDiscoveredPortResult,
  type PreviewStatusResult,
  type RunnerToConsoleEvent,
} from "./session-protocol.js";

export const RUNNER_PREVIEW_IDLE_CLOSED_REASON = "Preview closed after 30 minutes of inactivity.";

export type PreviewBrowserSessionLike = {
  readonly sessionId: string;
  readonly running: boolean;
  readonly profileDirPath?: string | null;
  status(): HostedBrowserStatus;
  start(options?: HostedBrowserStartOptions): Promise<HostedBrowserStatus>;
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
    readonly startCommand?: string;
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
  }): Promise<PreviewStatusResult>;
  startDevServer(input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly command: string;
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
    readonly reason?: string;
  }): Promise<PreviewCloseResult>;
  closeAll(reason?: string): Promise<void>;
  hasActive(sessionId?: string): boolean;
};

export type RunnerPreviewManagerOptions = {
  readonly env?: NodeJS.ProcessEnv;
  /** Minimum interval between emitted frames (clamped >= 200 ms, i.e. <= 5 fps). */
  readonly frameIntervalMs?: number;
  /** Auto-close timeout for idle previews (defaults to 30 min). */
  readonly idleTimeoutMs?: number;
  /** Max raw bytes per frame (clamped <= 180 KiB so base64 envelope stays <= 256 KiB). */
  readonly maxFrameRawBytes?: number;
  /** Parent directory for fresh empty browser profiles (defaults to ~/.ClawQL/runner/preview-profiles). */
  readonly profileParentDir?: string;
  /** Optional outer sandbox wrapper for Chromium. */
  readonly outerBrowserSandbox?: PreviewBrowserSandboxWrapper | null;
  /** Optional sandbox wrapper for managed dev server commands. */
  readonly wrapDevServerCommand?: ConsoleRunnerPtyCommandWrapper;
  /** Ports excluded from discovery (e.g. runner's own port). */
  readonly excludePorts?: readonly number[];
  readonly emitEvent: (sessionId: string, event: RunnerToConsoleEvent) => void;
  /** Test/runtime dependency injection hooks. */
  readonly createBrowserSession?: (sessionId: string) => PreviewBrowserSessionLike;
  readonly discoverPorts?: (input: {
    readonly workspaceRoot?: string | null;
    readonly excludePorts?: readonly number[];
  }) => Promise<readonly DiscoveredListenPort[]>;
  readonly nowMs?: () => number;
};

type ManagedPreview = {
  readonly sessionId: string;
  readonly previewId: string;
  readonly workspaceRoot: string;
  readonly browser: PreviewBrowserSessionLike;
  frameSeq: number;
  lastSentSha256: string | null;
  lastEmitMs: number;
  capturing: boolean;
  frameTimer: ReturnType<typeof setInterval> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closedEmitted: boolean;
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
    cwd: row.cwd ? redactRunnerControlSecrets(row.cwd).slice(0, 500) : null,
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
  const managed = new Map<string, ManagedPreview>();
  // Enforce <= 5 fps strictly (min 200 ms between frames).
  const frameIntervalMs = Math.max(
    RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS,
    Math.floor(options.frameIntervalMs ?? RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS)
  );
  const idleTimeoutMs = Math.max(
    10,
    Math.floor(options.idleTimeoutMs ?? RUNNER_PREVIEW_IDLE_TIMEOUT_MS)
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

  const clearTimers = (entry: ManagedPreview): void => {
    if (entry.frameTimer) {
      clearInterval(entry.frameTimer);
      entry.frameTimer = null;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };

  const emitClosedOnce = (entry: ManagedPreview, reason: string | null): void => {
    if (entry.closedEmitted) return;
    entry.closedEmitted = true;
    clearTimers(entry);
    if (managed.get(entry.sessionId) === entry) {
      managed.delete(entry.sessionId);
    }
    options.emitEvent(entry.sessionId, {
      type: "preview.closed",
      previewId: entry.previewId,
      reason: scrubOptionalText(reason, 300),
    });
  };

  const closeEntry = async (
    sessionId: string,
    reason: string | null
  ): Promise<PreviewCloseResult> => {
    const entry = managed.get(sessionId);
    const previewId = entry?.previewId ?? null;
    if (entry) {
      clearTimers(entry);
      if (managed.get(sessionId) === entry) {
        managed.delete(sessionId);
      }
      const profilePath = entry.browser.profileDirPath ?? null;
      await entry.browser.close().catch(() => undefined);
      if (profilePath) {
        await rm(profilePath, { recursive: true, force: true }).catch(() => undefined);
      }
      emitClosedOnce(entry, reason);
    }
    const stopped = await stopManagedDevServers({ registry: devRegistry, sessionId }).catch(() => ({
      stoppedPids: [],
      command: null,
    }));
    const devServerStopped = stopped.stoppedPids.length > 0 || stopped.command !== null;
    return {
      closed: Boolean(entry) || devServerStopped,
      previewId,
      devServerStopped,
    };
  };

  const armIdleTimer = (entry: ManagedPreview): void => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.closedEmitted) return;
    entry.idleTimer = setTimeout(() => {
      if (managed.get(entry.sessionId) !== entry) return;
      void closeEntry(entry.sessionId, RUNNER_PREVIEW_IDLE_CLOSED_REASON);
    }, idleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const maybeEmitFrame = async (entry: ManagedPreview, force = false): Promise<boolean> => {
    if (entry.closedEmitted || !entry.browser.running || entry.capturing) return false;
    const now = nowMs();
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
      options.emitEvent(entry.sessionId, {
        type: "preview.frame",
        previewId: entry.previewId,
        frameSeq: entry.frameSeq,
        mimeType: "image/jpeg",
        dataBase64: frame.bytes.toString("base64"),
        sha256,
        width: frame.width,
        height: frame.height,
        url: scrubOptionalText(frame.url, RUNNER_PREVIEW_URL_MAX_CHARS),
        title: scrubOptionalText(frame.title, RUNNER_PREVIEW_TITLE_MAX_CHARS),
      });
      return true;
    } catch {
      return false;
    } finally {
      entry.capturing = false;
    }
  };

  const startFrameLoop = (entry: ManagedPreview): void => {
    if (entry.frameTimer || entry.closedEmitted) return;
    entry.frameTimer = setInterval(() => {
      void maybeEmitFrame(entry, false);
    }, frameIntervalMs);
    entry.frameTimer.unref?.();
  };

  const buildStatus = async (input: {
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly entry: ManagedPreview | undefined;
  }): Promise<PreviewStatusResult> => {
    const devStatus = await readManagedDevServerStatus({
      registry: devRegistry,
      sessionId: input.sessionId,
      workspaceRoot: input.workspaceRoot,
    });
    const discovered = await discoverPorts({
      workspaceRoot: input.workspaceRoot,
      excludePorts: options.excludePorts,
    });
    const mergedPorts = sanitizePorts(discovered.length > 0 ? discovered : devStatus.ports);
    const browserStatus = input.entry?.browser.status();
    return {
      previewId: input.entry?.previewId ?? null,
      available: browserStatus ? browserStatus.available : true,
      running: Boolean(input.entry && browserStatus?.running),
      url: scrubOptionalText(browserStatus?.url ?? null, RUNNER_PREVIEW_URL_MAX_CHARS),
      title: scrubOptionalText(browserStatus?.title ?? null, RUNNER_PREVIEW_TITLE_MAX_CHARS),
      viewport: browserStatus?.viewport ?? {
        width: HOSTED_BROWSER_VIEWPORT.width,
        height: HOSTED_BROWSER_VIEWPORT.height,
      },
      reason: scrubOptionalText(browserStatus?.reason ?? null, 300),
      sandboxMode: browserStatus?.sandboxMode ?? null,
      ports: mergedPorts,
      devServerRunning: devStatus.running,
      devServerPid: devStatus.pid,
      frameSeq: input.entry?.frameSeq ?? 0,
    };
  };

  const requireRunningEntry = (sessionId: string): ManagedPreview => {
    const entry = managed.get(sessionId);
    if (!entry || !entry.browser.running || entry.closedEmitted) {
      throw new Error("preview_closed: Preview browser is not running.");
    }
    return entry;
  };

  return {
    async status(input) {
      const entry = managed.get(input.sessionId);
      if (entry && entry.browser.running) {
        armIdleTimer(entry);
        if (input.requestFrame) {
          await maybeEmitFrame(entry, true);
        }
      }
      return buildStatus({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        entry,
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

      if (input.startCommand?.trim()) {
        await startManagedDevServer({
          registry: devRegistry,
          orgId: input.orgId,
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
          command: input.startCommand.trim(),
          wrapCommand: options.wrapDevServerCommand,
          env,
        });
      }

      const existing = managed.get(input.sessionId);
      if (existing && existing.browser.running && !existing.closedEmitted) {
        armIdleTimer(existing);
        if (input.viewportWidth !== undefined || input.viewportHeight !== undefined) {
          await existing.browser.resize(viewport.width, viewport.height);
        }
        await maybeEmitFrame(existing, true);
        return buildStatus({
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
          entry: existing,
        });
      }
      if (existing) {
        clearTimers(existing);
        await existing.browser.close().catch(() => undefined);
        managed.delete(input.sessionId);
      }

      const browser = createBrowser(input.sessionId);
      const started = await browser.start({
        env,
        profileParentDir: resolveProfileParentDir(),
        outerSandbox: options.outerBrowserSandbox ?? null,
        viewport,
      });
      if (!started.available || !started.running) {
        await browser.close().catch(() => undefined);
        throw new Error(started.reason || BROWSER_UNAVAILABLE_MESSAGE);
      }

      const entry: ManagedPreview = {
        sessionId: input.sessionId,
        previewId: `prv_${randomBytes(6).toString("hex")}`,
        workspaceRoot: input.workspaceRoot,
        browser,
        frameSeq: 0,
        lastSentSha256: null,
        lastEmitMs: 0,
        capturing: false,
        frameTimer: null,
        idleTimer: null,
        closedEmitted: false,
      };
      managed.set(input.sessionId, entry);
      armIdleTimer(entry);
      startFrameLoop(entry);
      await maybeEmitFrame(entry, true);
      return buildStatus({
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        entry,
      });
    },

    async startDevServer(input) {
      const started = await startManagedDevServer({
        registry: devRegistry,
        orgId: input.orgId,
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        command: input.command,
        wrapCommand: options.wrapDevServerCommand,
        env,
      });
      const entry = managed.get(input.sessionId);
      if (entry && entry.browser.running) {
        armIdleTimer(entry);
      }
      return {
        running: true,
        pid: started.record.pid,
        ports: sanitizePorts(started.ports),
      };
    },

    async navigate(input) {
      const entry = requireRunningEntry(input.sessionId);
      armIdleTimer(entry);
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
        entry,
      });
    },

    async input(input) {
      const entry = requireRunningEntry(input.sessionId);
      armIdleTimer(entry);
      const validated = validatePreviewInput(input.input);
      await entry.browser.input(validated);
      await entry.browser.assertLoopbackLocation();
      await maybeEmitFrame(entry, false);
      return {
        ok: true,
        status: await buildStatus({
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
          entry,
        }),
      };
    },

    async resize(input) {
      const entry = requireRunningEntry(input.sessionId);
      armIdleTimer(entry);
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
        entry,
      });
    },

    async capture(input) {
      const entry = requireRunningEntry(input.sessionId);
      armIdleTimer(entry);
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

      let pngBase64 = rawCapture.pngBase64;
      if (pngBase64.length > RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS) {
        // Fall back to compressed viewport JPEG if raw PNG exceeds control envelope budget.
        const compact = await entry.browser.frame({ maxBytes: 120 * 1024 });
        pngBase64 = compact.bytes.toString("base64");
      }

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
        pngBase64: pngBase64.slice(0, RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS),
        box: rawCapture.box,
      };
    },

    async close(input) {
      return closeEntry(input.sessionId, input.reason?.trim() || "Preview closed.");
    },

    async closeAll(reason = "Computer disconnected.") {
      const sessionIds = new Set<string>([...managed.keys(), ...devRegistry.keys()]);
      for (const sessionId of sessionIds) {
        await closeEntry(sessionId, reason);
      }
    },

    hasActive(sessionId) {
      if (sessionId !== undefined) {
        const entry = managed.get(sessionId);
        return Boolean(entry && entry.browser.running && !entry.closedEmitted);
      }
      for (const entry of managed.values()) {
        if (entry.browser.running && !entry.closedEmitted) return true;
      }
      return false;
    },
  };
}
