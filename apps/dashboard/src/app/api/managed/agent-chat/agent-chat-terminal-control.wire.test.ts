/**
 * T42 Terminal wire tests: hosted interactive terminal over the T08/T42 runner channel.
 *
 * Proves:
 * - Owner on Cloud: allowed after "Allow once" approval (persisted in encrypted store,
 *   not process-local Map), input -> output roundtrip, resize, close.
 * - Automatic close on: (a) 30-minute idle timeout, (b) runner disconnect/revoke,
 *   (c) thread archive and thread delete.
 * - Strict owner-only enforcement on server AND runner:
 *   second org member AND non-owner org admin are refused (403).
 * - Thread with no runner returns 409 (hosted_execution_blocked) for every pty_* action.
 * - Secret scrubbing & encryption at rest & input size cap.
 * - 50 ms fast polling when terminal is open (vs 300 ms idle) + 50 ms output coalescing.
 * - Measured keystroke-to-echo roundtrip latency through real HTTP `/api/runner/v1/*`
 *   + `runCloudClient` + `POST /api/managed/agent-chat`.
 */
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  RUNNER_TERMINAL_INPUT_MAX_BYTES,
  createConsoleRunnerCore,
  runCloudClient,
  writeRunnerProjects,
  type ConsoleRunnerCore,
  type SessionEnvelope,
} from "clawql-agents";
import { CONNECTION_SECRETS_ENC_PREFIX } from "clawql-core";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  listState,
  readState,
  readStateText,
} from "../../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  HOSTED_EXECUTION_BLOCKED_CODE,
  HOSTED_EXECUTION_BLOCKED_MESSAGE,
} from "@/lib/managed/live/hosted-execution-guard";
import { resetAgentChatTerminalApprovals } from "@/lib/managed/live/agent-chat-pty";
import {
  HOSTED_TERMINAL_CLEANUP_ORPHAN_TTL_MS,
  appendHostedTerminalOutputEffect,
  failNextHostedTerminalDeleteForTests,
  readHostedTerminalChunksAfterEffect,
  readHostedTerminalStateEffect,
  setBeforeTerminalOutputWriteHookForTests,
  sweepPendingTerminalCleanupsEffect,
} from "@/lib/managed/live/agent-chat-terminal-store";
import { failNextDeleteSessionJournalSaveForTests } from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  applyTerminalSeqSnapshot,
  createTerminalSeqStreamState,
} from "@/lib/managed/terminal-input-queue";
import { blockSessionsForRevokedRunnerEffect } from "@/lib/managed/live/agent-chat-turn/hosted-runner-turn";
import {
  RUNNER_POLL_INTERVAL_MS,
  RUNNER_TERMINAL_POLL_INTERVAL_MS,
  acknowledgeAndListRunnerCommandsEffect,
  applyRunnerEventsEffect,
  bindAgentChatSessionToRunnerEffect,
  parseRunnerCapabilities,
  sweepExpiredRunnerCommandsEffect,
  waitForRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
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

const ORG = "org_t42_terminal";
const OWNER_ID = "user_t42_term_owner";
const MEMBER_ID = "user_t42_term_member";
const ADMIN_ID = "user_t42_term_admin";

async function setupGitProject(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "clawql-t42-term-proj-"));
  execFileSync("git", ["init"], { cwd: project });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: project });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: project });
  await writeFile(join(project, "README.md"), "hello terminal\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: project });
  execFileSync("git", ["commit", "-m", "init"], { cwd: project });
  return project;
}

async function readNodeRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function sendWebResponse(webRes: Response, nodeRes: ServerResponse): Promise<void> {
  nodeRes.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => nodeRes.setHeader(key, value));
  const buf = Buffer.from(await webRes.arrayBuffer());
  nodeRes.end(buf);
}

