/**
 * T11 follow-up wire test: local git config tamper notice + owner-only accept_git_config
 * over the real runner control channel and Agent Chat HTTP route.
 *
 * Proves:
 * - (a) Owner sees structured old -> new changedSettings + pendingConfigHash, and
 *   accepting with matching expectedConfigHash succeeds (200), clears pendingGitConfigChange,
 *   and unblocks diffs while preserving the prior change list during refusal.
 * - (b) Accepting with a stale expectedConfigHash after config changes again is REFUSED (409).
 * - (c) Second non-admin member AND non-owner org admin are REFUSED (403).
 * - Consecutive turns with the same unaccepted config change emit the refusal notice ONCE.
 */
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  createConsoleRunnerCore,
  loadStoredWorktreeRecord,
  readSessionWorktreeRecord,
  runSafeGit,
  type ConsoleRunnerCore,
  type SessionEnvelope,
} from "clawql-agents";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  invokeRunnerControlEffect,
  RunnerControlError,
} from "@/lib/managed/live/agent-chat-runner-control";
import {
  acknowledgeAndListRunnerCommandsEffect,
  applyRunnerEventsEffect,
  bindAgentChatSessionToRunnerEffect,
  parseRunnerCapabilities,
} from "@/lib/managed/live/runner-channel";
import {
  consumePairingCodeEffect,
  getRunnerRecordEffect,
  issuePairingCodeEffect,
  updateRunnerCapabilitiesEffect,
  type RunnerRecord,
} from "@/lib/managed/live/runners";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_t11_git_cfg";
const OWNER_ID = "user_t11_owner";
const MEMBER_ID = "user_t11_member";
const ADMIN_ID = "user_t11_admin";

const TEST_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
};

function fakeAcpAgent(): string {
  return `#!/usr/bin/env node
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake" } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
      const fs = require("node:fs");
      if (text.includes("turn1")) fs.writeFileSync("kept.txt", "keep-me\\n");
      if (text.includes("turn4")) fs.writeFileSync("unblocked.txt", "after-accept\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok:" + text } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`;
}

async function setupGitProject(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "clawql-t11-wire-proj-"));
  execFileSync("git", ["init"], { cwd: project, env: TEST_GIT_ENV });
  execFileSync("git", ["config", "user.email", "dev@example.com"], {
    cwd: project,
    env: TEST_GIT_ENV,
  });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: project, env: TEST_GIT_ENV });
  await writeFile(join(project, "README.md"), "base\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: project, env: TEST_GIT_ENV });
  execFileSync("git", ["commit", "-m", "init"], { cwd: project, env: TEST_GIT_ENV });
  return project;
}

