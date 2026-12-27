import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CHROMIUM_UNAVAILABLE_SKIP,
  HostedBrowserSession,
  resolveHostedChromiumPath,
  type HostedBrowserCapture,
  type HostedBrowserFrame,
  type HostedBrowserStatus,
} from "./hosted-browser.js";
import {
  RUNNER_PREVIEW_IDLE_CLOSED_REASON,
  createRunnerPreviewManager,
  type PreviewBrowserSessionLike,
} from "./runner-preview.js";
import {
  handleRunnerControlInvoke,
  type RunnerControlSessionView,
} from "./runner-session-control.js";
import {
  RUNNER_PREVIEW_FRAME_MAX_BYTES,
  RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS,
  type PreviewBrowserInput,
  type PreviewFrameRunnerEvent,
  type RunnerToConsoleEvent,
} from "./session-protocol.js";

const chromiumBinary = await resolveHostedChromiumPath(process.env);

function createFakeBrowser(options?: {
  readonly initialFrame?: Buffer;
  readonly onFrame?: () => Buffer;
  readonly profileDirPath?: string;
}): {
  readonly session: PreviewBrowserSessionLike;
  readonly inputs: PreviewBrowserInput[];
  readonly navigated: string[];
  setFrame: (bytes: Buffer) => void;
  setUrl: (url: string) => void;
  setTitle: (title: string) => void;
  closedCount: () => number;
} {
  let running = false;
  let currentBytes = options?.initialFrame ?? Buffer.from("fake-jpeg-frame-1");
  let currentUrl = "about:blank";
  let currentTitle: string | null = "Preview";
  let viewport = { width: 1280, height: 800 };
  let closeCalls = 0;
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
        pngBase64: Buffer.from("png-crop").toString("base64"),
        box: { x: 10, y: 20, width: 100, height: 40 },
      };
    },
    async captureFullPage(): Promise<HostedBrowserCapture> {
      return {
        url: currentUrl,
        selector: "document",
        html: "<title>sk-secret999999999</title>",
        css: "width: 1280px;",
        pngBase64: Buffer.from("png-full").toString("base64"),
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
    closedCount: () => closeCalls,
  };
}

describe("T42d runner preview manager", () => {
  it("enforces <= 5 fps rate limit, <= 256 KiB frame cap, and sends 0 frames when unchanged", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-rate-"));
    const events: RunnerToConsoleEvent[] = [];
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
    });

    try {
      await manager.start({ orgId: "org_a", sessionId: "sess_1", workspaceRoot: home });
      const initialFrames = events.filter(
        (e): e is PreviewFrameRunnerEvent => e.type === "preview.frame"
      );
      expect(initialFrames).toHaveLength(1);
      expect(initialFrames[0]!.frameSeq).toBe(1);

      // Changed frame ONLY 50 ms after the emitted frame (< 200 ms min interval): rate limit MUST block!
      fake.setFrame(Buffer.from("frame-beta"));
      clock += 50;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "b" },
      });
      expect(events.filter((e) => e.type === "preview.frame")).toHaveLength(1);

      // Advance past 200 ms (<= 5 fps): changed frame now emits!
      clock += RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "c" },
      });
      const afterChange = events.filter(
        (e): e is PreviewFrameRunnerEvent => e.type === "preview.frame"
      );
      expect(afterChange).toHaveLength(2);
      expect(afterChange[1]!.frameSeq).toBe(2);

      // Same frame after 250 ms: unchanged SHA-256 MUST send 0 frames!
      clock += RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS + 50;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "a" },
      });
      expect(events.filter((e) => e.type === "preview.frame")).toHaveLength(2);

      // Oversized frame (> 256 KiB): MUST be dropped and never emitted!
      fake.setFrame(Buffer.alloc(RUNNER_PREVIEW_FRAME_MAX_BYTES + 1024, 0xab));
      clock += RUNNER_PREVIEW_MIN_FRAME_INTERVAL_MS + 50;
      await manager.input({
        sessionId: "sess_1",
        workspaceRoot: home,
        input: { kind: "type", text: "d" },
      });
      expect(events.filter((e) => e.type === "preview.frame")).toHaveLength(2);
    } finally {
      await manager.closeAll("test done");
      await rm(home, { recursive: true, force: true });
    }
  });

  it("enforces loopback-only navigation, scrubs secrets in captures/titles/URLs, and cleans up on idle & close", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-preview-sec-"));
    const fakeProfile = join(home, "runner", "preview-profiles", "clawql-hosted-browser-temp");
    await mkdir(fakeProfile, { recursive: true });
    await writeFile(join(fakeProfile, "marker.txt"), "temp");
    const events: RunnerToConsoleEvent[] = [];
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
    });

    try {
      await manager.start({ orgId: "org_a", sessionId: "sess_sec", workspaceRoot: home });
      const firstFrame = events.find(
        (e): e is PreviewFrameRunnerEvent => e.type === "preview.frame"
      );
      expect(firstFrame?.title).not.toContain("sk-secret1234567890abcd");
      expect(firstFrame?.title).toContain("[API key omitted]");

      // Refuses metadata, external, file:, and undiscovered loopback ports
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

      // Accepts discovered loopback port
      const navStatus = await manager.navigate({
        sessionId: "sess_sec",
        workspaceRoot: home,
        port: 4173,
      });
      expect(navStatus.url).toBe("http://127.0.0.1:4173/");

      // Explicit capture scrubs secrets from HTML and URL
      const captured = await manager.capture({
        sessionId: "sess_sec",
        workspaceRoot: home,
        x: 50,
        y: 30,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(captured.html).not.toContain("sk-live-secret1234567890");
      expect(captured.html).toContain("[API key omitted]");

      // Idle timeout closes browser, deletes temp profile, and emits preview.closed
      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(manager.hasActive("sess_sec")).toBe(false);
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

    const events: RunnerToConsoleEvent[] = [];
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
      emitEvent: (_sessionId, event) => events.push(event),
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
      // Fresh empty profile has zero cookies from the customer's browser.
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

      // Click button and verify DOM updated via explicit capture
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

      // Resize viewport
      const resized = await manager.resize({
        sessionId: "sess_real",
        workspaceRoot: workspace,
        width: 834,
        height: 600,
      });
      expect(resized.viewport).toEqual({ width: 834, height: 600 });

      // All emitted frames fit <= 256 KiB
      const frames = events.filter((e): e is PreviewFrameRunnerEvent => e.type === "preview.frame");
      expect(frames.length).toBeGreaterThanOrEqual(1);
      for (const frame of frames) {
        expect(Buffer.from(frame.dataBase64, "base64").byteLength).toBeLessThanOrEqual(
          RUNNER_PREVIEW_FRAME_MAX_BYTES
        );
      }

      // Close deletes empty temp profile directory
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
});