describe("T42 hosted Terminal over runner channel (wire)", () => {
  let stub: SupabaseStub;
  let home: string;
  let runnerHomeDir: string;
  let projectDir: string;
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
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_CONNECTION_SECRETS_KEY",
    "CLAWQL_RUNNER_TERMINAL_IDLE_TIMEOUT_MS",
    "CLAWQL_RUNNER_COMMAND_WAIT_MS",
  ] as const;

  beforeEach(async () => {
    resetManagedRateLimitBucketsForTests();
    resetAgentChatTerminalApprovals();
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t42-term-");
    runnerHomeDir = await mkdtemp(join(tmpdir(), "clawql-t42-term-runner-"));
    projectDir = await setupGitProject();
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://console.example.test",
        CLAWQL_CONNECTION_SECRETS_KEY: "b".repeat(64),
      },
    });
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({
      orgId: ORG,
      userId: OWNER_ID,
      email: "owner@example.com",
      role: "Member",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: MEMBER_ID,
      email: "member@example.com",
      role: "Member",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: ADMIN_ID,
      email: "admin@example.com",
      role: "Admin",
    });

    stub.users.set("tok-owner", {
      id: OWNER_ID,
      email: "owner@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "T42 Terminal" },
      user_metadata: {},
    });
    stub.users.set("tok-member", {
      id: MEMBER_ID,
      email: "member@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "T42 Terminal" },
      user_metadata: {},
    });
    stub.users.set("tok-admin", {
      id: ADMIN_ID,
      email: "admin@example.com",
      app_metadata: { role: "Admin", org_id: ORG, org_name: "T42 Terminal" },
      user_metadata: {},
    });
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    await rm(runnerHomeDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
  });

  function makeReq(token: string, body: Record<string, unknown>): Request {
    const headers = new Headers();
    headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    return new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  }

  async function pairOwnerRunner(options?: {
    readonly terminal?: boolean;
  }): Promise<{ readonly runner: RunnerRecord; readonly token: string }> {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: OWNER_ID, env: process.env })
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
    const caps = parseRunnerCapabilities({
      agents: [{ id: "claude", label: "Claude", available: true, reason: null }],
      projects: [{ id: "proj_1", name: "repo" }],
      sandbox: "none",
      localModel: null,
      runnerVersion: "0.1.0",
      protocolVersion: 1,
      files: true,
      ...(options?.terminal !== undefined ? { terminal: options.terminal } : { terminal: true }),
    });
    expect(caps).not.toBeNull();
    await Effect.runPromise(
      updateRunnerCapabilitiesEffect({
        orgId: ORG,
        runnerId: consumed.runnerId,
        capabilities: caps!,
        env: process.env,
      })
    );
    const loaded = await Effect.runPromise(
      getRunnerRecordEffect({ orgId: ORG, runnerId: consumed.runnerId, env: process.env })
    );
    expect(loaded).not.toBeNull();
    return { runner: loaded!, token: consumed.token };
  }

  async function createSession(input: {
    readonly ownerUserId: string;
    readonly runnerId?: string | null;
  }): Promise<string> {
    const session = createAgentChatSession({
      title: "Terminal thread",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude Code",
      modelId: "Agent default",
      createdByUserId: input.ownerUserId,
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: session,
        }),
      })
    );
    if (input.runnerId) {
      await Effect.runPromise(
        bindAgentChatSessionToRunnerEffect({
          orgId: ORG,
          sessionId: session.id,
          runnerId: input.runnerId,
          projectId: "proj_1",
          env: process.env,
        })
      );
    }
    return session.id;
  }

  function createLiveRunnerCore(input: {
    readonly runner: RunnerRecord;
    readonly runnerEnv: NodeJS.ProcessEnv;
    readonly terminalIdleTimeoutMs?: number;
    readonly terminalFlushMs?: number;
    readonly onEmitted?: (envelope: SessionEnvelope) => void;
  }): { readonly core: ConsoleRunnerCore; readonly flushEvents: () => Promise<void> } {
    const pending: SessionEnvelope[] = [];
    let chain = Promise.resolve();
    const drain = (): Promise<void> => {
      const next = chain.then(async () => {
        while (pending.length > 0) {
          const batch = pending.splice(0, pending.length);
          const refreshed =
            (await Effect.runPromise(
              getRunnerRecordEffect({ orgId: ORG, runnerId: input.runner.id, env: process.env })
            )) ?? input.runner;
          await Effect.runPromise(
            applyRunnerEventsEffect({
              orgId: ORG,
              runner: refreshed,
              envelopes: batch,
              env: process.env,
            })
          ).catch(() => undefined);
        }
      });
      chain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    };
    const core = createConsoleRunnerCore({
      env: input.runnerEnv,
      hostLabel: input.runner.label,
      workspaceMode: "customer",
      terminalFlushMs: input.terminalFlushMs ?? 50,
      terminalIdleTimeoutMs: input.terminalIdleTimeoutMs,
      resolveLaunch: () => null,
      resolveProjectFolder: (projectId) => (projectId === "proj_1" ? projectDir : null),
      emit: (envelope) => {
        input.onEmitted?.(envelope);
        pending.push(envelope);
        void drain();
      },
    });
    return { core, flushEvents: drain };
  }

  function startPump(input: {
    readonly runner: RunnerRecord;
    readonly core: ConsoleRunnerCore;
    readonly flushEvents: () => Promise<void>;
  }): () => Promise<void> {
    let stopped = false;
    let ack: number | null = null;
    const loop = (async () => {
      while (!stopped) {
        const commands = await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId: ORG,
            runnerId: input.runner.id,
            ack,
            env: process.env,
          })
        );
        for (const cmd of commands) {
          ack = Math.max(ack ?? 0, cmd.seq);
          await input.core.handle(cmd.envelope, ORG);
          await input.flushEvents();
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    })();
    return async () => {
      stopped = true;
      await loop;
      input.core.closeAllTerminals("test shutdown");
      await input.flushEvents();
    };
  }

  async function startSessionOnCore(
    core: ConsoleRunnerCore,
    flushEvents: () => Promise<void>,
    sessionId: string
  ): Promise<void> {
    await core.handle(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId,
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: ORG,
          workspaceRoot: "",
          codingAgent: "claude",
          modelId: null,
          projectId: "proj_1",
          ownerUserId: OWNER_ID,
        },
      },
      ORG
    );
    await flushEvents();
  }

  it("enforces owner-only access (refuses 2nd member AND non-owner org admin) and supports approval, input/output, resize, secret scrubbing, and close", async () => {
    const { runner } = await pairOwnerRunner({ terminal: true });
    const sessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    const runnerEnv: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
    const emitted: SessionEnvelope[] = [];
    const { core, flushEvents } = createLiveRunnerCore({
      runner,
      runnerEnv,
      onEmitted: (env) => emitted.push(env),
    });
    await startSessionOnCore(core, flushEvents, sessionId);
    const stop = startPump({ runner, core, flushEvents });

    try {
      const { POST } = await import("./route");

      // Second org member AND non-owner org admin are both refused (403) on EVERY terminal action.
      for (const token of ["tok-member", "tok-admin"] as const) {
        for (const payload of [
          { action: "pty_status", sessionId },
          { action: "pty_decide", sessionId, decision: "allow-once" },
          { action: "pty_attach", sessionId, cols: 80, rows: 24 },
          { action: "pty_input", sessionId, data: "whoami\n" },
          { action: "pty_resize", sessionId, cols: 100, rows: 30 },
          { action: "pty_read", sessionId },
          { action: "pty_close", sessionId },
        ]) {
          const res = await POST(makeReq(token, payload));
          expect(res.status, `${token} ${payload.action}`).toBe(403);
        }
      }

      // Runner itself ALSO refuses non-owner direct control.invoke (defense in depth).
      await core.handle(
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId,
          seq: 99,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_non_owner_runner_check",
            ownerUserId: ADMIN_ID,
            command: { kind: "terminal.open", cols: 80, rows: 24 },
          },
        },
        ORG
      );
      const runnerRefusal = emitted.find(
        (env) =>
          env.event.type === "control.result" &&
          env.event.requestId === "ctrl_non_owner_runner_check"
      );
      expect(runnerRefusal?.event.type === "control.result" && runnerRefusal.event.ok).toBe(false);
      expect(runnerRefusal?.event.type === "control.result" && runnerRefusal.event.error).toMatch(
        /Only the thread owner/i
      );

      // Owner status before approval: available=true, approval="required".
      const statusBefore = await POST(makeReq("tok-owner", { action: "pty_status", sessionId }));
      expect(statusBefore.status).toBe(200);
      const statusBody = (await statusBefore.json()) as {
        terminal: { available: boolean; approval: string; pty: unknown };
      };
      expect(statusBody.terminal.available).toBe(true);
      expect(statusBody.terminal.approval).toBe("required");

      // Owner cannot open before approval.
      const attachBefore = await POST(makeReq("tok-owner", { action: "pty_attach", sessionId }));
      expect(attachBefore.status).toBe(400);

      // Owner approves ("allow-once").
      const decideRes = await POST(
        makeReq("tok-owner", { action: "pty_decide", sessionId, decision: "allow-once" })
      );
      expect(decideRes.status).toBe(200);

      // Clear process-local map to prove approval is persisted (two-server safe, not in-memory Map!).
      resetAgentChatTerminalApprovals();

      // Owner opens terminal after approval.
      const openRes = await POST(
        makeReq("tok-owner", { action: "pty_attach", sessionId, cols: 88, rows: 26 })
      );
      expect(openRes.status).toBe(200);
      const openBody = (await openRes.json()) as {
        pty: { ptyId: string; cwd: string; cols: number; rows: number; alive: boolean };
      };
      expect(openBody.pty.alive).toBe(true);
      expect(openBody.pty.cols).toBe(88);
      expect(openBody.pty.rows).toBe(26);
      expect(openBody.pty.cwd).toContain(sessionId);

      // Oversized input is rejected with 400.
      const bigInputRes = await POST(
        makeReq("tok-owner", {
          action: "pty_input",
          sessionId,
          data: "x".repeat(RUNNER_TERMINAL_INPUT_MAX_BYTES + 1),
        })
      );
      expect(bigInputRes.status).toBe(400);

      // Owner sends input with a secret and a normal marker; secret must be scrubbed!
      const leakedSecret = "sk-live-terminal-secret-value-99999999";
      const inputRes = await POST(
        makeReq("tok-owner", {
          action: "pty_input",
          sessionId,
          data: `printf 'hello-t42 secret=${leakedSecret}\\n'\n`,
        })
      );
      expect(inputRes.status).toBe(200);

      // Poll pty_read until output arrives via runner -> events -> encrypted store.
      let scrollback = "";
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !scrollback.includes("hello-t42")) {
        const readRes = await POST(makeReq("tok-owner", { action: "pty_read", sessionId }));
        expect(readRes.status).toBe(200);
        const body = (await readRes.json()) as { pty: { scrollback: string; alive: boolean } };
        scrollback = body.pty.scrollback;
        if (!scrollback.includes("hello-t42")) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      }
      expect(scrollback).toContain("hello-t42");
      expect(scrollback).toContain("[API key omitted]");
      expect(scrollback).not.toContain(leakedSecret);

      // Stored terminal metadata AND chunk files on disk must be encrypted (no plaintext!).
      const rawDisk = await readStateText(
        join(home, "orgs", ORG, "Dashboard", "agent-chat-terminals", `${sessionId}.json`)
      );
      expect(rawDisk).toContain(CONNECTION_SECRETS_ENC_PREFIX);
      expect(rawDisk).not.toContain("hello-t42");
      expect(rawDisk).not.toContain(leakedSecret);
      const chunksDir = join(
        home,
        "orgs",
        ORG,
        "Dashboard",
        "agent-chat-terminal-chunks",
        sessionId
      );
      const chunkFiles = await listState(chunksDir);
      expect(chunkFiles.length).toBeGreaterThanOrEqual(1);
      for (const file of chunkFiles) {
        const rawChunk = await readStateText(join(chunksDir, file));
        expect(rawChunk).toContain(CONNECTION_SECRETS_ENC_PREFIX);
        expect(rawChunk).not.toContain("hello-t42");
        expect(rawChunk).not.toContain(leakedSecret);
      }

      // Owner resizes terminal.
      const resizeRes = await POST(
        makeReq("tok-owner", { action: "pty_resize", sessionId, cols: 132, rows: 40 })
      );
      expect(resizeRes.status).toBe(200);
      const resizedBody = (await resizeRes.json()) as { pty: { cols: number; rows: number } };
      expect(resizedBody.pty.cols).toBe(132);
      expect(resizedBody.pty.rows).toBe(40);

      // Owner closes terminal.
      const closeRes = await POST(makeReq("tok-owner", { action: "pty_close", sessionId }));
      expect(closeRes.status).toBe(200);
      const closeBody = (await closeRes.json()) as { closed: boolean };
      expect(closeBody.closed).toBe(true);
      expect(core.hasActiveTerminal(sessionId)).toBe(false);

      // Review item 5: "Allow once" was consumed when the terminal opened — reopening requires fresh approval!
      const statusAfterClose = await POST(
        makeReq("tok-owner", { action: "pty_status", sessionId })
      );
      expect(statusAfterClose.status).toBe(200);
      const statusAfterCloseBody = (await statusAfterClose.json()) as {
        terminal: { approval: string };
      };
      expect(statusAfterCloseBody.terminal.approval).toBe("required");
      const reopenWithoutApproval = await POST(
        makeReq("tok-owner", { action: "pty_attach", sessionId, cols: 80, rows: 24 })
      );
      expect(reopenWithoutApproval.status).toBe(400);
      // Fresh "Allow once" allows reopening cleanly.
      expect(
        (
          await POST(
            makeReq("tok-owner", { action: "pty_decide", sessionId, decision: "allow-once" })
          )
        ).status
      ).toBe(200);
      const reopenWithApproval = await POST(
        makeReq("tok-owner", { action: "pty_attach", sessionId, cols: 80, rows: 24 })
      );
      expect(reopenWithApproval.status).toBe(200);
      await POST(makeReq("tok-owner", { action: "pty_close", sessionId }));
    } finally {
      await stop();
    }
  });

  it("returns 409 hosted_execution_blocked for no-runner threads and refuses runners without capabilities.terminal", async () => {
    const { POST } = await import("./route");

    // Thread with no runner -> 409 hosted_execution_blocked for every pty_* action.
    const noRunnerSession = await createSession({ ownerUserId: OWNER_ID, runnerId: null });
    for (const payload of [
      { action: "pty_status", sessionId: noRunnerSession },
      { action: "pty_decide", sessionId: noRunnerSession, decision: "allow-once" },
      { action: "pty_create", sessionId: noRunnerSession },
      { action: "pty_attach", sessionId: noRunnerSession },
      { action: "pty_input", sessionId: noRunnerSession, data: "ls\n" },
      { action: "pty_resize", sessionId: noRunnerSession, cols: 80, rows: 24 },
      { action: "pty_read", sessionId: noRunnerSession },
      { action: "pty_close", sessionId: noRunnerSession },
    ]) {
      const res = await POST(makeReq("tok-owner", payload));
      expect(res.status, payload.action).toBe(409);
      const body = (await res.json()) as { code?: string; error?: string };
      expect(body.code).toBe(HOSTED_EXECUTION_BLOCKED_CODE);
      expect(body.error).toBe(HOSTED_EXECUTION_BLOCKED_MESSAGE);
    }

    // Runner without capabilities.terminal -> unavailable on status, 409 on decide/attach.
    const { runner } = await pairOwnerRunner({ terminal: false });
    const oldRunnerSession = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    const statusRes = await POST(
      makeReq("tok-owner", { action: "pty_status", sessionId: oldRunnerSession })
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      terminal: { available: boolean; reason: string | null };
    };
    expect(statusBody.terminal.available).toBe(false);
    expect(statusBody.terminal.reason).toMatch(/Update the runner/i);

    const decideOld = await POST(
      makeReq("tok-owner", {
        action: "pty_decide",
        sessionId: oldRunnerSession,
        decision: "allow-once",
      })
    );
    expect(decideOld.status).toBe(409);
  });

  it("auto-closes terminal on idle timeout, runner disconnect/revoke, and thread archive/delete", async () => {
    const { POST } = await import("./route");

    // 1. Idle timeout auto-close (using short idle timeout override).
    process.env.CLAWQL_RUNNER_TERMINAL_IDLE_TIMEOUT_MS = "600";
    const { runner: r1 } = await pairOwnerRunner({ terminal: true });
    const idleSession = await createSession({ ownerUserId: OWNER_ID, runnerId: r1.id });
    const env1: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
    const { core: c1, flushEvents: f1 } = createLiveRunnerCore({
      runner: r1,
      runnerEnv: env1,
      terminalIdleTimeoutMs: 600,
    });
    await startSessionOnCore(c1, f1, idleSession);
    const stop1 = startPump({ runner: r1, core: c1, flushEvents: f1 });
    try {
      await POST(
        makeReq("tok-owner", {
          action: "pty_decide",
          sessionId: idleSession,
          decision: "allow-once",
        })
      );
      const openRes = await POST(
        makeReq("tok-owner", { action: "pty_attach", sessionId: idleSession })
      );
      expect(openRes.status).toBe(200);
      expect(c1.hasActiveTerminal(idleSession)).toBe(true);
      const idleDeadline = Date.now() + 2_500;
      while (Date.now() < idleDeadline && c1.hasActiveTerminal(idleSession)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await f1();
      expect(c1.hasActiveTerminal(idleSession)).toBe(false);
      const stateAfterIdle = await Effect.runPromise(
        readHostedTerminalStateEffect({ orgId: ORG, sessionId: idleSession, env: process.env })
      );
      expect(stateAfterIdle?.alive).toBe(false);
      expect(stateAfterIdle?.closedReason).toMatch(/30 minutes of inactivity/i);
    } finally {
      delete process.env.CLAWQL_RUNNER_TERMINAL_IDLE_TIMEOUT_MS;
      await stop1();
    }

    // 2. Thread archive & delete auto-close.
    const { runner: r2 } = await pairOwnerRunner({ terminal: true });
    const archSession = await createSession({ ownerUserId: OWNER_ID, runnerId: r2.id });
    const delSession = await createSession({ ownerUserId: OWNER_ID, runnerId: r2.id });
    const { core: c2, flushEvents: f2 } = createLiveRunnerCore({ runner: r2, runnerEnv: env1 });
    await startSessionOnCore(c2, f2, archSession);
    await startSessionOnCore(c2, f2, delSession);
    const stop2 = startPump({ runner: r2, core: c2, flushEvents: f2 });
    try {
      for (const sid of [archSession, delSession]) {
        await POST(
          makeReq("tok-owner", { action: "pty_decide", sessionId: sid, decision: "allow-once" })
        );
        expect(
          (await POST(makeReq("tok-owner", { action: "pty_attach", sessionId: sid }))).status
        ).toBe(200);
      }
      expect(c2.hasActiveTerminal(archSession)).toBe(true);
      expect(c2.hasActiveTerminal(delSession)).toBe(true);

      // Produce output chunks on delSession and confirm state + chunk files exist before deletion.
      expect(
        (
          await POST(
            makeReq("tok-owner", {
              action: "pty_input",
              sessionId: delSession,
              data: "printf 'delete-cleanup-check\\n'\n",
            })
          )
        ).status
      ).toBe(200);
      const delChunksDir = join(
        home,
        "orgs",
        ORG,
        "Dashboard",
        "agent-chat-terminal-chunks",
        delSession
      );
      const delMetaPath = join(
        home,
        "orgs",
        ORG,
        "Dashboard",
        "agent-chat-terminals",
        `${delSession}.json`
      );
      const chunkWaitDeadline = Date.now() + 5_000;
      let chunksBeforeDelete: string[] = [];
      while (Date.now() < chunkWaitDeadline) {
        try {
          chunksBeforeDelete = await listState(delChunksDir);
          if (chunksBeforeDelete.length > 0) break;
        } catch {
          // wait for chunk flush
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(chunksBeforeDelete.length).toBeGreaterThanOrEqual(1);
      expect(await readStateText(delMetaPath)).toContain(delSession);

      const archRes = await POST(
        makeReq("tok-owner", { action: "archive_session", sessionId: archSession })
      );
      expect(archRes.status).toBe(200);
      const delRes = await POST(
        makeReq("tok-owner", { action: "delete_session", sessionId: delSession })
      );
      expect(delRes.status).toBe(200);

      const deadline = Date.now() + 3_000;
      while (
        Date.now() < deadline &&
        (c2.hasActiveTerminal(archSession) || c2.hasActiveTerminal(delSession))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await f2();
      expect(c2.hasActiveTerminal(archSession)).toBe(false);
      expect(c2.hasActiveTerminal(delSession)).toBe(false);

      // Deleting the thread must remove BOTH all terminal chunk files AND the terminal state file!
      expect(
        await Effect.runPromise(
          readHostedTerminalStateEffect({ orgId: ORG, sessionId: delSession, env: process.env })
        )
      ).toBeNull();
      await expect(listState(delChunksDir)).rejects.toThrow();
      await expect(readStateText(delMetaPath)).rejects.toThrow();
    } finally {
      await stop2();
    }

    // 3. Disconnect / revoke auto-closes terminal and keeps thread readable.
    const { runner: r3 } = await pairOwnerRunner({ terminal: true });
    const discSession = await createSession({ ownerUserId: OWNER_ID, runnerId: r3.id });
    const { core: c3, flushEvents: f3 } = createLiveRunnerCore({ runner: r3, runnerEnv: env1 });
    await startSessionOnCore(c3, f3, discSession);
    const stop3 = startPump({ runner: r3, core: c3, flushEvents: f3 });
    try {
      await POST(
        makeReq("tok-owner", {
          action: "pty_decide",
          sessionId: discSession,
          decision: "allow-once",
        })
      );
      expect(
        (await POST(makeReq("tok-owner", { action: "pty_attach", sessionId: discSession }))).status
      ).toBe(200);
      await Effect.runPromise(
        revokeRunnerEffect({
          orgId: ORG,
          runnerId: r3.id,
          actorUserId: OWNER_ID,
          actorIsAdmin: false,
          env: process.env,
        })
      );
      await Effect.runPromise(
        blockSessionsForRevokedRunnerEffect({ orgId: ORG, runnerId: r3.id, env: process.env })
      );
      const stateAfterRevoke = await Effect.runPromise(
        readHostedTerminalStateEffect({ orgId: ORG, sessionId: discSession, env: process.env })
      );
      expect(stateAfterRevoke?.alive).toBe(false);
      const statusAfterRevoke = await POST(
        makeReq("tok-owner", { action: "pty_status", sessionId: discSession })
      );
      expect(statusAfterRevoke.status).toBe(200);
      const bodyAfterRevoke = (await statusAfterRevoke.json()) as {
        terminal: { available: boolean; reason: string | null };
      };
      expect(bodyAfterRevoke.terminal.available).toBe(false);
      expect(bodyAfterRevoke.terminal.reason).toMatch(/offline/i);
    } finally {
      await stop3();
    }
  });

  it("switches server command polling from 300 ms to 50 ms while terminal is open and measures keystroke-to-echo latency", async () => {
    const { runner, token: runnerToken } = await pairOwnerRunner({ terminal: true });
    const sessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    const runnerEnv: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
    writeRunnerProjects([{ id: "proj_1", folder: projectDir }], runnerEnv);

    // 1. Verify poll cadence before terminal opens = 300 ms.
    const idleDelays: number[] = [];
    await Effect.runPromise(
      waitForRunnerCommandsEffect({
        token: runnerToken,
        ack: null,
        waitMs: 350,
        env: process.env,
        onPollDelay: (ms) => idleDelays.push(ms),
      })
    );
    expect(idleDelays.length).toBeGreaterThanOrEqual(1);
    expect(idleDelays.every((d) => d === RUNNER_POLL_INTERVAL_MS)).toBe(true);

    // 2. Spin up real HTTP server mounting /api/runner/v1/* + /api/managed/agent-chat and real runCloudClient!
    const helloRoute = await import("@/app/api/runner/v1/hello/route");
    const commandsRoute = await import("@/app/api/runner/v1/commands/route");
    const eventsRoute = await import("@/app/api/runner/v1/events/route");
    const agentChatRoute = await import("./route");

    process.env.CLAWQL_RUNNER_COMMAND_WAIT_MS = "1500";
    const server = createServer(async (req, res) => {
      try {
        const url = `http://127.0.0.1${req.url ?? "/"}`;
        const bodyText =
          req.method === "POST" || req.method === "PUT"
            ? await readNodeRequestBody(req)
            : undefined;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }
        const webReq = new Request(url, {
          method: req.method,
          headers,
          body: bodyText,
        });
        const pathname = new URL(url).pathname;
        if (pathname === "/api/runner/v1/hello") {
          await sendWebResponse(await helloRoute.POST(webReq), res);
          return;
        }
        if (pathname === "/api/runner/v1/commands") {
          await sendWebResponse(await commandsRoute.GET(webReq), res);
          return;
        }
        if (pathname === "/api/runner/v1/events") {
          await sendWebResponse(await eventsRoute.POST(webReq), res);
          return;
        }
        if (pathname === "/api/managed/agent-chat") {
          await sendWebResponse(await agentChatRoute.POST(webReq), res);
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      } catch (error) {
        console.error("[t42-terminal-wire-test-server]", error);
        res.statusCode = 500;
        res.end("internal test server error");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind test server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const ac = new AbortController();
    const clientPromise = runCloudClient({
      credentials: {
        url: baseUrl,
        token: runnerToken,
        runnerId: runner.id,
        label: runner.label,
      },
      env: runnerEnv,
      runnerVersion: "0.1.0",
      signal: ac.signal,
      allowLoopbackHttp: true,
      terminalFlushMs: 50,
    }).catch(() => undefined);

    try {
      // Wait for runner /hello to advertise capabilities.terminal === true.
      const helloDeadline = Date.now() + 5_000;
      let advertised = false;
      while (Date.now() < helloDeadline) {
        const rec = await Effect.runPromise(
          getRunnerRecordEffect({ orgId: ORG, runnerId: runner.id, env: process.env })
        );
        if (rec?.capabilities?.terminal === true) {
          advertised = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(advertised).toBe(true);

      // Start the session worktree on the live runner by enqueuing session.start via channel.
      const { enqueueRunnerCommandEffect } = await import("@/lib/managed/live/runner-channel");
      await Effect.runPromise(
        enqueueRunnerCommandEffect({
          orgId: ORG,
          runnerId: runner.id,
          env: process.env,
          envelope: {
            protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
            direction: "console_to_runner",
            sessionId,
            seq: 0,
            at: new Date().toISOString(),
            event: {
              type: "session.start",
              orgId: ORG,
              workspaceRoot: "",
              codingAgent: "claude",
              modelId: null,
              projectId: "proj_1",
              ownerUserId: OWNER_ID,
            },
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 400));

      const postConsole = async (body: Record<string, unknown>) => {
        const res = await fetch(`${baseUrl}/api/managed/agent-chat`, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-owner",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        expect(res.ok, `${String(body.action)} HTTP ${res.status}`).toBe(true);
        return (await res.json()) as Record<string, unknown>;
      };

      const waitForCommandQueueDrained = async (): Promise<void> => {
        const drainDeadline = Date.now() + 5_000;
        while (Date.now() < drainDeadline) {
          const pending = await Effect.runPromise(
            acknowledgeAndListRunnerCommandsEffect({
              orgId: ORG,
              runnerId: runner.id,
              ack: null,
              env: process.env,
            })
          );
          if (pending.length === 0) return;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        throw new Error("timed out waiting for runner to acknowledge commands");
      };

      await postConsole({ action: "pty_decide", sessionId, decision: "allow-once" });
      await postConsole({ action: "pty_attach", sessionId, cols: 80, rows: 24 });
      await waitForCommandQueueDrained();

      // Verify poll cadence while terminal is open = 50 ms!
      const activeDelays: number[] = [];
      await Effect.runPromise(
        waitForRunnerCommandsEffect({
          token: runnerToken,
          ack: null,
          waitMs: 200,
          env: process.env,
          onPollDelay: (ms) => activeDelays.push(ms),
        })
      );
      expect(activeDelays.length).toBeGreaterThanOrEqual(1);
      expect(activeDelays.every((d) => d === RUNNER_TERMINAL_POLL_INTERVAL_MS)).toBe(true);

      // Warm up shell prompt so interactive echo is ready.
      const streamState = createTerminalSeqStreamState();
      const readDelta = async (): Promise<string> => {
        const res = (await postConsole({
          action: "pty_read",
          sessionId,
          afterSeq: streamState.lastSeq,
        })) as {
          pty: {
            ptyId: string;
            seq: number;
            scrollback: string;
            chunks?: { seq: number; data: string }[];
            incremental?: boolean;
          };
        };
        let appended = "";
        applyTerminalSeqSnapshot(streamState, res.pty, (data) => {
          appended += data;
        });
        return appended;
      };

      await postConsole({ action: "pty_input", sessionId, data: "echo __ready__\n" });
      const readyDeadline = Date.now() + 5_000;
      let warmupBuf = "";
      while (Date.now() < readyDeadline) {
        warmupBuf += await readDelta();
        if (warmupBuf.includes("__ready__")) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(warmupBuf).toContain("__ready__");

      // Measure 10 keystroke-to-echo roundtrips using incremental afterSeq reads.
      const keys = ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"];
      const latenciesMs: number[] = [];
      for (const key of keys) {
        await readDelta();
        const t0 = performance.now();
        await postConsole({ action: "pty_input", sessionId, data: key });
        const pollDeadline = Date.now() + 5_000;
        let seen = false;
        let echoed = "";
        while (Date.now() < pollDeadline) {
          echoed += await readDelta();
          if (echoed.includes(key)) {
            latenciesMs.push(performance.now() - t0);
            seen = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(seen, `key ${key} echoed`).toBe(true);
      }

      const sorted = [...latenciesMs].sort((a, b) => a - b);
      const min = sorted[0]!;
      const p50 = sorted[Math.floor(sorted.length / 2)]!;
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
      const max = sorted[sorted.length - 1]!;
      const mean = latenciesMs.reduce((sum, v) => sum + v, 0) / latenciesMs.length;
      console.log(
        `[T42-terminal-latency] samples=${latenciesMs.length} min=${min.toFixed(1)}ms p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms mean=${mean.toFixed(1)}ms`
      );
      expect(p50).toBeLessThan(1_000);

      // Close terminal and confirm server command polling reverts back to 300 ms!
      await postConsole({ action: "pty_close", sessionId });
      await waitForCommandQueueDrained();
      const revertedDelays: number[] = [];
      await Effect.runPromise(
        waitForRunnerCommandsEffect({
          token: runnerToken,
          ack: null,
          waitMs: 450,
          env: process.env,
          onPollDelay: (ms) => revertedDelays.push(ms),
        })
      );
      expect(revertedDelays.length).toBeGreaterThanOrEqual(1);
      expect(revertedDelays.every((d) => d === RUNNER_POLL_INTERVAL_MS)).toBe(true);
    } finally {
      ac.abort();
      await clientPromise;
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  }, 30_000);

  it("streams incremental chunks strictly by afterSeq and never freezes past 256 KiB of output", async () => {
    const { runner } = await pairOwnerRunner({ terminal: true });
    const sessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    const runnerEnv: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
    const { core, flushEvents } = createLiveRunnerCore({ runner, runnerEnv });
    await startSessionOnCore(core, flushEvents, sessionId);
    const stop = startPump({ runner, core, flushEvents });

    try {
      const { POST } = await import("./route");
      await POST(makeReq("tok-owner", { action: "pty_decide", sessionId, decision: "allow-once" }));
      const opened = await POST(makeReq("tok-owner", { action: "pty_attach", sessionId }));
      expect(opened.status).toBe(200);
      const openBody = (await opened.json()) as {
        pty: {
          ptyId: string;
          seq: number;
          scrollback: string;
          chunks?: { seq: number; data: string }[];
        };
      };

      const streamState = createTerminalSeqStreamState();
      const rendered: string[] = [];
      applyTerminalSeqSnapshot(streamState, openBody.pty, (d) => rendered.push(d));

      // Emit > 310 KiB of output paced across 4 batches (each ~79 KiB < 256 KiB single-window cap,
      // separated by 80 ms > 50 ms flushMs) followed by a post-256K marker so the burst flushes
      // incrementally across multiple seq chunks instead of racing a single 50 ms coalescing window.
      // (Split marker literal so bash's echoed command line does not match before Python finishes.)
      const inputRes = await POST(
        makeReq("tok-owner", {
          action: "pty_input",
          sessionId,
          data: `python3 -c 'import sys, time; pad="X"*980\nfor b in range(4):\n  for i in range(80): sys.stdout.write(f"L{b*80+i:04d}-{pad}\\n")\n  sys.stdout.flush()\n  if b < 3: time.sleep(0.08)\nsys.stdout.write("AFTER_" + "256K_MARKER\\n"); sys.stdout.flush()'\n`,
        })
      );
      expect(inputRes.status).toBe(200);

      const deadline = Date.now() + 10_000;
      let nonEmptyReads = 0;
      let emptyCaughtUpReads = 0;
      while (Date.now() < deadline && !rendered.join("").includes("AFTER_256K_MARKER")) {
        const readRes = await POST(
          makeReq("tok-owner", { action: "pty_read", sessionId, afterSeq: streamState.lastSeq })
        );
        expect(readRes.status).toBe(200);
        const body = (await readRes.json()) as {
          pty: {
            ptyId: string;
            seq: number;
            scrollback: string;
            chunks?: { seq: number; data: string }[];
            incremental?: boolean;
          };
        };
        expect(body.pty.incremental).toBe(true);
        // Every returned chunk must strictly satisfy chunk.seq > prior lastSeq.
        for (const chunk of body.pty.chunks ?? []) {
          expect(chunk.seq).toBeGreaterThan(streamState.lastSeq);
        }
        if ((body.pty.chunks?.length ?? 0) > 0) nonEmptyReads += 1;
        applyTerminalSeqSnapshot(streamState, body.pty, (d) => rendered.push(d));
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const fullRendered = rendered.join("");
      expect(fullRendered.length).toBeGreaterThan(256_000);
      expect(fullRendered).toContain("AFTER_256K_MARKER");
      expect(nonEmptyReads).toBeGreaterThanOrEqual(1);

      // Once caught up, pty_read(afterSeq: lastSeq) returns 0 chunks and empty scrollback (no full resend!).
      const caughtUp = await POST(
        makeReq("tok-owner", { action: "pty_read", sessionId, afterSeq: streamState.lastSeq })
      );
      const caughtUpBody = (await caughtUp.json()) as {
        pty: { chunks?: unknown[]; scrollback: string; seq: number };
      };
      if ((caughtUpBody.pty.chunks?.length ?? 0) === 0 && caughtUpBody.pty.scrollback === "") {
        emptyCaughtUpReads += 1;
      }
      expect(emptyCaughtUpReads).toBe(1);

      // Send one MORE command well past 256 KiB and confirm it still renders cleanly!
      await POST(
        makeReq("tok-owner", {
          action: "pty_input",
          sessionId,
          data: "printf '%s_%s\\n' STILL_ALIVE PAST_256K\n",
        })
      );
      const postDeadline = Date.now() + 5_000;
      while (Date.now() < postDeadline && !rendered.join("").includes("STILL_ALIVE_PAST_256K")) {
        const r = await POST(
          makeReq("tok-owner", { action: "pty_read", sessionId, afterSeq: streamState.lastSeq })
        );
        const b = (await r.json()) as {
          pty: {
            ptyId: string;
            seq: number;
            scrollback: string;
            chunks?: { seq: number; data: string }[];
            incremental?: boolean;
          };
        };
        applyTerminalSeqSnapshot(streamState, b.pty, (d) => rendered.push(d));
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(rendered.join("")).toContain("STILL_ALIVE_PAST_256K");
    } finally {
      await stop();
    }
  }, 20_000);

  it("encrypts control.invoke payloads (typed passwords and file writes) at rest in commands.json", async () => {
    const { runner } = await pairOwnerRunner({ terminal: true });
    const sessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    const { enqueueRunnerCommandEffect } = await import("@/lib/managed/live/runner-channel");

    const typedPassword = "SuperSecretTypedPassword_987654321!\n";
    const privateFileText = "PRIVATE_FILE_PAYLOAD_XYZ_12345\n";

    await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId: ORG,
        runnerId: runner.id,
        env: process.env,
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId,
          seq: 0,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_pwd_enc_test_1",
            ownerUserId: OWNER_ID,
            command: { kind: "terminal.input", data: typedPassword },
          },
        },
      })
    );
    await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId: ORG,
        runnerId: runner.id,
        env: process.env,
        envelope: {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId,
          seq: 0,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_file_enc_test_2",
            ownerUserId: OWNER_ID,
            command: {
              kind: "workspace.file.write",
              path: "secret-note.txt",
              content: privateFileText,
              ifMatchContentHash: "a".repeat(64),
            },
          },
        },
      })
    );

    // Raw commands.json on disk must contain ciphertext and ZERO plaintext password or file content!
    const commandsPath = join(
      home,
      "orgs",
      ORG,
      "Dashboard",
      "runner-channel",
      runner.id,
      "commands.json"
    );
    const rawCommandsJson = await readStateText(commandsPath);
    expect(rawCommandsJson).toContain(CONNECTION_SECRETS_ENC_PREFIX);
    expect(rawCommandsJson).not.toContain("SuperSecretTypedPassword_987654321!");
    expect(rawCommandsJson).not.toContain("PRIVATE_FILE_PAYLOAD_XYZ_12345");
    expect(rawCommandsJson).not.toContain("secret-note.txt");

    // Delivery to the authenticated runner decrypts both commands losslessly!
    const delivered = await Effect.runPromise(
      acknowledgeAndListRunnerCommandsEffect({
        orgId: ORG,
        runnerId: runner.id,
        ack: null,
        env: process.env,
      })
    );
    expect(delivered).toHaveLength(2);
    expect(delivered[0]?.envelope.event).toMatchObject({
      type: "control.invoke",
      command: { kind: "terminal.input", data: typedPassword },
    });
    expect(delivered[1]?.envelope.event).toMatchObject({
      type: "control.invoke",
      command: {
        kind: "workspace.file.write",
        path: "secret-note.txt",
        content: privateFileText,
      },
    });
  });

  it("extends fast polling and idle deadline when user types input", async () => {
    const idleTimeoutMs = 1_500;
    process.env.CLAWQL_RUNNER_TERMINAL_IDLE_TIMEOUT_MS = String(idleTimeoutMs);
    const { runner } = await pairOwnerRunner({ terminal: true });
    const sessionId = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    const runnerEnv: NodeJS.ProcessEnv = { ...process.env, CLAWQL_HOME: runnerHomeDir };
    const { core, flushEvents } = createLiveRunnerCore({
      runner,
      runnerEnv,
      terminalIdleTimeoutMs: idleTimeoutMs,
    });
    await startSessionOnCore(core, flushEvents, sessionId);
    const stop = startPump({ runner, core, flushEvents });

    const commandsPath = join(
      home,
      "orgs",
      ORG,
      "Dashboard",
      "runner-channel",
      runner.id,
      "commands.json"
    );
    const readActiveExpiryMs = async (): Promise<number> => {
      const raw = await readState<{
        activeTerminals?: Record<string, string>;
      }>(commandsPath);
      const iso = raw.activeTerminals?.[sessionId];
      return iso ? Date.parse(iso) : 0;
    };

    try {
      const { POST } = await import("./route");
      await POST(makeReq("tok-owner", { action: "pty_decide", sessionId, decision: "allow-once" }));
      expect((await POST(makeReq("tok-owner", { action: "pty_attach", sessionId }))).status).toBe(
        200
      );

      const initialExpiry = await readActiveExpiryMs();
      expect(initialExpiry).toBeGreaterThan(Date.now());

      // Wait 600 ms (900 ms headroom before the 1500 ms TTL), then send input -> must extend both fast-poll and idle timers.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(
        (
          await POST(
            makeReq("tok-owner", {
              action: "pty_input",
              sessionId,
              data: "printf 'kept-alive\\n'\n",
            })
          )
        ).status
      ).toBe(200);

      const extendedExpiry = await readActiveExpiryMs();
      expect(extendedExpiry).toBeGreaterThan(initialExpiry);

      // Wait another 1000 ms (1600+ ms since open > original 1500 ms TTL, 500 ms headroom before extended expiry) -> still alive & fast-polling.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(core.hasActiveTerminal(sessionId)).toBe(true);
      const stillAlive = await POST(
        makeReq("tok-owner", { action: "pty_read", sessionId, afterSeq: 0 })
      );
      expect(stillAlive.status).toBe(200);
      const stillAliveBody = (await stillAlive.json()) as { pty: { alive: boolean } };
      expect(stillAliveBody.pty.alive).toBe(true);
      expect(await readActiveExpiryMs()).toBeGreaterThan(Date.now());

      // Now stop typing and wait past the extended 1500 ms idle window -> auto-closes cleanly.
      const closeDeadline = Date.now() + 3_500;
      while (Date.now() < closeDeadline && core.hasActiveTerminal(sessionId)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await flushEvents();
      }
      expect(core.hasActiveTerminal(sessionId)).toBe(false);
    } finally {
      delete process.env.CLAWQL_RUNNER_TERMINAL_IDLE_TIMEOUT_MS;
      await stop();
    }
  });

  it("cleans up concurrent in-flight terminal.output writes racing with delete_session and retries failed cleanup in the regular sweep", async () => {
    const { POST } = await import("./route");
    const { runner } = await pairOwnerRunner({ terminal: true });

    // 1. Concurrent in-flight terminal.output racing with delete_session -> 0 chunks & 0 state survive!
    const raceSession = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    setBeforeTerminalOutputWriteHookForTests(async () => {
      // Simulate delete_session running and completing AFTER pre-check and BEFORE chunk/meta write!
      const res = await POST(
        makeReq("tok-owner", { action: "delete_session", sessionId: raceSession })
      );
      expect(res.status).toBe(200);
    });
    try {
      const appended = await Effect.runPromise(
        appendHostedTerminalOutputEffect({
          orgId: ORG,
          sessionId: raceSession,
          runnerId: runner.id,
          ownerUserId: OWNER_ID,
          ptyId: "pty_race_delete",
          data: "in-flight-chunk-during-delete\n",
          seq: 1,
          env: process.env,
        })
      );
      expect(appended).toBeNull();
    } finally {
      setBeforeTerminalOutputWriteHookForTests(null);
    }
    expect(
      await Effect.runPromise(
        readHostedTerminalStateEffect({ orgId: ORG, sessionId: raceSession, env: process.env })
      )
    ).toBeNull();
    await expect(
      listState(join(home, "orgs", ORG, "Dashboard", "agent-chat-terminal-chunks", raceSession))
    ).rejects.toThrow();
    await expect(
      readStateText(
        join(home, "orgs", ORG, "Dashboard", "agent-chat-terminals", `${raceSession}.json`)
      )
    ).rejects.toThrow();

    // 2. Failed cleanup during delete_session keeps durable marker -> regular sweep retries and finishes cleanup!
    const retrySession = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });
    await Effect.runPromise(
      appendHostedTerminalOutputEffect({
        orgId: ORG,
        sessionId: retrySession,
        runnerId: runner.id,
        ownerUserId: OWNER_ID,
        ptyId: "pty_retry_sweep",
        data: "chunk-to-retry-on-sweep\n",
        seq: 1,
        env: process.env,
      })
    );
    const cleanupMarkerPath = join(
      home,
      "orgs",
      ORG,
      "Dashboard",
      "agent-chat-terminal-cleanup",
      `${retrySession}.json`
    );
    const retryChunksDir = join(
      home,
      "orgs",
      ORG,
      "Dashboard",
      "agent-chat-terminal-chunks",
      retrySession
    );
    const retryMetaPath = join(
      home,
      "orgs",
      ORG,
      "Dashboard",
      "agent-chat-terminals",
      `${retrySession}.json`
    );

    // Fail the first delete attempt inside delete_session.
    failNextHostedTerminalDeleteForTests(1);
    const delRetryRes = await POST(
      makeReq("tok-owner", { action: "delete_session", sessionId: retrySession })
    );
    expect(delRetryRes.status).toBe(200);
    // Marker stays in place and orphaned chunk still exists until sweep retries!
    expect(await readStateText(cleanupMarkerPath)).toContain(retrySession);
    expect((await listState(retryChunksDir)).length).toBeGreaterThanOrEqual(1);

    // Regular sweep retries cleanup, deletes all chunks + state, and removes the marker!
    const swept = await Effect.runPromise(sweepExpiredRunnerCommandsEffect({ env: process.env }));
    expect(swept.cleanedUpTerminals).toBeGreaterThanOrEqual(1);
    await expect(listState(retryChunksDir)).rejects.toThrow();
    await expect(readStateText(retryMetaPath)).rejects.toThrow();
    await expect(readStateText(cleanupMarkerPath)).rejects.toThrow();
  });

  it("ignores an orphan cleanup marker on a live thread after a failed delete save and drops only the stale marker after 5 minutes", async () => {
    const { POST } = await import("./route");
    const { runner } = await pairOwnerRunner({ terminal: true });
    const aliveSession = await createSession({ ownerUserId: OWNER_ID, runnerId: runner.id });

    await Effect.runPromise(
      appendHostedTerminalOutputEffect({
        orgId: ORG,
        sessionId: aliveSession,
        runnerId: runner.id,
        ownerUserId: OWNER_ID,
        ptyId: "pty_failed_save",
        data: "chunk-before-failed-delete\n",
        seq: 1,
        env: process.env,
      })
    );

    const markerPath = join(
      home,
      "orgs",
      ORG,
      "Dashboard",
      "agent-chat-terminal-cleanup",
      `${aliveSession}.json`
    );

    // Simulate thread journal save failing right after the cleanup marker is written.
    failNextDeleteSessionJournalSaveForTests(1);
    const failedDelete = await POST(
      makeReq("tok-owner", { action: "delete_session", sessionId: aliveSession })
    );
    expect(failedDelete.ok).toBe(false);

    // Orphan cleanup marker exists, while the thread itself stayed alive.
    expect(await readStateText(markerPath)).toContain(aliveSession);

    // New terminal output MUST NOT be dropped just because the orphan marker exists!
    const appended = await Effect.runPromise(
      appendHostedTerminalOutputEffect({
        orgId: ORG,
        sessionId: aliveSession,
        runnerId: runner.id,
        ownerUserId: OWNER_ID,
        ptyId: "pty_failed_save",
        data: "chunk-after-failed-delete\n",
        seq: 2,
        env: process.env,
      })
    );
    expect(appended).not.toBeNull();
    expect(appended?.seq).toBe(2);

    const readAfterAppend = await Effect.runPromise(
      readHostedTerminalChunksAfterEffect({
        orgId: ORG,
        sessionId: aliveSession,
        afterSeq: 0,
        env: process.env,
      })
    );
    expect(readAfterAppend?.chunks).toEqual([
      { seq: 1, data: "chunk-before-failed-delete\n" },
      { seq: 2, data: "chunk-after-failed-delete\n" },
    ]);

    // Sweep before 5 minutes: leaves marker alone and does NOT delete the live thread's output.
    const earlySweep = await Effect.runPromise(
      sweepPendingTerminalCleanupsEffect({
        env: process.env,
        now: new Date(Date.now() + 2 * 60_000),
      })
    );
    expect(earlySweep).toBe(0);
    expect(await readStateText(markerPath)).toContain(aliveSession);
    const stillIntactEarly = await Effect.runPromise(
      readHostedTerminalChunksAfterEffect({
        orgId: ORG,
        sessionId: aliveSession,
        afterSeq: 0,
        env: process.env,
      })
    );
    expect(stillIntactEarly?.chunks).toHaveLength(2);

    // Sweep after 5 minutes: removes the stale orphan marker while preserving 100% of terminal output!
    const lateSweep = await Effect.runPromise(
      sweepPendingTerminalCleanupsEffect({
        env: process.env,
        now: new Date(Date.now() + HOSTED_TERMINAL_CLEANUP_ORPHAN_TTL_MS + 1_000),
      })
    );
    expect(lateSweep).toBe(0);
    await expect(readStateText(markerPath)).rejects.toThrow();
    const stillIntactLate = await Effect.runPromise(
      readHostedTerminalChunksAfterEffect({
        orgId: ORG,
        sessionId: aliveSession,
        afterSeq: 0,
        env: process.env,
      })
    );
    expect(stillIntactLate?.chunks).toEqual([
      { seq: 1, data: "chunk-before-failed-delete\n" },
      { seq: 2, data: "chunk-after-failed-delete\n" },
    ]);
  });
});
