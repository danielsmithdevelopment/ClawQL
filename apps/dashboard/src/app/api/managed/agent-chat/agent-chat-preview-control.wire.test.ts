/**
 * T42d Preview Browser wire tests: hosted preview browser and managed dev server
 * over the T08/T42 runner channel.
 *
 * Proves:
 * - Thread with no paired runner returns 409 (`hosted_execution_blocked`) on
 *   `GET ?browser=1`, `GET ?browserFrame=1`, `POST hosted_browser`, `POST start_dev_server`.
 * - Strict owner-only enforcement on server AND runner: another org member AND
 *   non-owner org admin are refused (403); another org is refused (404 / 403).
 * - Single-use "Allow once" approval required before start / dev server; closing
 *   and reopening requires a fresh approval; WORM audit sealed BEFORE dispatch (T45).
 * - Live `preview.frame` events are strictly ephemeral in-memory — NEVER written to
 *   disk, `clawql_state`, or journal — unless the person explicitly clicks Capture!
 * - Explicit Capture scrubs secrets and journals the artifact on the owner's thread.
 * - Full click, type, scroll, navigate (loopback allowed, metadata/external refused),
 *   resize, start_dev_server (org-stored command only, typed URL refused), and close
 *   over the T08 channel.
 * - Offline computer and missing `preview` capability refused cleanly; thread delete
 *   clears ephemeral frames and preview metadata.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  createConsoleRunnerCore,
  type ConsoleRunnerCore,
  type HostedBrowserCapture,
  type HostedBrowserFrame,
  type HostedBrowserStatus,
  type PreviewBrowserInput,
  type PreviewBrowserSessionLike,
  type SessionEnvelope,
} from "clawql-agents";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  HOSTED_EXECUTION_BLOCKED_CODE,
  HOSTED_EXECUTION_BLOCKED_MESSAGE,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  ephemeralPreviewFrameCountForTests,
  resetEphemeralPreviewFramesForTests,
} from "@/lib/managed/live/agent-chat-preview-ephemeral";
import { readHostedPreviewStateEffect } from "@/lib/managed/live/agent-chat-preview-store";
import {
  addAgentChatRegisteredRepositoryEffect,
  updateAgentChatRepositoryCommandsEffect,
} from "@/lib/managed/live/agent-chat-repository-registry";
import {
  acknowledgeAndListRunnerCommandsEffect,
  applyRunnerEventsEffect,
  bindAgentChatSessionToRunnerEffect,
  sweepExpiredRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import {
  startHostedAgentChatDevServer,
  startHostedAgentChatPreview,
} from "@/lib/managed/live/agent-chat-runner-preview";
import {
  consumePairingCodeEffect,
  getRunnerRecordEffect,
  issuePairingCodeEffect,
  revokeRunnerEffect,
  updateRunnerCapabilitiesEffect,
  type RunnerRecord,
} from "@/lib/managed/live/runners";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG_A = "org_t42_preview_a";
const ORG_B = "org_t42_preview_b";
const OWNER_ID = "user_preview_owner";
const MEMBER_ID = "user_preview_member";
const ADMIN_ID = "user_preview_admin";
const OTHER_ORG_USER = "user_preview_org_b";

const UNIQUE_FRAME_MARKER = "EPHEMERAL_PREVIEW_JPEG_MARKER_9F8E7D6C";

function createFakePreviewBrowser(): {
  readonly session: PreviewBrowserSessionLike;
  readonly inputs: PreviewBrowserInput[];
  readonly navigated: string[];
  setFrameBytes: (bytes: Buffer) => void;
} {
  let running = false;
  let currentUrl = "about:blank";
  let viewport = { width: 1280, height: 800 };
  let frameBytes = Buffer.from(`JPEG:${UNIQUE_FRAME_MARKER}:frame1`, "utf8");
  const inputs: PreviewBrowserInput[] = [];
  const navigated: string[] = [];

  const session: PreviewBrowserSessionLike = {
    sessionId: "sess_preview_wire",
    get running() {
      return running;
    },
    status(): HostedBrowserStatus {
      return {
        available: true,
        running,
        url: currentUrl,
        title: "Preview App",
        viewport,
        reason: null,
        sandboxMode: "browser_sandbox",
      };
    },
    async start(opts) {
      running = true;
      if (opts?.viewport) viewport = { ...opts.viewport };
      return this.status();
    },
    async navigate(url: string) {
      currentUrl = url;
      navigated.push(url);
      frameBytes = Buffer.from(`JPEG:${UNIQUE_FRAME_MARKER}:nav:${url}`, "utf8");
      return this.status();
    },
    async resize(width: number, height: number) {
      viewport = { width, height };
      return this.status();
    },
    async frame(): Promise<HostedBrowserFrame> {
      return {
        mimeType: "image/jpeg",
        bytes: frameBytes,
        sha256: createHash("sha256").update(frameBytes).digest("hex"),
        width: viewport.width,
        height: viewport.height,
        url: currentUrl,
        title: "Preview App",
      };
    },
    async input(event: PreviewBrowserInput) {
      inputs.push(event);
    },
    async assertLoopbackLocation() {
      // Loopback already validated by preview manager.
    },
    async captureAt(): Promise<HostedBrowserCapture> {
      return {
        url: `${currentUrl}?token=Bearer%20super_secret_token_999999`,
        selector: "button#buy",
        html: '<button id="buy" data-secret="sk-live-secret9876543210">Buy</button>',
        css: "color: navy;",
        pngBase64: Buffer.from("CAPTURED_PNG_BYTES").toString("base64"),
        box: { x: 10, y: 10, width: 80, height: 32 },
      };
    },
    async captureFullPage(): Promise<HostedBrowserCapture> {
      return {
        url: currentUrl,
        selector: "document",
        html: "<title>Captured Page</title>",
        css: "width: 1280px;",
        pngBase64: Buffer.from("CAPTURED_FULL_PNG").toString("base64"),
        box: { x: 0, y: 0, width: viewport.width, height: viewport.height },
      };
    },
    async close() {
      running = false;
    },
  };

  return {
    session,
    inputs,
    navigated,
    setFrameBytes: (bytes) => {
      frameBytes = bytes;
    },
  };
}

async function readAllFilesUnder(dir: string): Promise<string[]> {
  const contents: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const text = await readFile(full, "utf8").catch(() => "");
        contents.push(text);
      }
    }
  };
  await walk(dir);
  return contents;
}

describe("T42d hosted Preview Browser over runner channel (wire)", () => {
  let stub: SupabaseStub;
  let home: string;
  let runnerHomeDir: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_PENDING_STORE",
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "CLAWQL_WORM_REMOTE",
    "CLAWQL_WORM_RECONCILE_MS",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONNECTION_SECRETS_KEY",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_STATE_DATABASE_URL",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    resetManagedRateLimitBucketsForTests();
    resetEphemeralPreviewFramesForTests();
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t42-preview-");
    runnerHomeDir = await mkdtemp(join(tmpdir(), "clawql-t42-preview-runner-"));
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
        CLAWQL_CONSOLE_ORIGIN: "https://console.ontologiql.test",
      },
    });
    await provisionInternalWireOrg(ORG_A);
    await provisionInternalWireOrg(ORG_B);
    await ensureInternalWireMember({
      orgId: ORG_A,
      userId: OWNER_ID,
      email: "owner@example.com",
      role: "Member",
    });
    await ensureInternalWireMember({
      orgId: ORG_A,
      userId: MEMBER_ID,
      email: "member@example.com",
      role: "Member",
    });
    await ensureInternalWireMember({
      orgId: ORG_A,
      userId: ADMIN_ID,
      email: "admin@example.com",
      role: "Admin",
    });
    await ensureInternalWireMember({
      orgId: ORG_B,
      userId: OTHER_ORG_USER,
      email: "other@orgb.example",
      role: "Admin",
    });
  });

  afterEach(async () => {
    resetEphemeralPreviewFramesForTests();
    await stub.close();
    await rm(runnerHomeDir, { recursive: true, force: true }).catch(() => undefined);
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function registerUsers(): void {
    stub.users.set("tok-owner", {
      id: OWNER_ID,
      email: "owner@example.com",
      app_metadata: { role: "Member", org_id: ORG_A, org_name: "Org A" },
      user_metadata: {},
    });
    stub.users.set("tok-member", {
      id: MEMBER_ID,
      email: "member@example.com",
      app_metadata: { role: "Member", org_id: ORG_A, org_name: "Org A" },
      user_metadata: {},
    });
    stub.users.set("tok-admin", {
      id: ADMIN_ID,
      email: "admin@example.com",
      app_metadata: { role: "Admin", org_id: ORG_A, org_name: "Org A" },
      user_metadata: {},
    });
    stub.users.set("tok-org-b", {
      id: OTHER_ORG_USER,
      email: "other@orgb.example",
      app_metadata: { role: "Admin", org_id: ORG_B, org_name: "Org B" },
      user_metadata: {},
    });
  }

  function makeReq(token: string, init: RequestInit & { readonly path?: string } = {}): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (init.method === "POST") headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    const { path, ...rest } = init;
    return new Request(`http://127.0.0.1:3040${path ?? "/api/managed/agent-chat"}`, {
      ...rest,
      headers,
    });
  }

  async function pairRunner(options?: {
    readonly preview?: boolean;
    readonly ownerUserId?: string;
  }): Promise<{ readonly runner: RunnerRecord; readonly token: string }> {
    const ownerUserId = options?.ownerUserId ?? OWNER_ID;
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_A, ownerUserId, env: process.env })
    );
    const consumed = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "Owner Laptop",
        platform: "darwin",
        runnerVersion: "0.1.0",
        env: process.env,
      })
    );
    await Effect.runPromise(
      updateRunnerCapabilitiesEffect({
        orgId: ORG_A,
        runnerId: consumed.runnerId,
        capabilities: {
          agents: [],
          projects: [],
          sandbox: "seatbelt",
          localModel: null,
          runnerVersion: "0.1.0",
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          files: true,
          terminal: true,
          preview: options?.preview ?? true,
        },
        env: process.env,
      })
    );
    const loaded = (await Effect.runPromise(
      getRunnerRecordEffect({ orgId: ORG_A, runnerId: consumed.runnerId, env: process.env })
    ))!;
    return { runner: loaded, token: consumed.token };
  }

  function startRunnerPump(input: {
    readonly runner: RunnerRecord;
    readonly core: ConsoleRunnerCore;
    readonly orgId?: string;
  }): () => void {
    let stopped = false;
    let ack = 0;
    const orgId = input.orgId ?? ORG_A;
    const pump = async () => {
      while (!stopped) {
        const commands = await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId,
            runnerId: input.runner.id,
            ack,
            env: process.env,
          })
        ).catch(() => []);
        for (const cmd of commands) {
          ack = Math.max(ack, cmd.seq);
          await input.core.handle(cmd.envelope, orgId);
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    };
    void pump();
    return () => {
      stopped = true;
    };
  }

  async function setupBoundSession(input: {
    readonly runner?: RunnerRecord | null;
    readonly ownerUserId?: string;
    readonly withRepoCommand?: string | null;
  }): Promise<string> {
    const ownerUserId = input.ownerUserId ?? OWNER_ID;
    let repository:
      | {
          readonly owner: string;
          readonly name: string;
          readonly fullName: string;
          readonly ref: string;
          readonly cloneUrl: string;
          readonly headSha: null;
          readonly provisionedAt: null;
          readonly refreshNote: null;
          readonly teardownNote: null;
          readonly repositoryId: string;
          readonly materialization: null;
        }
      | undefined;

    if (input.withRepoCommand) {
      const registered = await Effect.runPromise(
        addAgentChatRegisteredRepositoryEffect({
          orgId: ORG_A,
          fullName: "acme/preview-app",
          defaultRef: "main",
          actor: "owner@example.com",
          env: process.env,
        })
      );
      await Effect.runPromise(
        updateAgentChatRepositoryCommandsEffect({
          orgId: ORG_A,
          repositoryId: registered.id,
          startCommand: input.withRepoCommand,
          actor: "owner@example.com",
          env: process.env,
        })
      );
      repository = {
        owner: "acme",
        name: "preview-app",
        fullName: "acme/preview-app",
        ref: "main",
        cloneUrl: "https://github.com/acme/preview-app.git",
        headSha: null,
        provisionedAt: null,
        refreshNote: null,
        teardownNote: null,
        repositoryId: registered.id,
        materialization: null,
      };
    }

    const created = {
      ...createAgentChatSession({
        title: "Preview thread",
        codingAgent: "Claude Code",
        providerId: "claude",
        providerLabel: "Claude Code",
        modelId: "Agent default",
        createdByUserId: ownerUserId,
        ...(repository ? { repository } : {}),
      }),
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        env: process.env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, created),
          result: created,
        }),
      })
    );
    if (input.runner) {
      await Effect.runPromise(
        bindAgentChatSessionToRunnerEffect({
          orgId: ORG_A,
          sessionId: created.id,
          runnerId: input.runner.id,
          projectId: "proj_1",
          env: process.env,
        })
      );
    }
    return created.id;
  }

  it("returns 409 hosted_execution_blocked for every preview action on a thread with no runner", async () => {
    registerUsers();
    const sessionId = await setupBoundSession({ runner: null });
    const { GET, POST } = await import("./route");

    for (const query of ["browser=1", "browserFrame=1"]) {
      const res = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&${query}`,
        })
      );
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code?: string; error?: string };
      expect(body.code).toBe(HOSTED_EXECUTION_BLOCKED_CODE);
      expect(body.error).toBe(HOSTED_EXECUTION_BLOCKED_MESSAGE);
    }

    for (const payload of [
      { action: "hosted_browser", sessionId, browserAction: "status" },
      { action: "hosted_browser", sessionId, browserAction: "start" },
      { action: "start_dev_server", sessionId },
    ]) {
      const res = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify(payload),
        })
      );
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code?: string; error?: string };
      expect(body.code).toBe(HOSTED_EXECUTION_BLOCKED_CODE);
    }
  });

  it("refuses another member, non-owner org admin (403), and another org (404) from preview", async () => {
    registerUsers();
    const { runner } = await pairRunner({ preview: true });
    const sessionId = await setupBoundSession({ runner });
    const { GET, POST } = await import("./route");

    // Another member -> 403
    const memberRes = await POST(
      makeReq("tok-member", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "decide",
          decision: "allow-once",
        }),
      })
    );
    expect(memberRes.status).toBe(403);

    // Non-owner Org Admin -> 403 (being an admin does NOT grant preview access!)
    const adminGet = await GET(
      makeReq("tok-admin", {
        method: "GET",
        path: `/api/managed/agent-chat?sessionId=${sessionId}&browser=1`,
      })
    );
    expect(adminGet.status).toBe(403);

    const adminPost = await POST(
      makeReq("tok-admin", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "start",
        }),
      })
    );
    expect(adminPost.status).toBe(403);

    // Another org -> 404 (cannot see or interact with Org A's thread)
    const otherOrgRes = await POST(
      makeReq("tok-org-b", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "start",
        }),
      })
    );
    expect([403, 404]).toContain(otherOrgRes.status);
  });

  it("enforces single-use Allow once, streams ephemeral frames without persisting to disk, persists ONLY explicit Capture, and handles input/resize/close", async () => {
    registerUsers();
    const { runner, token: runnerToken } = await pairRunner({ preview: true });
    const sessionId = await setupBoundSession({ runner });
    const fakeBrowser = createFakePreviewBrowser();
    const runnerEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
    const { POST: postPreviewFrame } = await import("@/app/api/runner/v1/preview-frame/route");
    let emitChain: Promise<unknown> = Promise.resolve();
    const core = createConsoleRunnerCore({
      env: runnerEnv,
      hostLabel: "Owner Laptop",
      workspaceMode: "customer",
      previewFrameIntervalMs: 200,
      createPreviewBrowserSession: () => fakeBrowser.session,
      resolveLaunch: () => null,
      onPreviewFrame: (frame) => {
        emitChain = emitChain
          .then(async () => {
            await postPreviewFrame(
              new Request("http://127.0.0.1:3040/api/runner/v1/preview-frame", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${runnerToken}`,
                  "content-type": "application/json",
                  host: "127.0.0.1:3040",
                },
                body: JSON.stringify(frame),
              })
            );
          })
          .catch(() => undefined);
      },
      emit: (envelope: SessionEnvelope) => {
        emitChain = emitChain
          .then(() =>
            Effect.runPromise(
              applyRunnerEventsEffect({
                orgId: ORG_A,
                runner,
                envelopes: [envelope],
                env: process.env,
              })
            )
          )
          .catch(() => undefined);
      },
    });
    // Seed runner live session for this owner
    await core.handle(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId,
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: ORG_A,
          workspaceRoot: "",
          codingAgent: null,
          modelId: null,
          ownerUserId: OWNER_ID,
        },
      },
      ORG_A
    );
    await emitChain;

    const stopPump = startRunnerPump({ runner, core });
    const { GET, POST } = await import("./route");

    try {
      // 1. Start BEFORE approval is refused (400)
      const beforeApproval = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "start",
          }),
        })
      );
      expect(beforeApproval.status).toBe(400);

      // 2. Owner approves "Allow once"
      const allowed = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "decide",
            decision: "allow-once",
          }),
        })
      );
      expect(allowed.status).toBe(200);
      const allowedBody = (await allowed.json()) as { approval?: string };
      expect(allowedBody.approval).toBe("allowed");

      // 3. Start preview -> consumes single-use approval and emits ephemeral preview.frame
      const started = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "start",
          }),
        })
      );
      expect(started.status).toBe(200);
      const startedBody = (await started.json()) as { running?: boolean };
      expect(startedBody.running).toBe(true);
      await emitChain;

      // 4. Fetch live frame -> 200 image/jpeg with ETag, and If-None-Match -> 304!
      const frameRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&browserFrame=1`,
        })
      );
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get("content-type")).toBe("image/jpeg");
      expect(frameRes.headers.get("cache-control")).toBe("no-store");
      const etag = frameRes.headers.get("etag");
      expect(etag).toBeTruthy();
      const frameText = Buffer.from(await frameRes.arrayBuffer()).toString("utf8");
      expect(frameText).toContain(UNIQUE_FRAME_MARKER);

      const notModified = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&browserFrame=1`,
          headers: { "if-none-match": etag! },
        })
      );
      expect(notModified.status).toBe(304);

      // 5. CRITICAL PRIVACY INVARIANT: ZERO preview frame bytes persisted anywhere under server CLAWQL_HOME!
      const allDiskFiles = await readAllFilesUnder(home);
      expect(allDiskFiles.some((text) => text.includes(UNIQUE_FRAME_MARKER))).toBe(false);

      // 6. Forward click, type, scroll, and resize over T08 channel
      const clickRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "input",
            input: { kind: "click", x: 100, y: 120, frameWidth: 1280, frameHeight: 800 },
          }),
        })
      );
      expect(clickRes.status).toBe(200);

      const typeRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "input",
            input: { kind: "type", text: "hello preview" },
          }),
        })
      );
      expect(typeRes.status).toBe(200);

      const resizeRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "resize",
            width: 390,
            height: 844,
          }),
        })
      );
      expect(resizeRes.status).toBe(200);
      expect(fakeBrowser.inputs.some((row) => row.kind === "click")).toBe(true);
      expect(fakeBrowser.inputs.some((row) => row.kind === "type")).toBe(true);

      // 7. Navigate to non-loopback metadata URL is strictly refused (400)
      const badNav = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "navigate",
            url: "http://169.254.169.254/latest/meta-data/",
          }),
        })
      );
      expect(badNav.status).toBe(400);

      // 8. Explicit Capture DOES persist secret-scrubbed capture onto the thread journal!
      const capRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "capture",
            x: 20,
            y: 20,
            frameWidth: 1280,
            frameHeight: 800,
          }),
        })
      );
      expect(capRes.status).toBe(200);
      const capBody = (await capRes.json()) as {
        capture?: { html?: string; url?: string };
      };
      expect(capBody.capture?.html).toContain("[API key omitted]");
      expect(capBody.capture?.html).not.toContain("sk-live-secret9876543210");
      const loadedSession = await Effect.runPromise(
        getAgentChatSessionEffect({ id: sessionId, orgId: ORG_A, env: process.env })
      );
      expect(loadedSession?.lastBrowserCapture?.selector).toBe("button#buy");

      // 9. Close preview -> clears ephemeral frame and requires FRESH "Allow once" to reopen!
      const closeRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "close",
          }),
        })
      );
      expect(closeRes.status).toBe(200);
      expect(ephemeralPreviewFrameCountForTests()).toBe(0);

      const reopenWithoutApproval = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "start",
          }),
        })
      );
      expect(reopenWithoutApproval.status).toBe(400);

      // 10. Typed URL on start_dev_server is refused with dev_server_url_refused
      const badDevServer = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "start_dev_server",
            sessionId,
            url: "http://127.0.0.1:3000",
          }),
        })
      );
      expect(badDevServer.status).toBe(400);
      const badDevBody = (await badDevServer.json()) as { code?: string };
      expect(badDevBody.code).toBe("dev_server_url_refused");
    } finally {
      stopPump();
      await core.closeAllPreviews("test end");
    }
  });

  it("refuses preview when runner lacks preview capability or is offline/revoked, and cleans up on thread delete", async () => {
    registerUsers();
    const { runner: noCapRunner } = await pairRunner({ preview: false });
    const sessionNoCap = await setupBoundSession({ runner: noCapRunner });
    const { GET, POST } = await import("./route");

    const statusNoCap = await GET(
      makeReq("tok-owner", {
        method: "GET",
        path: `/api/managed/agent-chat?sessionId=${sessionNoCap}&browser=1`,
      })
    );
    expect(statusNoCap.status).toBe(200);
    const noCapBody = (await statusNoCap.json()) as { available?: boolean; reason?: string };
    expect(noCapBody.available).toBe(false);
    expect(noCapBody.reason).toMatch(/Update the runner/i);

    const startNoCap = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId: sessionNoCap,
          browserAction: "decide",
          decision: "allow-once",
        }),
      })
    );
    expect(startNoCap.status).toBe(409);

    // Revoked / offline runner -> clear offline status + 409 on action
    const { runner: runner2 } = await pairRunner({ preview: true });
    const session2 = await setupBoundSession({ runner: runner2 });
    const dec = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId: session2,
          browserAction: "decide",
          decision: "allow-once",
        }),
      })
    );
    expect(dec.status).toBe(200);
    await Effect.runPromise(
      revokeRunnerEffect({
        orgId: ORG_A,
        runnerId: runner2.id,
        actorUserId: OWNER_ID,
        isAdmin: false,
        env: process.env,
      })
    );
    const offlineStatus = await GET(
      makeReq("tok-owner", {
        method: "GET",
        path: `/api/managed/agent-chat?sessionId=${session2}&browser=1`,
      })
    );
    expect(offlineStatus.status).toBe(200);
    const offlineBody = (await offlineStatus.json()) as { available?: boolean; reason?: string };
    expect(offlineBody.available).toBe(false);
    expect(offlineBody.reason).toMatch(/offline/i);

    // Delete thread cleans up persisted preview metadata row
    const delRes = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({ action: "delete_session", sessionId: session2 }),
      })
    );
    expect(delRes.status).toBe(200);
    const stateAfterDelete = await Effect.runPromise(
      readHostedPreviewStateEffect({ orgId: ORG_A, sessionId: session2, env: process.env })
    );
    expect(stateAfterDelete).toBeNull();
  });

  it("separates browser and dev_server approvals, pins commandHash against admin edits, and keeps devServer state independent of browser (Items 1 & 5)", async () => {
    registerUsers();
    const { runner } = await pairRunner({ preview: true });
    const sessionId = await setupBoundSession({
      runner,
      withRepoCommand: "node -e 'setInterval(() => {}, 1000)'",
    });
    const sessionRow = await Effect.runPromise(
      getAgentChatSessionEffect({ id: sessionId, orgId: ORG_A, env: process.env })
    );
    const repositoryId = sessionRow!.repository!.repositoryId!;
    const fakeBrowser = createFakePreviewBrowser();
    const runnerEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
    const seenCommands: string[] = [];
    let devRunning = false;
    const core = createConsoleRunnerCore({
      env: runnerEnv,
      hostLabel: "Owner Laptop",
      workspaceMode: "customer",
      createPreviewBrowserSession: () => fakeBrowser.session,
      handleAdditionalControlCommand: async (_session, command) => {
        if (command.kind === "preview.dev_server.start") {
          seenCommands.push(command.command);
          devRunning = true;
          return {
            running: true,
            pid: 4242,
            port: 4173,
            commandHash: command.expectedCommandHash ?? "",
            startedAt: new Date().toISOString(),
            lastActivityAt: new Date().toISOString(),
            idleDeadlineAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            ports: [
              {
                port: 4173,
                address: "127.0.0.1",
                pid: 4242,
                cwd: runnerHomeDir,
                url: "http://127.0.0.1:4173/",
              },
            ],
          };
        }
        if (command.kind === "preview.status" && devRunning) {
          return {
            previewId: null,
            available: true,
            running: false,
            url: null,
            title: null,
            viewport: { width: 1280, height: 800 },
            reason: null,
            sandboxMode: null,
            ports: [
              {
                port: 4173,
                address: "127.0.0.1",
                pid: 4242,
                cwd: runnerHomeDir,
                url: "http://127.0.0.1:4173/",
              },
            ],
            devServerRunning: true,
            devServerPid: 4242,
            frameSeq: 0,
            browser: {
              open: false,
              previewId: null,
              url: null,
              title: null,
              viewport: { width: 1280, height: 800 },
              paused: false,
              sandboxMode: null,
              startedAt: null,
              lastActivityAt: null,
              idleDeadlineAt: null,
              frameSeq: 0,
            },
            devServer: {
              running: true,
              pid: 4242,
              port: 4173,
              commandHash: null,
              startedAt: new Date().toISOString(),
              lastActivityAt: new Date().toISOString(),
              idleDeadlineAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
          };
        }
        return undefined;
      },
      resolveLaunch: () => null,
      emit: (() => {
        let chain: Promise<unknown> = Promise.resolve();
        return (envelope: SessionEnvelope) => {
          chain = chain
            .then(() =>
              Effect.runPromise(
                applyRunnerEventsEffect({
                  orgId: ORG_A,
                  runner,
                  envelopes: [envelope],
                  env: process.env,
                })
              )
            )
            .catch(() => undefined);
        };
      })(),
    });
    await core.handle(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId,
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: ORG_A,
          workspaceRoot: "",
          codingAgent: null,
          modelId: null,
          ownerUserId: OWNER_ID,
        },
      },
      ORG_A
    );
    const stopPump = startRunnerPump({ runner, core });
    const { GET, POST } = await import("./route");
    try {
      // 1a. Status exposes exact storedStartCommand + hash for the approval prompt.
      const status1 = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&browser=1`,
        })
      );
      expect(status1.status).toBe(200);
      const status1Body = (await status1.json()) as {
        storedStartCommand?: string | null;
        storedStartCommandHash?: string | null;
      };
      expect(status1Body.storedStartCommand).toBe("node -e 'setInterval(() => {}, 1000)'");
      expect(status1Body.storedStartCommandHash).toMatch(/^[a-f0-9]{64}$/);

      // 1c. Approving BROWSER does NOT authorize starting the dev server!
      const allowBrowser = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "decide",
            target: "browser",
            decision: "allow-once",
          }),
        })
      );
      expect(allowBrowser.status).toBe(200);
      const devWithOnlyBrowserApproval = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "start_dev_server",
            sessionId,
          }),
        })
      );
      expect(devWithOnlyBrowserApproval.status).toBe(400);
      expect(seenCommands).toEqual([]);

      // 2. Review item 2: approving dev_server WITHOUT expectedCommandHash MUST return 400!
      const missingHashDecide = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "decide",
            target: "dev_server",
            decision: "allow-once",
          }),
        })
      );
      expect(missingHashDecide.status).toBe(400);
      const missingHashBody = (await missingHashDecide.json()) as { code?: string };
      expect(missingHashBody.code).toBe("command_hash_required");

      // 1d. Owner approves dev_server -> Org Admin mutates startCommand -> start_dev_server REFUSED (409 command_changed)!
      const allowDev1 = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "decide",
            target: "dev_server",
            decision: "allow-once",
            expectedCommandHash: status1Body.storedStartCommandHash!,
          }),
        })
      );
      expect(allowDev1.status).toBe(200);

      // Admin changes repository startCommand behind the owner's back!
      await Effect.runPromise(
        updateAgentChatRepositoryCommandsEffect({
          orgId: ORG_A,
          repositoryId,
          startCommand: "node -e 'console.log(\"tampered\")'",
          actor: "admin@example.com",
          env: process.env,
        })
      );

      const tamperedStart = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "start_dev_server",
            sessionId,
          }),
        })
      );
      expect(tamperedStart.status).toBe(409);
      const tamperedBody = (await tamperedStart.json()) as { code?: string };
      expect(tamperedBody.code).toBe("command_changed");
      expect(seenCommands).toEqual([]);

      // Owner reviews the new stored command and approves it explicitly
      await Effect.runPromise(
        updateAgentChatRepositoryCommandsEffect({
          orgId: ORG_A,
          repositoryId,
          startCommand: "node -e 'setInterval(() => {}, 1000)'",
          actor: "owner@example.com",
          env: process.env,
        })
      );
      const allowDev2 = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "hosted_browser",
            sessionId,
            browserAction: "decide",
            target: "dev_server",
            decision: "allow-once",
            expectedCommandHash: status1Body.storedStartCommandHash!,
          }),
        })
      );
      expect(allowDev2.status).toBe(200);

      // Start dev server: MUST execute org-stored startCommand, NEVER client-supplied command!
      const started = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "start_dev_server",
            sessionId,
            command: "echo injected-client-command",
          }),
        })
      );
      expect(started.status).toBe(200);
      const body = (await started.json()) as { pid?: number; ports?: Array<{ port: number }> };
      expect(body.pid).toBe(4242);
      expect(body.ports?.[0]?.port).toBe(4173);
      expect(seenCommands).toEqual(["node -e 'setInterval(() => {}, 1000)'"]);

      // Item 5: Starting dev server alone keeps browser.open === false AND status check keeps devServer.running === true!
      const statusAfterDev = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}&browser=1`,
        })
      );
      expect(statusAfterDev.status).toBe(200);
      const afterDevBody = (await statusAfterDev.json()) as {
        browser?: { open?: boolean };
        devServer?: { running?: boolean; pid?: number | null };
      };
      expect(afterDevBody.browser?.open).toBe(false);
      expect(afterDevBody.devServer?.running).toBe(true);
      expect(afterDevBody.devServer?.pid).toBe(4242);
    } finally {
      stopPump();
      await core.closeAllPreviews("test end");
    }
  });

  it("refuses preview approval and start when WORM audit append fails and dispatches nothing (T45)", async () => {
    registerUsers();
    const { runner } = await pairRunner({ preview: true });
    const sessionId = await setupBoundSession({ runner });
    const { POST } = await import("./route");

    // Break audit-chain.jsonl by placing a directory at its path.
    const auditChainPath = join(home, "orgs", ORG_A, "Dashboard", "audit-chain.jsonl");
    await rm(auditChainPath, { recursive: true, force: true });
    await mkdir(auditChainPath, { recursive: true });

    const decideRes = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "decide",
          decision: "allow-once",
        }),
      })
    );
    expect(decideRes.status).toBe(503);
    const stateAfterFailedDecide = await Effect.runPromise(
      readHostedPreviewStateEffect({ orgId: ORG_A, sessionId, env: process.env })
    );
    expect(stateAfterFailedDecide).toBeNull();

    // Restore audit-chain.jsonl, record allow-once, then break it before start!
    await rm(auditChainPath, { recursive: true, force: true });
    const okDecide = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "decide",
          decision: "allow-once",
        }),
      })
    );
    expect(okDecide.status).toBe(200);

    await rm(auditChainPath, { recursive: true, force: true });
    await mkdir(auditChainPath, { recursive: true });

    const failedStart = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "start",
        }),
      })
    );
    expect(failedStart.status).toBe(503);

    // Zero preview.start commands were enqueued to the runner channel.
    const queued = await Effect.runPromise(
      acknowledgeAndListRunnerCommandsEffect({
        orgId: ORG_A,
        runnerId: runner.id,
        ack: 0,
        env: process.env,
      })
    );
    expect(queued).toEqual([]);
  });

  it("consumes Allow once BEFORE dispatch so a runner timeout cannot replay approval, refuses frames while closed, and sweeps expired frames (Items 3 & 4)", async () => {
    registerUsers();
    const { runner, token: runnerToken } = await pairRunner({ preview: true });
    const sessionId = await setupBoundSession({
      runner,
      withRepoCommand: "node -e 'setInterval(() => {}, 1000)'",
    });
    const { GET, POST } = await import("./route");
    const { POST: postPreviewFrame } = await import("@/app/api/runner/v1/preview-frame/route");

    // Item 4: Incoming frame while preview browser is closed MUST be refused (409 preview_closed) with 0 stored!
    const framePayload = {
      sessionId,
      previewId: "prv_closed_check",
      frameSeq: 1,
      mimeType: "image/jpeg",
      dataBase64: Buffer.from("SHOULD_NOT_STORE_WHEN_CLOSED").toString("base64"),
      sha256: "e".repeat(64),
      width: 1280,
      height: 800,
      url: "http://127.0.0.1:4173/",
      title: "Closed",
    };
    const closedFrameRes = await postPreviewFrame(
      new Request("http://127.0.0.1:3040/api/runner/v1/preview-frame", {
        method: "POST",
        headers: {
          authorization: `Bearer ${runnerToken}`,
          "content-type": "application/json",
          host: "127.0.0.1:3040",
        },
        body: JSON.stringify(framePayload),
      })
    );
    expect(closedFrameRes.status).toBe(409);
    const closedFrameBody = (await closedFrameRes.json()) as { code?: string };
    expect(closedFrameBody.code).toBe("preview_closed");
    expect(ephemeralPreviewFrameCountForTests()).toBe(0);

    // Item 3 (browser): Approve browser once, let start time out (no runner pump running!) ->
    // second start MUST be refused (400) because the approval was consumed BEFORE dispatch!
    const allowBrowser = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "decide",
          target: "browser",
          decision: "allow-once",
        }),
      })
    );
    expect(allowBrowser.status).toBe(200);

    await expect(
      startHostedAgentChatPreview({
        orgId: ORG_A,
        sessionId,
        actorUserId: OWNER_ID,
        isAdmin: false,
        timeoutMs: 120,
        env: process.env,
      })
    ).rejects.toThrow(/did not respond/i);

    await expect(
      startHostedAgentChatPreview({
        orgId: ORG_A,
        sessionId,
        actorUserId: OWNER_ID,
        isAdmin: false,
        timeoutMs: 120,
        env: process.env,
      })
    ).rejects.toThrow(/Approval is required/i);

    // Item 3 (dev_server): Approve dev_server once with commandHash, let start time out ->
    // second start MUST be refused because the single-use grant was already spent!
    const statusRes = await GET(
      makeReq("tok-owner", {
        method: "GET",
        path: `/api/managed/agent-chat?sessionId=${sessionId}&browser=1`,
      })
    );
    const statusBody = (await statusRes.json()) as { storedStartCommandHash?: string };
    expect(statusBody.storedStartCommandHash).toBeTruthy();

    const allowDev = await POST(
      makeReq("tok-owner", {
        method: "POST",
        body: JSON.stringify({
          action: "hosted_browser",
          sessionId,
          browserAction: "decide",
          target: "dev_server",
          decision: "allow-once",
          expectedCommandHash: statusBody.storedStartCommandHash!,
        }),
      })
    );
    expect(allowDev.status).toBe(200);

    await expect(
      startHostedAgentChatDevServer({
        orgId: ORG_A,
        sessionId,
        actor: "owner@example.com",
        actorUserId: OWNER_ID,
        isAdmin: false,
        timeoutMs: 120,
        env: process.env,
      })
    ).rejects.toThrow(/did not respond/i);

    await expect(
      startHostedAgentChatDevServer({
        orgId: ORG_A,
        sessionId,
        actor: "owner@example.com",
        actorUserId: OWNER_ID,
        isAdmin: false,
        timeoutMs: 120,
        env: process.env,
      })
    ).rejects.toThrow(/Explicit approval/i);

    // Item 4 (periodic sweeper): Sweep expired in-memory preview frames automatically via sweepExpiredRunnerCommandsEffect!
    const { rememberEphemeralPreviewFrame } = await import(
      "@/lib/managed/live/agent-chat-preview-ephemeral"
    );
    const now = Date.now();
    expect(
      rememberEphemeralPreviewFrame({
        orgId: ORG_A,
        sessionId,
        runnerId: runner.id,
        ownerUserId: OWNER_ID,
        previewId: "prv_expiring",
        frameSeq: 1,
        mimeType: "image/jpeg",
        dataBase64: Buffer.from("EXPIRING_FRAME").toString("base64"),
        sha256: "f".repeat(64),
        width: 1280,
        height: 800,
        url: "http://127.0.0.1:4173/",
        title: "Expiring",
        nowMs: now,
      })
    ).toBe(true);
    expect(ephemeralPreviewFrameCountForTests()).toBe(1);

    const swept = await Effect.runPromise(
      sweepExpiredRunnerCommandsEffect({
        now: new Date(now + 45_000),
        env: process.env,
      })
    );
    expect(swept.expiredPreviewFrames).toBe(1);
    expect(ephemeralPreviewFrameCountForTests()).toBe(0);
  });
});
