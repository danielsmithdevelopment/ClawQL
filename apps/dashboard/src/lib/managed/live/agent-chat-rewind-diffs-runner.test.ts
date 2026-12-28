/**
 * T42 PR 2 — hosted runner rewind, preview, and diffs using #1933's encrypted
 * single-read control store and strict owner checks.
 */
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POST as postEvents } from "@/app/api/runner/v1/events/route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import { persistRunnerHostedCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { listAgentChatDiffEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import {
  previewRevertAgentChatTurnEffect,
  revertAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-revert";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import { HostedExecutionBlockedError } from "@/lib/managed/live/hosted-execution-guard";
import {
  acknowledgeAndListRunnerCommandsEffect,
  resetRunnerChannelTimersForTests,
} from "@/lib/managed/live/runner-channel";
import { consumePairingCodeEffect, issuePairingCodeEffect } from "@/lib/managed/live/runners";
import {
  appendAgentChatMessage,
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

const ORG = "org_t42_pr2_unit";

describe("T42 PR 2 hosted runner rewind, preview, and diffs owner checks", () => {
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
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "CLAWQL_WORM_REMOTE",
  ] as const;

  beforeEach(async () => {
    for (const key of envKeys) prevEnv[key] = process.env[key];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t42-pr2-unit-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_E2E_HARNESS: "1",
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
          },
        }),
      })
    );
    expect(hello.status).toBe(200);
    return { runnerId: paired.runnerId, runnerToken: paired.token };
  }

  async function seedRunnerSession(runnerId: string) {
    let session = createAgentChatSession({
      title: "Hosted runner rewind",
      codingAgent: "Claude",
      providerId: "claude",
      providerLabel: "Claude",
      modelId: "Agent default",
      createdByUserId: "user-owner",
    });
    session = appendAgentChatMessage(session, "operator", "turn 1");
    session = appendAgentChatMessage(session, "agent", "done 1");
    const tipId = session.messages.at(-1)!.id;
    const ckptId = "ckpt_abcdef123456";
    session = {
      ...session,
      runnerId,
      projectId: "proj_app",
      runnerKind: "remote",
      status: "idle",
      checkpointRef: ckptId,
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        env: process.env,
        mutate: (rows) => ({ sessions: replaceAgentChatSession(rows, session), result: true }),
      })
    );
    await Effect.runPromise(
      persistRunnerHostedCheckpointEffect({
        orgId: ORG,
        env: process.env,
        sessionId: session.id,
        checkpointId: ckptId,
        messageId: tipId,
      })
    );
    return { session, ckptId };
  }

  async function answerNextControl(input: {
    readonly runnerId: string;
    readonly runnerToken: string;
    readonly sessionId: string;
    readonly seq: number;
    readonly payload: unknown;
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
                    ok: true,
                    error: null,
                    payloadJson: JSON.stringify(input.payload),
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

  it("enforces owner-only on turn, unstaged, and branch diffs (refuses 2nd member, non-owner admin, and empty caller)", async () => {
    const { runnerId, runnerToken } = await pairOwnerRunner();
    const { session, ckptId } = await seedRunnerSession(runnerId);

    for (const scope of ["turn", "unstaged", "branch"] as const) {
      for (const caller of ["user-member", "user-admin", "", undefined]) {
        await expect(
          Effect.runPromise(
            listAgentChatDiffEffect({
              orgId: ORG,
              sessionId: session.id,
              scope,
              checkpointRef: ckptId,
              actorUserId: caller,
              env: process.env,
            })
          )
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof RunnerControlError && err.status === 403
        );
      }
    }

    let seq = 1;
    for (const scope of ["turn", "unstaged", "branch"] as const) {
      const pending = Effect.runPromise(
        listAgentChatDiffEffect({
          orgId: ORG,
          sessionId: session.id,
          scope,
          checkpointRef: ckptId,
          actorUserId: "user-owner",
          env: process.env,
          runnerTimeoutMs: 5_000,
          runnerPollIntervalMs: 20,
        })
      );
      await answerNextControl({
        runnerId,
        runnerToken,
        sessionId: session.id,
        seq: seq++,
        payload: {
          changes: [{ path: `src/${scope}.ts`, status: "changed", diff: "+ok" }],
          truncated: false,
        },
      });
      const result = await pending;
      expect(result.scope).toBe(scope);
      expect(result.changes[0]?.path).toBe(`src/${scope}.ts`);
    }
  });

  it("enforces owner-only on preview and revert (refuses 2nd member, non-owner admin, and empty caller; allows owner)", async () => {
    const { runnerId, runnerToken } = await pairOwnerRunner();
    const { session, ckptId } = await seedRunnerSession(runnerId);

    for (const caller of ["user-member", "user-admin", "", undefined]) {
      await expect(
        Effect.runPromise(
          previewRevertAgentChatTurnEffect({
            orgId: ORG,
            actorUserId: caller,
            sessionId: session.id,
            checkpointRef: ckptId,
            env: process.env,
          })
        )
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RunnerControlError && err.status === 403
      );

      await expect(
        Effect.runPromise(
          revertAgentChatTurnEffect({
            orgId: ORG,
            actor: "caller@example.test",
            actorUserId: caller,
            sessionId: session.id,
            checkpointRef: ckptId,
            env: process.env,
          })
        )
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RunnerControlError && err.status === 403
      );
    }

    // Owner previews rewind naming exact files.
    const previewPending = Effect.runPromise(
      previewRevertAgentChatTurnEffect({
        orgId: ORG,
        actorUserId: "user-owner",
        sessionId: session.id,
        checkpointRef: ckptId,
        env: process.env,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );
    await answerNextControl({
      runnerId,
      runnerToken,
      sessionId: session.id,
      seq: 1,
      payload: {
        checkpointId: ckptId,
        files: [
          { path: "draft.txt", action: "restore" },
          { path: "turn2.txt", action: "delete" },
        ],
        truncated: false,
        untrackedTruncated: false,
        skippedPaths: [],
        warning: null,
      },
    });
    const preview = await previewPending;
    expect(preview.files).toEqual([
      { path: "draft.txt", action: "restore" },
      { path: "turn2.txt", action: "delete" },
    ]);

    // Owner executes rewind.
    const pending = Effect.runPromise(
      revertAgentChatTurnEffect({
        orgId: ORG,
        actor: "owner@example.test",
        actorUserId: "user-owner",
        sessionId: session.id,
        checkpointRef: ckptId,
        env: process.env,
        runnerTimeoutMs: 5_000,
        runnerPollIntervalMs: 20,
      })
    );
    await answerNextControl({
      runnerId,
      runnerToken,
      sessionId: session.id,
      seq: 2,
      payload: { paths: ["draft.txt", "turn2.txt"], sessionReset: true },
    });
    const rewound = await pending;
    expect(rewound.status).toBe("idle");
    expect(rewound.messages).toHaveLength(1);
    expect(rewound.activity.some((a) => a.title.includes("Rewound on your computer"))).toBe(true);
  });

  it("refuses hosted diff, preview, and revert for sessions without a paired runner with HostedExecutionBlockedError", async () => {
    const session = createAgentChatSession({
      title: "Hosted no runner",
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
        listAgentChatDiffEffect({
          orgId: ORG,
          sessionId: session.id,
          scope: "branch",
          actorUserId: "user-owner",
          env: process.env,
        })
      )
    ).rejects.toBeInstanceOf(HostedExecutionBlockedError);

    await expect(
      Effect.runPromise(
        previewRevertAgentChatTurnEffect({
          orgId: ORG,
          actorUserId: "user-owner",
          sessionId: session.id,
          checkpointRef: "ckpt_abcdef123456",
          env: process.env,
        })
      )
    ).rejects.toBeInstanceOf(HostedExecutionBlockedError);

    await expect(
      Effect.runPromise(
        revertAgentChatTurnEffect({
          orgId: ORG,
          actor: "owner@example.test",
          actorUserId: "user-owner",
          sessionId: session.id,
          checkpointRef: "ckpt_abcdef123456",
          env: process.env,
        })
      )
    ).rejects.toBeInstanceOf(HostedExecutionBlockedError);
  });
});