describe("T11 follow-up accept_git_config over runner channel (wire)", () => {
  let stub: SupabaseStub;
  let home: string;
  let runnerHomeDir: string;
  let projectDir: string;
  let agentPath: string;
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
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t11-gitcfg-");
    runnerHomeDir = await mkdtemp(join(tmpdir(), "clawql-t11-runner-"));
    projectDir = await setupGitProject();
    agentPath = join(runnerHomeDir, "fake-acp");
    await writeFile(agentPath, fakeAcpAgent(), "utf8");
    await chmod(agentPath, 0o755);

    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://console.example.test",
        CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
      },
    });
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({
      orgId: ORG,
      userId: OWNER_ID,
      email: "owner@example.com",
      role: "member",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: MEMBER_ID,
      email: "member@example.com",
      role: "member",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: ADMIN_ID,
      email: "admin@example.com",
      role: "admin",
    });

    stub.users.set("tok-owner", {
      id: OWNER_ID,
      email: "owner@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "SafeGitOrg" },
      user_metadata: {},
    });
    stub.users.set("tok-member", {
      id: MEMBER_ID,
      email: "member@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "SafeGitOrg" },
      user_metadata: {},
    });
    stub.users.set("tok-admin", {
      id: ADMIN_ID,
      email: "admin@example.com",
      app_metadata: { role: "Admin", org_id: ORG, org_name: "SafeGitOrg" },
      user_metadata: {},
    });
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function makeReq(token: string, init: RequestInit & { readonly path?: string } = {}): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    const { path, ...rest } = init;
    return new Request(`http://127.0.0.1:3040${path ?? "/api/managed/agent-chat"}`, {
      ...rest,
      headers,
    });
  }

  async function pairOwnerRunner(): Promise<RunnerRecord> {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: OWNER_ID, env: process.env })
    );
    const consumed = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "Owner Mac",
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
    });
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
    return loaded!;
  }

  async function createSession(runnerId: string): Promise<string> {
    const session = createAgentChatSession({
      title: "Owner safe-git thread",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude Code",
      modelId: "Agent default",
      createdByUserId: OWNER_ID,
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
    await Effect.runPromise(
      bindAgentChatSessionToRunnerEffect({
        orgId: ORG,
        sessionId: session.id,
        runnerId,
        projectId: "proj_1",
        env: process.env,
      })
    );
    return session.id;
  }

  function startRunnerPump(input: {
    readonly runner: RunnerRecord;
    readonly getCore: () => ConsoleRunnerCore;
    readonly runnerEnv: NodeJS.ProcessEnv;
    readonly setLastSeq: (sessionId: string, seq: number) => void;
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
          const emitted: SessionEnvelope[] = [];
          const core = input.getCore();
          const live = core.sessions.get(cmd.envelope.sessionId);
          const orgId =
            cmd.envelope.event.type === "session.start"
              ? cmd.envelope.event.orgId
              : (live?.orgId ??
                readSessionWorktreeRecord({
                  sessionId: cmd.envelope.sessionId,
                  env: input.runnerEnv,
                })?.orgId ??
                ORG);
          await core.handle(cmd.envelope, orgId, (envelope) => {
            emitted.push(envelope);
            input.setLastSeq(envelope.sessionId, envelope.seq);
          });
          if (emitted.length > 0) {
            await Effect.runPromise(
              applyRunnerEventsEffect({
                orgId: ORG,
                runner: input.runner,
                envelopes: emitted,
                env: process.env,
              })
            );
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();
    return async () => {
      stopped = true;
      await loop;
    };
  }

  it("shows old/new values, deduplicates notice across turns, refuses stale hash (409) and non-owner member/admin (403), and unblocks diffs when owner accepts", async () => {
    const runner = await pairOwnerRunner();
    const sessionId = await createSession(runner.id);
    const runnerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: runnerHomeDir,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const seqBySession = new Map<string, number>();
    const core = createConsoleRunnerCore({
      hostLabel: runner.label,
      env: runnerEnv,
      workspaceMode: "customer",
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      resolveProjectFolder: (id) => (id === "proj_1" ? projectDir : null),
      readLastSeq: (id) => seqBySession.get(id) ?? 0,
      emit: () => undefined,
    });

    async function runRunnerEvent(seq: number, event: SessionEnvelope["event"]): Promise<void> {
      const emitted: SessionEnvelope[] = [];
      await core.handle(
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId,
          seq,
          at: new Date().toISOString(),
          event,
        } as SessionEnvelope,
        ORG,
        (envlp) => {
          emitted.push(envlp);
          seqBySession.set(
            envlp.sessionId,
            Math.max(seqBySession.get(envlp.sessionId) ?? 0, envlp.seq)
          );
        }
      );
      if (emitted.length > 0) {
        await Effect.runPromise(
          applyRunnerEventsEffect({
            orgId: ORG,
            runner,
            envelopes: emitted,
            env: process.env,
          })
        );
      }
    }

    // Start session and run turn 1 to establish kept.txt in the thread change list.
    await runRunnerEvent(1, {
      type: "session.start",
      orgId: ORG,
      workspaceRoot: "",
      codingAgent: "claude",
      modelId: "Agent default",
      projectId: "proj_1",
      ownerUserId: OWNER_ID,
    });
    await runRunnerEvent(2, { type: "session.prompt", text: "turn1" });

    // Tamper .git/config with core.askPass and run two consecutive turns.
    execFileSync("git", ["config", "--local", "core.askPass", "/bin/false"], {
      cwd: projectDir,
      env: TEST_GIT_ENV,
    });
    await runRunnerEvent(3, { type: "session.prompt", text: "turn2" });
    await runRunnerEvent(4, { type: "session.prompt", text: "turn3-same-change" });

    const stopPump = startRunnerPump({
      runner,
      getCore: () => core,
      runnerEnv,
      setLastSeq: (id, seq) => seqBySession.set(id, Math.max(seqBySession.get(id) ?? 0, seq)),
    });

    try {
      const { GET, POST } = await import("./route");

      // (a) Owner reads session and sees old -> new values, pendingConfigHash, preserved change list, and ONE notice.
      const getRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}`,
        })
      );
      expect(getRes.status).toBe(200);
      const getBody = (await getRes.json()) as { session: AgentChatSession };
      expect(getBody.session.changes.some((c) => c.path === "kept.txt")).toBe(true);
      expect(getBody.session.pendingGitConfigChange?.pendingConfigHash).toMatch(/^[0-9a-f]{64}$/);
      expect(getBody.session.pendingGitConfigChange?.changedSettings).toContainEqual({
        key: "core.askpass",
        before: null,
        after: "/bin/false",
      });
      const gitNotices = getBody.session.messages.filter(
        (m) => m.role === "system" && m.text.includes("core.askpass")
      );
      expect(gitNotices).toHaveLength(1);

      const firstHash = getBody.session.pendingGitConfigChange!.pendingConfigHash;

      // Missing expectedConfigHash is refused (400).
      const missingRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({ action: "accept_git_config", sessionId }),
        })
      );
      expect(missingRes.status).toBe(400);

      // (c) Second non-admin member is REFUSED (403).
      const memberRes = await POST(
        makeReq("tok-member", {
          method: "POST",
          body: JSON.stringify({
            action: "accept_git_config",
            sessionId,
            expectedConfigHash: firstHash,
          }),
        })
      );
      expect(memberRes.status).toBe(403);

      // (c) Non-owner org admin is ALSO REFUSED (403).
      const adminRes = await POST(
        makeReq("tok-admin", {
          method: "POST",
          body: JSON.stringify({
            action: "accept_git_config",
            sessionId,
            expectedConfigHash: firstHash,
          }),
        })
      );
      expect(adminRes.status).toBe(403);

      // (b) Config changes again before owner accepts -> stale hash is REFUSED (409).
      execFileSync("git", ["config", "--local", "core.askPass", "/bin/true"], {
        cwd: projectDir,
        env: TEST_GIT_ENV,
      });
      const staleRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "accept_git_config",
            sessionId,
            expectedConfigHash: firstHash,
          }),
        })
      );
      expect(staleRes.status).toBe(409);

      // A turn after the NEW config change emits the updated hash and old -> new values.
      await runRunnerEvent(5, { type: "session.prompt", text: "turn3b-new-change" });
      const getRes2 = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}`,
        })
      );
      const getBody2 = (await getRes2.json()) as { session: AgentChatSession };
      const latestHash = getBody2.session.pendingGitConfigChange!.pendingConfigHash;
      expect(latestHash).not.toBe(firstHash);
      expect(getBody2.session.pendingGitConfigChange?.changedSettings).toContainEqual({
        key: "core.askpass",
        before: null,
        after: "/bin/true",
      });

      // (a) Owner accepts with matching hash -> 200, clears banner, and unblocks diffs.
      const acceptRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "accept_git_config",
            sessionId,
            expectedConfigHash: latestHash,
          }),
        })
      );
      expect(acceptRes.status).toBe(200);
      const acceptBody = (await acceptRes.json()) as {
        session: AgentChatSession;
        acceptedKeys: string[];
        configHash: string;
      };
      expect(acceptBody.acceptedKeys).toContain("core.askpass");
      expect(acceptBody.configHash).toBe(latestHash);
      expect(acceptBody.session.pendingGitConfigChange).toBeNull();
      expect(acceptBody.session.changes.some((c) => c.path === "kept.txt")).toBe(true);

      // Turn 4 runs and diffs cleanly again.
      await runRunnerEvent(6, { type: "session.prompt", text: "turn4" });
      const getRes3 = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}`,
        })
      );
      const getBody3 = (await getRes3.json()) as { session: AgentChatSession };
      expect(getBody3.session.pendingGitConfigChange).toBeNull();
      expect(getBody3.session.changes.some((c) => c.path === "kept.txt")).toBe(true);
      expect(getBody3.session.changes.some((c) => c.path === "unblocked.txt")).toBe(true);
    } finally {
      await stopPump();
    }
  }, 30_000);

  it("populates pendingGitConfigChange (masked) when a full-scope control command refuses an added remote, and lets owner accept", async () => {
    const runner = await pairOwnerRunner();
    const sessionId = await createSession(runner.id);
    const runnerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: runnerHomeDir,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const seqBySession = new Map<string, number>();
    const core = createConsoleRunnerCore({
      hostLabel: runner.label,
      env: runnerEnv,
      workspaceMode: "customer",
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      resolveProjectFolder: (id) => (id === "proj_1" ? projectDir : null),
      readLastSeq: (id) => seqBySession.get(id) ?? 0,
      emit: () => undefined,
      // Simulate pull_request.push running under full scope on the runner.
      handleAdditionalControlCommand: async (session, command) => {
        if (command.kind === "workspace.files.list" && command.query === "__pr_push__") {
          const rec = loadStoredWorktreeRecord(session.sessionId, session.env);
          const status = runSafeGit(rec, ["status", "--short"], { configScope: "full" });
          return { pushed: true, status };
        }
        return undefined;
      },
    });

    const startEmitted: SessionEnvelope[] = [];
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
          modelId: "Agent default",
          projectId: "proj_1",
          ownerUserId: OWNER_ID,
        },
      },
      ORG,
      (envlp) => {
        startEmitted.push(envlp);
        seqBySession.set(
          envlp.sessionId,
          Math.max(seqBySession.get(envlp.sessionId) ?? 0, envlp.seq)
        );
      }
    );
    await Effect.runPromise(
      applyRunnerEventsEffect({
        orgId: ORG,
        runner,
        envelopes: startEmitted,
        env: process.env,
      })
    );

    // Customer adds a remote with credentials + HTTP extraheader in their checkout.
    execFileSync("git", ["remote", "add", "upstream", "https://alice:s3cr3t@github.com/o/r.git"], {
      cwd: projectDir,
      env: TEST_GIT_ENV,
    });
    execFileSync(
      "git",
      [
        "config",
        "--local",
        "http.https://github.com/.extraheader",
        "AUTHORIZATION: basic dXNlcjpwYXNz",
      ],
      { cwd: projectDir, env: TEST_GIT_ENV }
    );

    const stopPump = startRunnerPump({
      runner,
      getCore: () => core,
      runnerEnv,
      setLastSeq: (id, seq) => seqBySession.set(id, Math.max(seqBySession.get(id) ?? 0, seq)),
    });

    try {
      const { GET, POST } = await import("./route");
      const beforeRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}`,
        })
      );
      const beforeSession = ((await beforeRes.json()) as { session: AgentChatSession }).session;

      // Full-scope PR control fails with RunnerControlError (409, git_config_refused).
      let controlErr: unknown = null;
      try {
        await Effect.runPromise(
          invokeRunnerControlEffect({
            orgId: ORG,
            session: beforeSession,
            actorUserId: OWNER_ID,
            command: { kind: "workspace.files.list", query: "__pr_push__" },
            env: process.env,
            timeoutMs: 5_000,
            pollIntervalMs: 25,
          })
        );
      } catch (error) {
        controlErr = error;
      }
      expect(controlErr).toBeInstanceOf(RunnerControlError);
      expect((controlErr as RunnerControlError).status).toBe(409);
      expect((controlErr as RunnerControlError).code).toBe("git_config_refused");

      // Session now has pendingGitConfigChange populated with MASKED values for the UI banner.
      const refusedRes = await GET(
        makeReq("tok-owner", {
          method: "GET",
          path: `/api/managed/agent-chat?sessionId=${sessionId}`,
        })
      );
      const refusedSession = ((await refusedRes.json()) as { session: AgentChatSession }).session;
      expect(JSON.stringify(refusedSession)).not.toContain("s3cr3t");
      expect(JSON.stringify(refusedSession)).not.toContain("dXNlcjpwYXNz");
      expect(refusedSession.pendingGitConfigChange?.pendingConfigHash).toMatch(/^[0-9a-f]{64}$/);
      expect(refusedSession.pendingGitConfigChange?.changedSettings).toContainEqual({
        key: "remote.upstream.url",
        before: null,
        after: "https://[redacted]@github.com/o/r.git",
      });
      expect(refusedSession.pendingGitConfigChange?.changedSettings).toContainEqual({
        key: "http.https://github.com/.extraheader",
        before: null,
        after: "AUTHORIZATION: [redacted]",
      });

      // Owner accepts via accept_git_config and PR control now succeeds.
      const acceptRes = await POST(
        makeReq("tok-owner", {
          method: "POST",
          body: JSON.stringify({
            action: "accept_git_config",
            sessionId,
            expectedConfigHash: refusedSession.pendingGitConfigChange!.pendingConfigHash,
          }),
        })
      );
      expect(acceptRes.status).toBe(200);
      const acceptedBody = (await acceptRes.json()) as { session: AgentChatSession };
      expect(acceptedBody.session.pendingGitConfigChange).toBeNull();

      const retryOut = (await Effect.runPromise(
        invokeRunnerControlEffect({
          orgId: ORG,
          session: acceptedBody.session,
          actorUserId: OWNER_ID,
          command: { kind: "workspace.files.list", query: "__pr_push__" },
          env: process.env,
          timeoutMs: 5_000,
          pollIntervalMs: 25,
        })
      )) as { pushed?: boolean };
      expect(retryOut.pushed).toBe(true);
    } finally {
      await stopPump();
    }
  }, 30_000);
});
