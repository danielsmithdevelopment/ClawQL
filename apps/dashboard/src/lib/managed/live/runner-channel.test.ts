import { readFile, stat } from "node:fs/promises";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET as pollCommands } from "@/app/api/runner/v1/commands/route";
import { POST as postEvents } from "@/app/api/runner/v1/events/route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import { GET as streamThread } from "@/app/api/managed/agent-chat/stream/route";
import {
  bindAgentChatSessionToRunnerEffect,
  enqueueRunnerCommandEffect,
  RUNNER_NO_RESPONSE,
} from "@/lib/managed/live/runner-channel";
import { resetAgentChatPartialsForTests } from "@/lib/managed/live/runner-channel-partials";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  resolveAgentSessionJournalPathEffect,
} from "@/lib/managed/live/agent-session-journal";
import {
  consumePairingCodeEffect,
  issuePairingCodeEffect,
  revokeRunnerEffect,
} from "@/lib/managed/live/runners";
import { removeManagedTeamMemberEffect } from "@/lib/managed/live/team";
import type { ManagedSession } from "@/lib/managed/session";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG_A = "org_channel_a";
const ORG_B = "org_channel_b";

function envelope(
  sessionId: string,
  seq: number,
  event: Record<string, unknown>
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    direction: "runner_to_console",
    sessionId,
    seq,
    at: new Date().toISOString(),
    event,
  };
}

function commandEnvelope(sessionId: string, event: Record<string, unknown>) {
  return {
    protocolVersion: 1 as const,
    direction: "console_to_runner" as const,
    sessionId,
    seq: 0,
    at: new Date().toISOString(),
    event,
  };
}

