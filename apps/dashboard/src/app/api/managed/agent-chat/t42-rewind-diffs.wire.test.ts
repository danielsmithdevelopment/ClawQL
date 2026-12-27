/**
 * T42 PR 2 wire test — HTTP route owner enforcement for diff scopes, preview_revert_turn, and revert_turn.
 */
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET, POST } from "./route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import { persistRunnerHostedCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { resetRunnerChannelTimersForTests } from "@/lib/managed/live/runner-channel";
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

const ORG = "org_t42_pr2_wire";

describe("T42 PR 2 HTTP route owner checks", () => {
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
    home = await makeClawqlHome("clawql-t42-pr2-wire-");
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

  it("returns 403 over HTTP for 2nd member and non-owner admin on diffs, preview_revert_turn, and revert_turn", async () => {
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
          },
        }),
      })
    );

    let session = createAgentChatSession({
      title: "Wire owner check",
      codingAgent: "Claude",
      providerId: "claude",
      providerLabel: "Claude",
      modelId: "Agent default",
      createdByUserId: "user-owner",
    });
    session = appendAgentChatMessage(session, "operator", "hi");
    const ckptId = "ckpt_abcdef123456";
    session = {
      ...session,
      runnerId: paired.runnerId,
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
        messageId: session.messages.at(-1)!.id,
      })
    );

    for (const token of ["tok-member", "tok-admin"]) {
      for (const scope of ["turn", "unstaged", "branch"] as const) {
        const res = await GET(
          new Request(
            `http://127.0.0.1:3040/api/managed/agent-chat?sessionId=${session.id}&diffScope=${scope}&checkpointRef=${ckptId}`,
            { headers: { authorization: `Bearer ${token}`, host: "127.0.0.1:3040" } }
          )
        );
        expect(res.status, `${token} ${scope}`).toBe(403);
      }
      for (const action of ["preview_revert_turn", "revert_turn"] as const) {
        const res = await POST(
          new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              host: "127.0.0.1:3040",
            },
            body: JSON.stringify({
              action,
              sessionId: session.id,
              checkpointRef: ckptId,
            }),
          })
        );
        expect(res.status, `${token} ${action}`).toBe(403);
      }
    }
  });
});
