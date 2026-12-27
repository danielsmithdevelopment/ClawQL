/**
 * T42 PR 3 wire test — HTTP route owner enforcement for open_pull_request and decide_permission.
 */
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  createConsoleRunnerCore,
  type SessionEnvelope,
} from "clawql-agents";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET, POST } from "./route";
import { POST as postEvents } from "@/app/api/runner/v1/events/route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import {
  acknowledgeAndListRunnerCommandsEffect,
  resetRunnerChannelTimersForTests,
} from "@/lib/managed/live/runner-channel";
import { consumePairingCodeEffect, issuePairingCodeEffect } from "@/lib/managed/live/runners";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_t42_pr3_wire";

const WIRE_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
};

describe("T42 PR 3 HTTP route owner checks", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY",
  ] as const;

  beforeEach(async () => {
    for (const key of envKeys) prevEnv[key] = process.env[key];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t42-pr3-wire-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_E2E_HARNESS: "1",
        CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: "1",
        NODE_ENV: "test",
      },
    });
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-owner",
      email: "owner@example.test",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-member",
      email: "member@example.test",
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-admin",
      email: "admin@example.test",
      orgRole: "manager",
    });
    stub.users.set("tok-owner", {
      id: "user-owner",
      email: "owner@example.test",
      app_metadata: { role: "Member", org_id: ORG, org_name: "T42" },
      user_metadata: {},
    });
    stub.users.set("tok-member", {
      id: "user-member",
      email: "member@example.test",
      app_metadata: { role: "Member", org_id: ORG, org_name: "T42" },
      user_metadata: {},
    });
    stub.users.set("tok-admin", {
      id: "user-admin",
      email: "admin@example.test",
      app_metadata: { role: "Admin", org_id: ORG, org_name: "T42" },
      user_metadata: {},
    });
    resetRunnerChannelTimersForTests();
  });

  afterEach(async () => {
    await stub.close();
    for (const key of envKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  });

  it("allows owner and returns 403 for 2nd member and non-owner admin on open_pull_request and decide_permission", async () => {
    const code = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: "user-owner", env: process.env })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: code.code,
        label: "Mac",
        platform: "darwin",
        runnerVersion: "8.0.0",
        env: process.env,
      })
    );
    await postHello(
      new Request("http://127.0.0.1:3040/api/runner/v1/hello", {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          capabilities: {
            agents: [{ id: "claude", label: "Claude", available: true, reason: null }],
            projects: [{ id: "proj_app", name: "app" }],
            sandbox: "none",
            localModel: null,
            runnerVersion: "8.0.0",
            protocolVersion: 1,
            files: true,
            rewind: true,
            diffs: true,
            pullRequests: true,
          },
        }),
      })
    );

    const session = {
      ...createAgentChatSession({
        title: "Wire PR owner check",
        codingAgent: "Claude",
        providerId: "claude",
        providerLabel: "Claude",
        modelId: "Agent default",
        createdByUserId: "user-owner",
      }),
      runnerId: paired.runnerId,
      projectId: "proj_app",
      runnerKind: "remote" as const,
      status: "idle" as const,
      repository: {
        fullName: "acme/widgets",
        cloneUrl: "https://github.com/acme/widgets.git",
        ref: "main",
      },
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (rows) => ({ sessions: replaceAgentChatSession(rows, session), result: true }),
      })
    );

    // 2nd member and non-owner admin get 403 on open_pull_request.
    for (const token of ["tok-member", "tok-admin"]) {
      const res = await POST(
        new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            host: "127.0.0.1:3040",
          },
          body: JSON.stringify({
            action: "open_pull_request",
            sessionId: session.id,
            branch: "feature-wire",
          }),
        })
      );
      expect(res.status, `${token} open_pull_request`).toBe(403);
    }

    // Owner parks the PR approval cleanly (runner responds to pull_request.prepare).
    const ownerReq = POST(
      new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-owner",
          "content-type": "application/json",
          host: "127.0.0.1:3040",
        },
        body: JSON.stringify({
          action: "open_pull_request",
          sessionId: session.id,
          branch: "feature-wire",
        }),
      })
    );

    for (let i = 0; i < 60; i += 1) {
      const cmds = await Effect.runPromise(
        acknowledgeAndListRunnerCommandsEffect({
          orgId: ORG,
          runnerId: paired.runnerId,
          ack: null,
          env: process.env,
        })
      );
      const ctrl = cmds.find((c) => c.envelope.event.type === "control.invoke");
      if (ctrl && ctrl.envelope.event.type === "control.invoke") {
        await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId: ORG,
            runnerId: paired.runnerId,
            ack: ctrl.seq,
            env: process.env,
          })
        );
        await postEvents(
          new Request("http://127.0.0.1:3040/api/runner/v1/events", {
            method: "POST",
            headers: {
              authorization: `Bearer ${paired.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              envelopes: [
                {
                  protocolVersion: 1,
                  direction: "runner_to_console",
                  sessionId: session.id,
                  seq: 1,
                  at: new Date().toISOString(),
                  event: {
                    type: "control.result",
                    requestId: ctrl.envelope.event.requestId,
                    ok: true,
                    error: null,
                    payloadJson: JSON.stringify({
                      repository: "acme/widgets",
                      branch: "feature-wire",
                      baseBranch: "main",
                      commitHash: "a".repeat(40),
                      treeHash: "b".repeat(40),
                      files: ["src/a.ts"],
                    }),
                  },
                },
              ],
            }),
          })
        );
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    const ownerRes = await ownerReq;
    expect(ownerRes.status).toBe(200);
    const parkedBody = (await ownerRes.json()) as {
      session?: { pendingPermission?: { id: string; argumentDigest: string } };
    };
    const permId = parkedBody.session?.pendingPermission?.id;
    const digest = parkedBody.session?.pendingPermission?.argumentDigest;
    expect(permId).toBeTruthy();

    // 2nd member and non-owner admin get 403 on decide_permission!
    for (const token of ["tok-member", "tok-admin"]) {
      const res = await POST(
        new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            host: "127.0.0.1:3040",
          },
          body: JSON.stringify({
            action: "decide_permission",
            permissionId: permId,
            decision: "allow-once",
            argumentDigest: digest,
            approvalProof: { method: "webauthn", response: { test: true } },
          }),
        })
      );
      expect(res.status, `${token} decide_permission`).toBe(403);
    }
  });

  it("refuses pull_request.prepare with SafeGitError after adding a remote, populates #1947 accept banner state, and clears it after owner accepts", async () => {
    const runnerHome = await mkdtemp(join(tmpdir(), "clawql-t42-pr3-runner-"));
    const project = await mkdtemp(join(tmpdir(), "clawql-t42-pr3-proj-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: project, env: WIRE_GIT_ENV });
    execFileSync("git", ["config", "user.email", "dev@example.com"], {
      cwd: project,
      env: WIRE_GIT_ENV,
    });
    execFileSync("git", ["config", "user.name", "Dev"], { cwd: project, env: WIRE_GIT_ENV });
    await writeFile(join(project, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: project, env: WIRE_GIT_ENV });
    execFileSync("git", ["commit", "-m", "init"], { cwd: project, env: WIRE_GIT_ENV });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], {
      cwd: project,
      env: WIRE_GIT_ENV,
    });

    const fakeAcp = join(runnerHome, "fake-acp");
    await writeFile(fakeAcp, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(fakeAcp, 0o755);

    const code = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: "user-owner", env: process.env })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: code.code,
        label: "Mac",
        platform: "darwin",
        runnerVersion: "8.0.0",
        env: process.env,
      })
    );
    await postHello(
      new Request("http://127.0.0.1:3040/api/runner/v1/hello", {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          capabilities: {
            agents: [{ id: "claude", label: "Claude", available: true, reason: null }],
            projects: [{ id: "proj_app", name: "app" }],
            sandbox: "none",
            localModel: null,
            runnerVersion: "8.0.0",
            protocolVersion: 1,
            files: true,
            rewind: true,
            diffs: true,
            pullRequests: true,
          },
        }),
      })
    );

    const session = {
      ...createAgentChatSession({
        title: "Refused PR shows #1947 accept banner",
        codingAgent: "Claude",
        providerId: "claude",
        providerLabel: "Claude",
        modelId: "Agent default",
        createdByUserId: "user-owner",
      }),
      runnerId: paired.runnerId,
      projectId: "proj_app",
      runnerKind: "remote" as const,
      status: "idle" as const,
      repository: {
        fullName: "acme/widgets",
        cloneUrl: "https://github.com/acme/widgets.git",
        ref: "main",
      },
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (rows) => ({ sessions: replaceAgentChatSession(rows, session), result: true }),
      })
    );

    const emitted: SessionEnvelope[] = [];
    const runnerEnv: NodeJS.ProcessEnv = { ...WIRE_GIT_ENV, CLAWQL_HOME: runnerHome };
    const core = createConsoleRunnerCore({
      hostLabel: "pr-accept-banner-wire",
      env: runnerEnv,
      resolveLaunch: () => ({ command: fakeAcp, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project,
      emit: (envlp) => emitted.push(envlp),
    });

    await core.handle(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: session.id,
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: ORG,
          ownerUserId: "user-owner",
          workspaceRoot: "",
          codingAgent: "claude",
          modelId: null,
          projectId: "proj_app",
        },
      },
      ORG
    );
    const startPost = await postEvents(
      new Request("http://127.0.0.1:3040/api/runner/v1/events", {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ envelopes: emitted }),
      })
    );
    expect(startPost.status).toBe(200);
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (rows) => {
          const cur = rows.find((r) => r.id === session.id);
          if (!cur) return { sessions: rows, result: false };
          return {
            sessions: replaceAgentChatSession(rows, { ...cur, status: "idle" }),
            result: true,
          };
        },
      })
    );

    // Customer adds a remote with credentials after thread start (triggers configScope: "full" SafeGitError).
    execFileSync(
      "git",
      ["remote", "add", "upstream", "https://alice:s3cr3t@github.com/upstream/repo.git"],
      { cwd: project, env: WIRE_GIT_ENV }
    );

    const pumpOneControl = async () => {
      for (let i = 0; i < 60; i += 1) {
        const cmds = await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId: ORG,
            runnerId: paired.runnerId,
            ack: null,
            env: process.env,
          })
        );
        const ctrl = cmds.find((c) => c.envelope.event.type === "control.invoke");
        if (ctrl && ctrl.envelope.event.type === "control.invoke") {
          await Effect.runPromise(
            acknowledgeAndListRunnerCommandsEffect({
              orgId: ORG,
              runnerId: paired.runnerId,
              ack: ctrl.seq,
              env: process.env,
            })
          );
          const before = emitted.length;
          await core.handle(ctrl.envelope, ORG);
          const batch = emitted.slice(before);
          const postRes = await postEvents(
            new Request("http://127.0.0.1:3040/api/runner/v1/events", {
              method: "POST",
              headers: {
                authorization: `Bearer ${paired.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ envelopes: batch }),
            })
          );
          expect(postRes.status).toBe(200);
          return batch;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("timed out waiting for control.invoke");
    };

    const prReq = POST(
      new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-owner",
          "content-type": "application/json",
          host: "127.0.0.1:3040",
        },
        body: JSON.stringify({
          action: "open_pull_request",
          sessionId: session.id,
          branch: "feature-refused-pr",
        }),
      })
    );
    const refusedBatch = await pumpOneControl();
    expect(refusedBatch.some((e) => e.event.type === "git.config_refused")).toBe(true);
    expect(JSON.stringify(refusedBatch)).not.toContain("s3cr3t");

    const prRes = await prReq;
    expect(prRes.status).toBe(409);
    const prErrBody = (await prRes.json()) as { error?: string; code?: string };
    expect(prErrBody.code).toBe("git_config_refused");

    // Reloading session (as AgentChatPage does on catch) shows #1947's pendingGitConfigChange banner!
    const getRes = await GET(
      new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
        method: "GET",
        headers: {
          authorization: "Bearer tok-owner",
          host: "127.0.0.1:3040",
        },
      })
    );
    expect(getRes.status).toBe(200);
    const listed = (await getRes.json()) as {
      sessions?: Array<{
        id: string;
        pendingGitConfigChange?: {
          pendingConfigHash: string;
          changedSettings: Array<{ key: string; before: string | null; after: string | null }>;
        } | null;
      }>;
    };
    const reloaded = listed.sessions?.find((s) => s.id === session.id);
    const pendingHash = reloaded?.pendingGitConfigChange?.pendingConfigHash ?? "";
    expect(pendingHash).toMatch(/^[0-9a-f]{64}$/);
    expect(reloaded?.pendingGitConfigChange?.changedSettings).toContainEqual({
      key: "remote.upstream.url",
      before: null,
      after: "https://[redacted]@github.com/upstream/repo.git",
    });

    // Owner clicks #1947's "Accept git config change" -> 200 and banner clears cleanly!
    const acceptReq = POST(
      new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-owner",
          "content-type": "application/json",
          host: "127.0.0.1:3040",
        },
        body: JSON.stringify({
          action: "accept_git_config",
          sessionId: session.id,
          expectedConfigHash: pendingHash,
        }),
      })
    );
    await pumpOneControl();
    const acceptRes = await acceptReq;
    expect(acceptRes.status).toBe(200);
    const acceptedBody = (await acceptRes.json()) as {
      session?: { pendingGitConfigChange?: unknown };
      acceptedKeys?: string[];
    };
    expect(acceptedBody.session?.pendingGitConfigChange ?? null).toBeNull();
    expect(acceptedBody.acceptedKeys).toContain("remote.upstream.url");
  });
});