describe("T08 runner channel", () => {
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
    "CLAWQL_CREDITS_ENABLED",
    "CLAWQL_MANAGED_HOSTING",
    "CLAWQL_ENABLE_SUPABASE",
    "CLAWQL_SUPABASE_URL",
    "CLAWQL_SUPABASE_JWT_SECRET",
    "CLAWQL_RUNNER_COMMAND_WAIT_MS",
    "CLAWQL_AGENT_CHAT_STREAM_RECHECK_MS",
  ] as const;

  beforeEach(async () => {
    for (const key of envKeys) prevEnv[key] = process.env[key];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t08-channel-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_CREDITS_ENABLED: "1",
        CLAWQL_MANAGED_HOSTING: "1",
        CLAWQL_E2E_HARNESS: "1",
        CLAWQL_RUNNER_COMMAND_WAIT_MS: "50",
        CLAWQL_AGENT_CHAT_STREAM_RECHECK_MS: "80",
      },
    });
    await provisionInternalWireOrg(ORG_A, ORG_B);
    await ensureInternalWireMember({ orgId: ORG_A, userId: "user-a", email: "a@example.test" });
    await ensureInternalWireMember({ orgId: ORG_A, userId: "user-b", email: "b@example.test" });
    await ensureInternalWireMember({ orgId: ORG_B, userId: "user-c", email: "c@example.test" });
    resetAgentChatPartialsForTests();
  });

  afterEach(async () => {
    await stub.close();
    for (const key of envKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  });

  function register(token: string, user: { id: string; email: string; orgId: string }): void {
    stub.users.set(token, {
      id: user.id,
      email: user.email,
      app_metadata: { role: "Member", org_id: user.orgId, org_name: user.orgId },
      user_metadata: {},
    });
  }

  function runnerRequest(token: string, path: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    return new Request(`http://127.0.0.1:3040${path}`, { ...init, headers });
  }

  async function pair(orgId: string, ownerUserId: string) {
    const issued = await Effect.runPromise(issuePairingCodeEffect({ orgId, ownerUserId }));
    return Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
  }

  async function thread(orgId: string, ownerUserId: string, runnerId: string) {
    const session = createAgentChatSession({
      title: "Channel turn",
      codingAgent: "claude",
      providerId: "claude",
      providerLabel: "Claude",
      modelId: "Agent default",
      createdByUserId: ownerUserId,
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: session,
        }),
      })
    );
    return Effect.runPromise(
      bindAgentChatSessionToRunnerEffect({ orgId, sessionId: session.id, runnerId })
    );
  }

  async function queueStart(orgId: string, runnerId: string, sessionId: string) {
    await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId,
        runnerId,
        envelope: commandEnvelope(sessionId, {
          type: "session.start",
          orgId,
          workspaceRoot: "",
          codingAgent: "claude",
          modelId: null,
          projectId: "proj_1",
        }),
      })
    );
    await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId,
        runnerId,
        envelope: commandEnvelope(sessionId, { type: "session.prompt", text: "hello" }),
      })
    );
  }

  it("delivers a command once and again until it is acknowledged", async () => {
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    await queueStart(ORG_A, paired.runnerId, session.id);

    const first = await pollCommands(runnerRequest(paired.token, "/api/runner/v1/commands"));
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { commands: { seq: number }[] };
    expect(firstBody.commands).toHaveLength(2);

    const again = await pollCommands(runnerRequest(paired.token, "/api/runner/v1/commands"));
    const againBody = (await again.json()) as { commands: { seq: number }[] };
    expect(againBody.commands.map((row) => row.seq)).toEqual(
      firstBody.commands.map((row) => row.seq)
    );

    const acked = await pollCommands(
      runnerRequest(paired.token, `/api/runner/v1/commands?ack=${firstBody.commands[1]?.seq}`)
    );
    const ackedBody = (await acked.json()) as { commands: unknown[] };
    expect(ackedBody.commands).toHaveLength(0);
  });

  it("keeps a queued command after the console process reads the store again", async () => {
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    await queueStart(ORG_A, paired.runnerId, session.id);
    const listed = await pollCommands(runnerRequest(paired.token, "/api/runner/v1/commands"));
    const body = (await listed.json()) as { commands: unknown[] };
    expect(body.commands.length).toBeGreaterThan(0);
  });

  it("ignores a repeated event and returns 409 for a gap", async () => {
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    const started = envelope(session.id, 1, {
      type: "session.started",
      hostLabel: "box",
      workspaceRoot: "/tmp/work",
      codingAgent: "claude",
      runnerKind: "remote",
    });
    const first = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({ envelopes: [started] }),
      })
    );
    expect(first.status).toBe(200);
    const repeat = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({ envelopes: [started] }),
      })
    );
    expect(repeat.status).toBe(200);
    const gap = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({
          envelopes: [
            envelope(session.id, 3, {
              type: "session.status",
              status: "working",
              reason: null,
            }),
          ],
        }),
      })
    );
    expect(gap.status).toBe(409);
    expect(await gap.json()).toEqual({ expectedSeq: 2 });
    const resend = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({
          envelopes: [
            envelope(session.id, 2, {
              type: "session.status",
              status: "working",
              reason: null,
            }),
          ],
        }),
      })
    );
    expect(resend.status).toBe(200);
  });

  it("refuses another org's runner and another runner in the same org", async () => {
    const owner = await pair(ORG_A, "user-a");
    const other = await pair(ORG_A, "user-b");
    const foreign = await pair(ORG_B, "user-c");
    const session = await thread(ORG_A, "user-a", owner.runnerId);
    const event = envelope(session.id, 1, {
      type: "session.status",
      status: "working",
      reason: null,
    });
    const foreignRes = await postEvents(
      runnerRequest(foreign.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({ envelopes: [event] }),
      })
    );
    expect(foreignRes.status).toBe(403);
    const otherRes = await postEvents(
      runnerRequest(other.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({ envelopes: [event] }),
      })
    );
    expect(otherRes.status).toBe(403);
  });

  it("ends a waiting poll when the computer is disconnected", async () => {
    process.env.CLAWQL_RUNNER_COMMAND_WAIT_MS = "2000";
    const paired = await pair(ORG_A, "user-a");
    const pending = pollCommands(runnerRequest(paired.token, "/api/runner/v1/commands"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await Effect.runPromise(
      revokeRunnerEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        actorUserId: "user-a",
        actorIsAdmin: false,
      })
    );
    const ended = await pending;
    expect(ended.status).toBe(401);
  });

  it("refuses an oversized event", async () => {
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    const huge = "x".repeat(256 * 1024);
    const res = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({
          envelopes: [
            envelope(session.id, 1, {
              type: "message.append",
              id: "msg_huge",
              role: "agent",
              text: huge,
            }),
          ],
        }),
      })
    );
    expect(res.status).toBe(413);
  });

  it("fails the turn when a command expires", async () => {
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    await queueStart(ORG_A, paired.runnerId, session.id);
    const later = new Date(Date.now() + 11 * 60 * 1000);
    const { expireRunnerCommandsEffect } = await import("@/lib/managed/live/runner-channel");
    await Effect.runPromise(
      expireRunnerCommandsEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        now: later,
      })
    );
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId: ORG_A })
    );
    expect(loaded?.reason).toBe(RUNNER_NO_RESPONSE);
  });

  it("writes the journal fewer than 20 times for 500 deltas", async () => {
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    const journal = await Effect.runPromise(resolveAgentSessionJournalPathEffect({ orgId: ORG_A }));
    const before = await readFile(journal, "utf8");
    const beforeStat = await stat(journal);
    for (let seq = 1; seq <= 500; seq += 1) {
      const res = await postEvents(
        runnerRequest(paired.token, "/api/runner/v1/events", {
          method: "POST",
          body: JSON.stringify({
            envelopes: [
              envelope(session.id, seq, {
                type: "message.delta",
                id: "msg_partial",
                textDelta: "a",
              }),
            ],
          }),
        })
      );
      expect(res.status).toBe(200);
    }
    const after = await readFile(journal, "utf8");
    const afterStat = await stat(journal);
    expect(after).toBe(before);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("closes the stream after the member is removed", async () => {
    register("tok-a", { id: "user-a", email: "a@example.test", orgId: ORG_A });
    await ensureInternalWireMember({
      orgId: ORG_A,
      userId: "wire-admin",
      email: "wire-admin@example.test",
      orgRole: "billing_admin",
    });
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    const res = await streamThread(
      new Request(`http://127.0.0.1:3040/api/managed/agent-chat/stream?sessionId=${session.id}`, {
        headers: { authorization: "Bearer tok-a", host: "127.0.0.1:3040" },
      })
    );
    expect(res.status).toBe(200);
    const adminSession: ManagedSession = {
      mode: "mock",
      userId: "wire-admin",
      email: "wire-admin@example.test",
      displayName: "Admin",
      role: "Billing admin",
      initials: "A",
      orgId: ORG_A,
      orgName: ORG_A,
      planLabel: "Team plan",
    };
    await Effect.runPromise(
      removeManagedTeamMemberEffect({
        orgId: ORG_A,
        memberTenantId: "user-a",
        session: adminSession,
      })
    );
    const reader = res.body?.getReader();
    expect(reader).toBeTruthy();
    const deadline = Date.now() + 2000;
    let closed = false;
    while (Date.now() < deadline) {
      const chunk = await reader!.read();
      if (chunk.done) {
        closed = true;
        break;
      }
    }
    expect(closed).toBe(true);
  });

  it("completes a full turn with a fake runner", async () => {
    const paired = await pair(ORG_A, "user-a");
    const session = await thread(ORG_A, "user-a", paired.runnerId);
    await queueStart(ORG_A, paired.runnerId, session.id);
    const polled = await pollCommands(runnerRequest(paired.token, "/api/runner/v1/commands"));
    const commands = (await polled.json()) as {
      commands: { seq: number; envelope: { event: { type: string } } }[];
    };
    expect(commands.commands.map((row) => row.envelope.event.type)).toEqual([
      "session.start",
      "session.prompt",
    ]);
    await pollCommands(
      runnerRequest(paired.token, `/api/runner/v1/commands?ack=${commands.commands[1]?.seq}`)
    );

    const hello = await postHello(
      runnerRequest(paired.token, "/api/runner/v1/hello", {
        method: "POST",
        body: JSON.stringify({
          capabilities: {
            agents: [{ id: "claude", label: "Claude", available: true, reason: null }],
            projects: [{ id: "proj_1", name: "App" }],
            sandbox: "none",
            localModel: null,
            runnerVersion: "0.1.0",
            protocolVersion: 1,
          },
        }),
      })
    );
    expect(hello.status).toBe(200);

    const events = [
      envelope(session.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "App",
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      envelope(session.id, 2, { type: "message.delta", id: "msg_reply", textDelta: "Hel" }),
      envelope(session.id, 3, { type: "message.delta", id: "msg_reply", textDelta: "lo" }),
      envelope(session.id, 4, {
        type: "permission.request",
        permissionId: "perm_1",
        prompt: "Edit a file?",
        argumentDigest: null,
        wormEntryId: null,
        title: "Edit",
        argumentsJson: '{"path":"a.ts"}',
      }),
    ];
    const posted = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({ envelopes: events }),
      })
    );
    expect(posted.status).toBe(200);
    const waiting = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId: ORG_A })
    );
    expect(waiting?.status).toBe("waiting_approval");
    expect(waiting?.pendingPermission?.argumentsJson).toBe('{"path":"a.ts"}');

    await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        envelope: commandEnvelope(session.id, {
          type: "permission.decide",
          permissionId: "perm_1",
          outcome: "allow-once",
          argumentDigest: null,
          highTierProof: null,
        }),
      })
    );
    const decision = await pollCommands(runnerRequest(paired.token, "/api/runner/v1/commands"));
    const decisionBody = (await decision.json()) as {
      commands: { seq: number; envelope: { event: { type: string } } }[];
    };
    expect(decisionBody.commands[0]?.envelope.event.type).toBe("permission.decide");

    const finished = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({
          envelopes: [
            envelope(session.id, 5, {
              type: "message.append",
              id: "msg_reply",
              role: "agent",
              text: "Hello",
            }),
            envelope(session.id, 6, {
              type: "session.status",
              status: "done",
              reason: null,
            }),
          ],
        }),
      })
    );
    expect(finished.status).toBe(200);
    const done = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId: ORG_A })
    );
    expect(done?.status).toBe("done");
    expect(done?.messages.some((message) => message.text === "Hello")).toBe(true);
  });
});
