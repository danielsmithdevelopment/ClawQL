/**
 * T42 PR 3 — hosted runner pull request tests using #1933's encrypted single-read
 * control store, exact commitHash/treeHash pinning, empty file list refusal,
 * strict owner checks, secret scrubbing, and idempotent GitHub API PR creation.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POST as postEvents } from "@/app/api/runner/v1/events/route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import type { GithubFetch } from "@/lib/managed/live/agent-chat-github-api";
import {
  executeOpenAgentChatPullRequestEffect,
  hashPullRequestFiles,
  parseOpenPullRequestArgs,
  requestOpenAgentChatPullRequestEffect,
  verifyOpenPullRequestApproval,
  type OpenPullRequestArgs,
} from "@/lib/managed/live/agent-chat-pr";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import { isAgentChatSessionForbiddenError } from "@/lib/managed/live/agent-chat-session-lifecycle";
import { decideAgentChatPermissionEffect } from "@/lib/managed/live/agent-chat-turn";
import { HostedExecutionBlockedError } from "@/lib/managed/live/hosted-execution-guard";
import {
  acknowledgeAndListRunnerCommandsEffect,
  resetRunnerChannelTimersForTests,
} from "@/lib/managed/live/runner-channel";
import { consumePairingCodeEffect, issuePairingCodeEffect } from "@/lib/managed/live/runners";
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

const ORG = "org_t42_pr3_unit";
const PINNED_COMMIT = "a".repeat(40);
const PINNED_TREE = "b".repeat(40);

function jsonResp(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe("T42 PR 3 hosted runner pull requests", () => {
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
    home = await makeClawqlHome("clawql-t42-pr3-unit-");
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
    const vaultDir = join(home, "orgs", ORG, "vault");
    await mkdir(vaultDir, { recursive: true });
    await writeFile(
      join(vaultDir, "providers.json"),
      JSON.stringify({ githubToken: "ghp_orgvaulttesttoken1234567890" }),
      "utf8"
    );
    resetRunnerChannelTimersForTests();
  });

  afterEach(async () => {
    await stub.close();
    for (const key of envKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  });

  async function pairOwnerRunner(): Promise<{ runnerId: string; runnerToken: string }> {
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
    const hello = await postHello(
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
    expect(hello.status).toBe(200);
    return { runnerId: paired.runnerId, runnerToken: paired.token };
  }

  async function seedRunnerSession(runnerId: string): Promise<AgentChatSession> {
    const session: AgentChatSession = {
      ...createAgentChatSession({
        title: "Ship feature X",
        codingAgent: "Claude",
        providerId: "claude",
        providerLabel: "Claude",
        modelId: "Agent default",
        createdByUserId: "user-owner",
      }),
      runnerId,
      projectId: "proj_app",
      runnerKind: "remote",
      status: "idle",
      repository: {
        fullName: "acme/widgets",
        cloneUrl: "https://github.com/acme/widgets.git",
        ref: "main",
      },
      changes: [
        {
          path: "src/b.ts",
          status: "changed",
          diff: "+b",
          kind: "text",
          renamedFrom: null,
          authoredBy: "agent",
        },
        {
          path: "src/a.ts",
          status: "added",
          diff: "+a",
          kind: "text",
          renamedFrom: null,
          authoredBy: "agent",
        },
      ],
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (rows) => ({ sessions: replaceAgentChatSession(rows, session), result: true }),
      })
    );
    return session;
  }

  async function answerNextControl(input: {
    readonly runnerId: string;
    readonly runnerToken: string;
    readonly sessionId: string;
    readonly seq: number;
    readonly ok: boolean;
    readonly error?: string | null;
    readonly payload?: unknown;
  }): Promise<void> {
    for (let i = 0; i < 60; i += 1) {
      const cmds = await Effect.runPromise(
        acknowledgeAndListRunnerCommandsEffect({
          orgId: ORG,
          runnerId: input.runnerId,
          ack: null,
          env: process.env,
        })
      );
      const ctrl = cmds.find((c) => c.envelope.event.type === "control.invoke");
      if (ctrl && ctrl.envelope.event.type === "control.invoke") {
        await Effect.runPromise(
          acknowledgeAndListRunnerCommandsEffect({
            orgId: ORG,
            runnerId: input.runnerId,
            ack: ctrl.seq,
            env: process.env,
          })
        );
        const res = await postEvents(
          new Request("http://127.0.0.1:3040/api/runner/v1/events", {
            method: "POST",
            headers: {
              authorization: `Bearer ${input.runnerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              envelopes: [
                {
                  protocolVersion: 1,
                  direction: "runner_to_console",
                  sessionId: input.sessionId,
                  seq: input.seq,
                  at: new Date().toISOString(),
                  event: {
                    type: "control.result",
                    requestId: ctrl.envelope.event.requestId,
                    ok: input.ok,
                    error: input.error ?? null,
                    payloadJson: input.payload == null ? null : JSON.stringify(input.payload),
                  },
                },
              ],
            }),
          })
        );
        expect(res.status).toBe(200);
        return;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("timed out waiting for control.invoke");
  }

  function settleEffect<A, E>(effect: Effect.Effect<A, E>): () => Promise<A> {
    const settled = Effect.runPromise(effect).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    return async () => {
      const res = await settled;
      if (!res.ok) throw res.error;
      return res.value;
    };
  }

  async function parkPreparedPr(input: {
    readonly runnerId: string;
    readonly runnerToken: string;
    readonly sessionId: string;
    readonly branch: string;
    readonly seq: number;
    readonly title?: string;
    readonly body?: string;
    readonly files?: readonly string[];
    readonly skippedSymlinks?: readonly string[];
  }): Promise<AgentChatSession> {
    const pending = settleEffect(
      requestOpenAgentChatPullRequestEffect({
        sessionId: input.sessionId,
        orgId: ORG,
        actor: "owner@example.test",
        actorUserId: "user-owner",
        branch: input.branch,
        title: input.title,
        body: input.body,
        env: process.env,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );
    await answerNextControl({
      runnerId: input.runnerId,
      runnerToken: input.runnerToken,
      sessionId: input.sessionId,
      seq: input.seq,
      ok: true,
      payload: {
        repository: "acme/widgets",
        branch: input.branch,
        baseBranch: "main",
        commitHash: PINNED_COMMIT,
        treeHash: PINNED_TREE,
        files: input.files ?? ["src/a.ts", "src/b.ts"],
        skippedSymlinks: input.skippedSymlinks ?? [],
      },
    });
    return pending();
  }

  it("refuses 2nd member, non-owner admin, and empty caller on request, decide, and execute PR actions", async () => {
    const { runnerId, runnerToken } = await pairOwnerRunner();
    const session = await seedRunnerSession(runnerId);

    for (const caller of ["user-member", "user-admin", "", undefined]) {
      await expect(
        Effect.runPromise(
          requestOpenAgentChatPullRequestEffect({
            sessionId: session.id,
            orgId: ORG,
            actor: "caller@example.test",
            actorUserId: caller,
            env: process.env,
          })
        )
      ).rejects.toSatisfy(
        (err: unknown) =>
          (err instanceof RunnerControlError && err.status === 403) ||
          isAgentChatSessionForbiddenError(err)
      );
    }

    const parked = await parkPreparedPr({
      runnerId,
      runnerToken,
      sessionId: session.id,
      branch: "feature-owner",
      seq: 1,
    });
    const permId = parked.pendingPermission!.id;
    const digest = parked.pendingPermission!.argumentDigest;
    const args = parseOpenPullRequestArgs(parked.pendingPermission!.argumentsJson)!;

    for (const caller of ["user-member", "user-admin", "", undefined]) {
      await expect(
        Effect.runPromise(
          decideAgentChatPermissionEffect({
            permissionId: permId,
            decision: "allow-once",
            orgId: ORG,
            actor: "caller@example.test",
            actorUserId: caller,
            argumentDigest: digest,
            approvalProofVerified: true,
            env: process.env,
          })
        )
      ).rejects.toSatisfy(
        (err: unknown) =>
          (err instanceof RunnerControlError && err.status === 403) ||
          isAgentChatSessionForbiddenError(err)
      );

      await expect(
        Effect.runPromise(
          executeOpenAgentChatPullRequestEffect({
            session: parked,
            args,
            approvedDigest: digest,
            orgId: ORG,
            actor: "caller@example.test",
            actorUserId: caller,
            env: process.env,
          })
        )
      ).rejects.toSatisfy(
        (err: unknown) =>
          (err instanceof RunnerControlError && err.status === 403) ||
          isAgentChatSessionForbiddenError(err)
      );
    }
  });

  it("pins commitHash + treeHash and refuses if ANY field changes or file list is empty", async () => {
    const { runnerId, runnerToken } = await pairOwnerRunner();
    const session = await seedRunnerSession(runnerId);

    // Runner returning empty files list is refused immediately at request time!
    await expect(
      parkPreparedPr({
        runnerId,
        runnerToken,
        sessionId: session.id,
        branch: "feature-empty",
        seq: 1,
        files: [],
      })
    ).rejects.toThrow(/no changed files/i);

    const parked = await parkPreparedPr({
      runnerId,
      runnerToken,
      sessionId: session.id,
      branch: "feature-immutable",
      title: "Original title",
      body: "Original body",
      skippedSymlinks: ["docs/link-to-outside"],
      seq: 2,
    });
    expect(parked.pendingPermission?.prompt).toContain("omitted symlinks: docs/link-to-outside");
    const digest = parked.pendingPermission!.argumentDigest!;
    const approved = parseOpenPullRequestArgs(parked.pendingPermission!.argumentsJson)!;
    expect(approved.commitHash).toBe(PINNED_COMMIT);
    expect(approved.treeHash).toBe(PINNED_TREE);
    expect(approved.files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(approved.skippedSymlinks).toEqual(["docs/link-to-outside"]);

    const mutations: Array<{ readonly label: string; readonly mutated: OpenPullRequestArgs }> = [
      { label: "repository", mutated: { ...approved, repository: "evil/repo" } },
      { label: "branch", mutated: { ...approved, branch: "feature-other" } },
      { label: "title", mutated: { ...approved, title: "Tampered title" } },
      { label: "body", mutated: { ...approved, body: "Tampered body" } },
      { label: "commitHash", mutated: { ...approved, commitHash: "c".repeat(40) } },
      { label: "treeHash", mutated: { ...approved, treeHash: "d".repeat(40) } },
      { label: "skippedSymlinks", mutated: { ...approved, skippedSymlinks: [] } },
      {
        label: "files",
        mutated: {
          ...approved,
          files: ["src/a.ts", "src/b.ts", "src/evil.ts"],
          filesDigest: hashPullRequestFiles(["src/a.ts", "src/b.ts", "src/evil.ts"]),
        },
      },
      {
        label: "empty files",
        mutated: { ...approved, files: [], filesDigest: hashPullRequestFiles([]) },
      },
    ];

    for (const { label, mutated } of mutations) {
      expect(
        () =>
          verifyOpenPullRequestApproval({
            approved: mutated,
            approvedDigest: digest,
            requireCommitPin: true,
            requireNonEmptyFiles: true,
          }),
        `verify ${label}`
      ).toThrow(/mismatch|empty file list/i);

      await expect(
        Effect.runPromise(
          executeOpenAgentChatPullRequestEffect({
            session: parked,
            args: mutated,
            approvedDigest: digest,
            orgId: ORG,
            actor: "owner@example.test",
            actorUserId: "user-owner",
            env: process.env,
          })
        ),
        `execute ${label}`
      ).rejects.toThrow(/mismatch|empty file list/i);
    }
  });

  it("scrubs secrets from git push errors and skips GitHub PR creation", async () => {
    const { runnerId, runnerToken } = await pairOwnerRunner();
    const session = await seedRunnerSession(runnerId);
    const parked = await parkPreparedPr({
      runnerId,
      runnerToken,
      sessionId: session.id,
      branch: "feature-fail-push",
      seq: 1,
    });

    let githubCalls = 0;
    const fetchStub: GithubFetch = async () => {
      githubCalls += 1;
      return jsonResp(200, []);
    };

    const pending = settleEffect(
      decideAgentChatPermissionEffect({
        permissionId: parked.pendingPermission!.id,
        decision: "allow-once",
        orgId: ORG,
        actor: "owner@example.test",
        actorUserId: "user-owner",
        argumentDigest: parked.pendingPermission!.argumentDigest,
        approvalProofVerified: true,
        env: process.env,
        fetchImpl: fetchStub,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );

    await answerNextControl({
      runnerId,
      runnerToken,
      sessionId: session.id,
      seq: 2,
      ok: false,
      error:
        "fatal: remote rejected https://user:ghp_secretToken99999999@github.com/acme/widgets.git",
    });

    await expect(pending()).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes("remote rejected") && !msg.includes("ghp_secretToken99999999");
    });
    expect(githubCalls).toBe(0);
  });

  it("reports push succeeded when GitHub PR creation fails and retries idempotently without opening two PRs", async () => {
    const { runnerId, runnerToken } = await pairOwnerRunner();
    const session = await seedRunnerSession(runnerId);
    const parked = await parkPreparedPr({
      runnerId,
      runnerToken,
      sessionId: session.id,
      branch: "feature-retry",
      seq: 1,
    });
    const permId = parked.pendingPermission!.id;
    const digest = parked.pendingPermission!.argumentDigest;

    let postCalls = 0;
    const failFirstFetch: GithubFetch = async (_url, init) => {
      if (init.method === "GET") return jsonResp(200, []);
      postCalls += 1;
      return jsonResp(500, { message: "GitHub internal error" });
    };

    const firstAttempt = settleEffect(
      decideAgentChatPermissionEffect({
        permissionId: permId,
        decision: "allow-once",
        orgId: ORG,
        actor: "owner@example.test",
        actorUserId: "user-owner",
        argumentDigest: digest,
        approvalProofVerified: true,
        env: process.env,
        fetchImpl: failFirstFetch,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );
    await answerNextControl({
      runnerId,
      runnerToken,
      sessionId: session.id,
      seq: 2,
      ok: true,
      payload: {
        pushed: true,
        branch: "feature-retry",
        commitHash: PINNED_COMMIT,
        treeHash: PINNED_TREE,
      },
    });

    await expect(firstAttempt()).rejects.toThrow(
      /Branch "feature-retry" was pushed, but creating the GitHub pull request failed/i
    );
    expect(postCalls).toBe(1);

    let retryPostCalls = 0;
    const existingPrFetch: GithubFetch = async (url, init) => {
      if (init.method === "GET" && url.includes("head=acme%3Afeature-retry")) {
        return jsonResp(200, [
          {
            html_url: "https://github.com/acme/widgets/pull/99",
            number: 99,
            title: "Ship feature X",
          },
        ]);
      }
      retryPostCalls += 1;
      return jsonResp(201, {
        html_url: "https://github.com/acme/widgets/pull/100",
        number: 100,
        title: "Duplicate must not happen",
      });
    };

    const retryAttempt = settleEffect(
      decideAgentChatPermissionEffect({
        permissionId: permId,
        decision: "allow-once",
        orgId: ORG,
        actor: "owner@example.test",
        actorUserId: "user-owner",
        argumentDigest: digest,
        approvalProofVerified: true,
        env: process.env,
        fetchImpl: existingPrFetch,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );
    await answerNextControl({
      runnerId,
      runnerToken,
      sessionId: session.id,
      seq: 3,
      ok: true,
      payload: {
        pushed: true,
        branch: "feature-retry",
        commitHash: PINNED_COMMIT,
        treeHash: PINNED_TREE,
      },
    });

    const completed = await retryAttempt();
    expect(completed.pullRequest?.url).toBe("https://github.com/acme/widgets/pull/99");
    expect(completed.pullRequest?.number).toBe(99);
    expect(completed.status).toBe("done");
    expect(retryPostCalls).toBe(0);
  });

  it("refuses hosted open_pull_request for sessions without a paired runner with HostedExecutionBlockedError", async () => {
    const session = createAgentChatSession({
      title: "Hosted no runner PR",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
      createdByUserId: "user-owner",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (rows) => ({ sessions: replaceAgentChatSession(rows, session), result: true }),
      })
    );

    await expect(
      Effect.runPromise(
        requestOpenAgentChatPullRequestEffect({
          sessionId: session.id,
          orgId: ORG,
          actor: "owner@example.test",
          actorUserId: "user-owner",
          env: process.env,
        })
      )
    ).rejects.toBeInstanceOf(HostedExecutionBlockedError);
  });

  it("displays both New changes in this push and Total PR files on follow-up push and pushes without opening a duplicate PR", async () => {
    const { runnerId, runnerToken } = await pairOwnerRunner();
    const seeded = await seedRunnerSession(runnerId);
    const withExistingPr: AgentChatSession = {
      ...seeded,
      pullRequest: {
        url: "https://github.com/acme/widgets/pull/42",
        number: 42,
        title: "Ship feature X",
        branch: "feature-followup",
        base: "main",
      },
      changes: [
        {
          path: "src/c.ts",
          status: "added",
          diff: "+c",
          kind: "text",
          renamedFrom: null,
          authoredBy: "agent",
        },
      ],
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (rows) => ({
          sessions: replaceAgentChatSession(rows, withExistingPr),
          result: true,
        }),
      })
    );

    const pending = settleEffect(
      requestOpenAgentChatPullRequestEffect({
        sessionId: seeded.id,
        orgId: ORG,
        actor: "owner@example.test",
        actorUserId: "user-owner",
        branch: "feature-followup",
        title: "Ship feature X",
        env: process.env,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );
    await answerNextControl({
      runnerId,
      runnerToken,
      sessionId: seeded.id,
      seq: 1,
      ok: true,
      payload: {
        repository: "acme/widgets",
        branch: "feature-followup",
        baseBranch: "main",
        commitHash: "1".repeat(40),
        treeHash: "2".repeat(40),
        files: ["src/a.ts", "src/b.ts", "src/c.ts"],
        newFiles: ["src/c.ts"],
        isFollowUpPush: true,
        skippedSymlinks: [],
      },
    });
    const parked = await pending();
    expect(parked.pendingPermission?.prompt).toContain("New changes in this push: src/c.ts");
    expect(parked.pendingPermission?.prompt).toContain(
      "Total PR files: src/a.ts, src/b.ts, src/c.ts"
    );

    const parsed = parseOpenPullRequestArgs(parked.pendingPermission!.argumentsJson)!;
    expect(parsed.isFollowUpPush).toBe(true);
    expect(parsed.newFiles).toEqual(["src/c.ts"]);
    expect(parsed.files).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);

    let githubCalls = 0;
    const fetchStub: GithubFetch = async () => {
      githubCalls += 1;
      return jsonResp(200, []);
    };

    const approvePending = settleEffect(
      decideAgentChatPermissionEffect({
        permissionId: parked.pendingPermission!.id,
        decision: "allow-once",
        orgId: ORG,
        actor: "owner@example.test",
        actorUserId: "user-owner",
        argumentDigest: parked.pendingPermission!.argumentDigest,
        approvalProofVerified: true,
        env: process.env,
        fetchImpl: fetchStub,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );
    await answerNextControl({
      runnerId,
      runnerToken,
      sessionId: seeded.id,
      seq: 2,
      ok: true,
      payload: {
        pushed: true,
        branch: "feature-followup",
        commitHash: "1".repeat(40),
        treeHash: "2".repeat(40),
      },
    });
    const completed = await approvePending();
    expect(completed.pullRequest?.url).toBe("https://github.com/acme/widgets/pull/42");
    expect(completed.pullRequest?.number).toBe(42);
    expect(completed.status).toBe("done");
    expect(githubCalls).toBe(0);
  });
});
