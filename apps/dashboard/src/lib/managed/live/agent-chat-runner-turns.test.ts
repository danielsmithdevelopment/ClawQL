import { readFile, writeFile } from "node:fs/promises";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const childProcessCalls = vi.hoisted(() => [] as string[]);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const track = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: never[]) => {
      childProcessCalls.push(name);
      return fn(...args);
    }) as T;
  return {
    ...actual,
    spawn: track("spawn", actual.spawn),
    exec: track("exec", actual.exec),
    execFile: track("execFile", actual.execFile),
    spawnSync: track("spawnSync", actual.spawnSync),
    execSync: track("execSync", actual.execSync),
    execFileSync: track("execFileSync", actual.execFileSync),
  };
});

import { POST as postEvents } from "@/app/api/runner/v1/events/route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import {
  decideAgentChatPermissionEffect,
  drainHostedQueuedPromptEffect,
  listAgentChatProvidersEffect,
  sendAgentChatTurnEffect,
  stopAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-turn";
import { saveSession } from "@/lib/managed/live/agent-chat-turn/save";
import { RUNNER_COMMAND_LIMIT } from "@/lib/managed/live/runner-channel";
import {
  delegateAgentChatSessionEffect,
  deleteAgentChatSessionEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  normalizeAgentChatSession,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  crashRunnerBeforeDrainHostedQueueForTests,
  expireRunnerCommandsEffect,
  resetRunnerChannelTimersForTests,
  waitForRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import {
  consumePairingCodeEffect,
  issuePairingCodeEffect,
  revokeRunnerEffect,
} from "@/lib/managed/live/runners";
import { blockSessionsForRevokedRunnerEffect } from "@/lib/managed/live/agent-chat-turn/hosted-runner-turn";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG_A = "org_t10_a";
const ORG_B = "org_t10_b";

const capabilities = {
  agents: [{ id: "claude", label: "Claude Code", available: true, reason: null }],
  projects: [{ id: "proj_app", name: "app" }],
  sandbox: "none" as const,
  localModel: null,
  runnerVersion: "8.0.0",
  protocolVersion: 1,
};

describe("T10 coding-agent turns on the customer's computer", () => {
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
    "CLAWQL_PUBLIC_GATEWAY_URL",
    "CLAWQL_MANAGED_GATEWAY_URL",
    "CLAWQL_AGENT_CHAT_RUNNER_URL",
    "OPENAI_API_KEY",
  ] as const;

  beforeEach(async () => {
    for (const key of envKeys) prevEnv[key] = process.env[key];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-t10-turns-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_E2E_HARNESS: "1",
        OPENAI_API_KEY: "sk-must-not-leave-the-server",
      },
    });
    delete process.env.CLAWQL_AGENT_CHAT_RUNNER_URL;
    await provisionInternalWireOrg(ORG_A, ORG_B);
    await ensureInternalWireMember({ orgId: ORG_A, userId: "user-a", email: "a@example.test" });
    await ensureInternalWireMember({ orgId: ORG_A, userId: "user-b", email: "b@example.test" });
    await ensureInternalWireMember({
      orgId: ORG_A,
      userId: "user-admin",
      email: "admin@example.test",
      orgRole: "manager",
    });
    await ensureInternalWireMember({ orgId: ORG_B, userId: "user-c", email: "c@example.test" });
    resetRunnerChannelTimersForTests();
    childProcessCalls.length = 0;
  });

  afterEach(async () => {
    expect(childProcessCalls).toEqual([]);
    await stub.close();
    for (const key of envKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  });

  function runnerRequest(token: string, path: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    return new Request(`http://127.0.0.1:3040${path}`, { ...init, headers });
  }

  async function pair(orgId: string, ownerUserId: string, label = "box") {
    const issued = await Effect.runPromise(issuePairingCodeEffect({ orgId, ownerUserId }));
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label,
        platform: "linux",
        runnerVersion: "8.0.0",
      })
    );
    const hello = await postHello(
      runnerRequest(paired.token, "/api/runner/v1/hello", {
        method: "POST",
        body: JSON.stringify({ capabilities }),
      })
    );
    expect(hello.status).toBe(200);
    return paired;
  }

  async function commands(orgId: string, runnerId: string) {
    const path = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId,
        segments: ["Dashboard", "runner-channel", runnerId, "commands.json"],
      })
    );
    const raw = JSON.parse(await readFile(path, "utf8")) as {
      commands: { persist?: boolean; envelope: { event: Record<string, unknown> } }[];
    };
    return raw.commands;
  }

  async function postRunnerEvents(token: string, envelopes: unknown[]) {
    const res = await postEvents(
      runnerRequest(token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({ envelopes }),
      })
    );
    expect(res.status).toBe(200);
  }

  function event(sessionId: string, seq: number, body: Record<string, unknown>) {
    return {
      protocolVersion: 1,
      direction: "runner_to_console",
      sessionId,
      seq,
      at: new Date().toISOString(),
      event: body,
    };
  }

  it("loads old sessions with null runner and project", () => {
    const session = normalizeAgentChatSession({
      id: "acs_old",
      title: "Old",
      status: "idle",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [],
    });
    expect(session.runnerId).toBeNull();
    expect(session.projectId).toBeNull();
  });

  it("runs a full hosted turn through a fake runner and returns working at once", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "list files",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    expect(started.status).toBe("working");
    expect(started.runnerId).toBe(paired.runnerId);
    expect(started.projectId).toBe("proj_app");
    const queued = await commands(ORG_A, paired.runnerId);
    expect(queued.map((row) => row.envelope.event.type)).toEqual([
      "session.start",
      "session.prompt",
    ]);
    const start = queued[0]?.envelope.event ?? {};
    expect(start.workspaceRoot).toBe("");
    expect(start.lastSeq).toBe(0);
    expect(start).not.toHaveProperty("modelSecretRefs");
    expect(JSON.stringify(queued)).not.toContain("sk-must-not-leave-the-server");
    expect(JSON.stringify(queued)).not.toContain("modelSecretRefs");

    await postRunnerEvents(paired.token, [
      event(started.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "worktrees/" + started.id,
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      event(started.id, 2, {
        type: "message.append",
        id: "msg_reply",
        role: "agent",
        text: "done",
      }),
      event(started.id, 3, {
        type: "change.upsert",
        path: "readme.md",
        status: "changed",
        diff: "diff --git a/readme.md",
      }),
      event(started.id, 4, { type: "session.status", status: "idle", reason: null }),
    ]);
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.id, orgId: ORG_A })
    );
    expect(loaded?.status).toBe("idle");
    expect(loaded?.messages.some((message) => message.text === "done")).toBe(true);
    expect(loaded?.changes?.some((change) => change.path === "readme.md")).toBe(true);
    expect(loaded?.runnerEventSeq).toBe(4);

    const follow = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "again",
        sessionId: started.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
      })
    );
    expect(follow.status).toBe("working");
    const again = await commands(ORG_A, paired.runnerId);
    const starts = again.filter((row) => row.envelope.event.type === "session.start");
    expect(starts.at(-1)?.envelope.event.lastSeq).toBe(4);
  });

  it("refuses another member's runner", async () => {
    const paired = await pair(ORG_A, "user-a");
    const blocked = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "b@example.test",
        actorUserId: "user-b",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    expect(blocked._tag).toBe("Failure");
    if (blocked._tag === "Failure") {
      expect(String(blocked.cause)).toMatch(/Only the owner can run coding agents/);
    }
  });

  it("refuses an offline runner with the right message", async () => {
    const paired = await pair(ORG_A, "user-a");
    const runnersPath = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: ORG_A,
        segments: ["Dashboard", "runners.json"],
      })
    );
    const stored = JSON.parse(await readFile(runnersPath, "utf8")) as {
      runners: { id: string; lastSeenAt: string | null }[];
    };
    stored.runners = stored.runners.map((row) =>
      row.id === paired.runnerId
        ? { ...row, lastSeenAt: new Date(Date.now() - 120_000).toISOString() }
        : row
    );
    await writeFile(runnersPath, `${JSON.stringify(stored, null, 2)}\n`);
    const blocked = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
      })
    );
    expect(blocked._tag).toBe("Failure");
    if (blocked._tag === "Failure") {
      expect(String(blocked.cause)).toMatch(
        /Your computer is offline. This will not run until it is back./
      );
    }
  });

  it("stops a turn when the computer is revoked mid-turn", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await Effect.runPromise(
      revokeRunnerEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        actorUserId: "user-a",
        actorIsAdmin: false,
      })
    );
    await Effect.runPromise(
      blockSessionsForRevokedRunnerEffect({ orgId: ORG_A, runnerId: paired.runnerId })
    );
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.id, orgId: ORG_A })
    );
    expect(loaded?.status).toBe("blocked");
    expect(loaded?.reason).toMatch(/disconnected/);
  });

  it("routes stop, approve, and reject, and refuses a changed digest", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await postRunnerEvents(paired.token, [
      event(started.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "",
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      event(started.id, 2, {
        type: "permission.request",
        permissionId: "perm_1",
        prompt: "Read notes.txt",
        argumentDigest: "sha256:abc",
        wormEntryId: null,
        title: "Read",
        argumentsJson: '{"path":"notes.txt"}',
      }),
      event(started.id, 3, { type: "session.status", status: "waiting_approval", reason: null }),
    ]);
    const changed = await Effect.runPromiseExit(
      decideAgentChatPermissionEffect({
        permissionId: "perm_1",
        decision: "allow-once",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        argumentDigest: "sha256:changed",
      })
    );
    expect(changed._tag).toBe("Failure");

    const allowed = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: "perm_1",
        decision: "allow-once",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        argumentDigest: "sha256:abc",
      })
    );
    expect(allowed.pendingPermission?.delivery).toBe("sent");
    expect(allowed.activity.some((row) => row.title === "Decision sent")).toBe(true);

    await postRunnerEvents(paired.token, [
      event(started.id, 4, { type: "session.status", status: "working", reason: null }),
    ]);
    const applied = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.id, orgId: ORG_A })
    );
    expect(applied?.pendingPermission).toBeNull();
    expect(applied?.lastPermissionDecision?.decision).toBe("allow-once");

    const stopped = await Effect.runPromise(
      stopAgentChatTurnEffect({
        sessionId: started.id,
        orgId: ORG_A,
        actor: "a@example.test",
      })
    );
    expect(stopped.messages.some((message) => message.text === "Stop requested.")).toBe(true);
    const queued = await commands(ORG_A, paired.runnerId);
    expect(queued.some((row) => row.envelope.event.type === "permission.decide")).toBe(true);
    expect(queued.some((row) => row.envelope.event.type === "session.cancel")).toBe(true);

    const rejectTurn = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "again",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await postRunnerEvents(paired.token, [
      event(rejectTurn.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "",
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      event(rejectTurn.id, 2, {
        type: "permission.request",
        permissionId: "perm_2",
        prompt: "Read other.txt",
        argumentDigest: "sha256:def",
        wormEntryId: null,
      }),
    ]);
    const rejected = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: "perm_2",
        decision: "reject-once",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        argumentDigest: "sha256:def",
      })
    );
    expect(rejected.pendingPermission?.delivery).toBe("sent");
    expect(rejected.lastPermissionDecision?.decision).toBe("reject-once");
  });

  it("keeps two people and two orgs on their own computers", async () => {
    const a = await pair(ORG_A, "user-a", "a-box");
    const b = await pair(ORG_A, "user-b", "b-box");
    const c = await pair(ORG_B, "user-c", "c-box");
    const turnA = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "a",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: a.runnerId,
        projectId: "proj_app",
      })
    );
    const turnB = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "b",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "b@example.test",
        actorUserId: "user-b",
        runnerId: b.runnerId,
        projectId: "proj_app",
      })
    );
    const turnC = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "c",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_B,
        actor: "c@example.test",
        actorUserId: "user-c",
        runnerId: c.runnerId,
        projectId: "proj_app",
      })
    );
    expect(turnA.runnerId).toBe(a.runnerId);
    expect(turnB.runnerId).toBe(b.runnerId);
    expect(turnC.runnerId).toBe(c.runnerId);
    expect((await commands(ORG_A, a.runnerId)).every((row) => row.envelope.event)).toBe(true);
    const aCmds = await commands(ORG_A, a.runnerId);
    const bCmds = await commands(ORG_A, b.runnerId);
    expect(aCmds.some((row) => JSON.stringify(row).includes(turnB.id))).toBe(false);
    expect(bCmds.some((row) => JSON.stringify(row).includes(turnA.id))).toBe(false);
  });

  it("starts a child on the parent computer and project, and refuses a different one", async () => {
    const paired = await pair(ORG_A, "user-a");
    const parent = {
      ...createAgentChatSession({
        title: "Parent",
        codingAgent: "Claude Code",
        providerId: "claude",
        providerLabel: "Claude Code",
        modelId: "Agent default",
        createdByUserId: "user-a",
      }),
      runnerId: paired.runnerId,
      projectId: "proj_app",
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, parent),
          result: parent,
        }),
      })
    );
    const child = await Effect.runPromise(
      delegateAgentChatSessionEffect({
        sessionId: parent.id,
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        isAdmin: false,
      })
    );
    expect(child.runnerId).toBe(paired.runnerId);
    expect(child.projectId).toBe("proj_app");
    expect(child.parentSessionId).toBe(parent.id);

    const bare = createAgentChatSession({
      title: "Bare",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude Code",
      modelId: "Agent default",
      createdByUserId: "user-a",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, bare),
          result: bare,
        }),
      })
    );
    const refused = await Effect.runPromiseExit(
      delegateAgentChatSessionEffect({
        sessionId: bare.id,
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        isAdmin: false,
      })
    );
    expect(refused._tag).toBe("Failure");

    const switched = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "nope",
        sessionId: child.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_other",
      })
    );
    expect(switched._tag).toBe("Failure");
    if (switched._tag === "Failure") {
      expect(String(switched.cause)).toMatch(
        /child thread stays on the parent computer and project/
      );
    }
  });

  it("keeps a delete cleanup command after an hour offline", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await Effect.runPromise(
      deleteAgentChatSessionEffect({
        sessionId: started.id,
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        isAdmin: false,
      })
    );
    await Effect.runPromise(
      expireRunnerCommandsEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        now: new Date(Date.now() + 60 * 60 * 1000),
      })
    );
    const queued = await commands(ORG_A, paired.runnerId);
    const cleanup = queued.find((row) => row.envelope.event.type === "session.close");
    expect(cleanup?.persist).toBe(true);
  });

  it("refuses a hosted coding-agent turn that used local-only document text", async () => {
    const paired = await pair(ORG_A, "user-a");
    const created = createAgentChatSession({
      title: "Contract",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local model",
      modelId: "llama",
      createdByUserId: "user-a",
    });
    const saved = await saveSession(ORG_A, process.env, {
      ...created,
      localOnly: true,
      runnerId: paired.runnerId,
      projectId: "proj_app",
    });
    const blocked = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "hand this to Claude",
        sessionId: saved.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
        changeAgent: true,
      })
    );
    expect(blocked._tag).toBe("Failure");
    if (blocked._tag === "Failure") {
      expect(String(blocked.cause)).toMatch(/local-only document text/);
    }
  });

  it("keeps a hosted thread on its provider and refuses an unavailable model", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        mutate: (sessions) => {
          const current = sessions.find((row) => row.id === started.id) ?? started;
          const idle = { ...current, status: "idle" as const };
          return {
            sessions: sessions.map((row) => (row.id === idle.id ? idle : row)),
            result: idle,
          };
        },
      })
    );
    const switched = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "switch",
        sessionId: started.id,
        providerId: "codex",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
      })
    );
    expect(switched._tag).toBe("Failure");
    const badModel = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "model",
        sessionId: started.id,
        providerId: "claude",
        modelId: "not-a-real-model",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
      })
    );
    expect(badModel._tag).toBe("Failure");
  });

  it("lets only the computer owner approve, including when the actor is an admin", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await postRunnerEvents(paired.token, [
      event(started.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "",
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      event(started.id, 2, {
        type: "permission.request",
        permissionId: "perm_owner",
        prompt: "Read notes.txt",
        argumentDigest: "sha256:own",
        wormEntryId: null,
      }),
    ]);
    const other = await Effect.runPromiseExit(
      decideAgentChatPermissionEffect({
        permissionId: "perm_owner",
        decision: "allow-once",
        orgId: ORG_A,
        actor: "b@example.test",
        actorUserId: "user-b",
        argumentDigest: "sha256:own",
      })
    );
    expect(other._tag).toBe("Failure");
    const admin = await Effect.runPromiseExit(
      decideAgentChatPermissionEffect({
        permissionId: "perm_owner",
        decision: "allow-once",
        orgId: ORG_A,
        actor: "admin@example.test",
        actorUserId: "user-admin",
        argumentDigest: "sha256:own",
      })
    );
    expect(admin._tag).toBe("Failure");
    const owner = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: "perm_owner",
        decision: "allow-once",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        argumentDigest: "sha256:own",
      })
    );
    expect(owner.pendingPermission?.delivery).toBe("sent");
  });

  it("does not start a queued follow-up until the cancelled turn emits one idle", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "first",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await postRunnerEvents(paired.token, [
      event(started.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "",
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      event(started.id, 2, { type: "session.status", status: "working", reason: null }),
    ]);
    await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "second",
        sessionId: started.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
      })
    );
    await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "third",
        sessionId: started.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
      })
    );
    await Effect.runPromise(
      stopAgentChatTurnEffect({
        sessionId: started.id,
        orgId: ORG_A,
        actor: "a@example.test",
      })
    );
    await postRunnerEvents(paired.token, [
      event(started.id, 3, {
        type: "session.status",
        status: "idle",
        reason: "cancelled",
      }),
    ]);
    const cmds = await commands(ORG_A, paired.runnerId);
    const followUps = cmds.filter(
      (row) =>
        row.envelope.event.type === "session.prompt" &&
        row.envelope.sessionId === started.id &&
        row.envelope.event.text === "second"
    );
    expect(followUps).toHaveLength(1);
    expect(
      cmds.some(
        (row) =>
          row.envelope.event.type === "session.prompt" &&
          row.envelope.sessionId === started.id &&
          row.envelope.event.text === "third"
      )
    ).toBe(false);
    expect(cmds.filter((row) => row.envelope.event.type === "session.start")).toHaveLength(2);
  });

  it("sends a stuck queued follow-up on the runner's next check-in after a crash", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "first",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "second",
        sessionId: started.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
      })
    );
    crashRunnerBeforeDrainHostedQueueForTests();
    const crashed = await postEvents(
      runnerRequest(paired.token, "/api/runner/v1/events", {
        method: "POST",
        body: JSON.stringify({
          envelopes: [
            event(started.id, 1, {
              type: "session.started",
              hostLabel: "box",
              workspaceRoot: "",
              codingAgent: "claude",
              runnerKind: "remote",
            }),
            event(started.id, 2, { type: "session.status", status: "working", reason: null }),
            event(started.id, 3, { type: "session.status", status: "idle", reason: null }),
          ],
        }),
      })
    );
    expect(crashed.status).toBe(503);
    const mid = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.id, orgId: ORG_A })
    );
    expect(mid?.status).toBe("idle");
    expect(mid?.queued?.some((row) => row.text === "second")).toBe(true);
    await Effect.runPromise(
      waitForRunnerCommandsEffect({ token: paired.token, ack: null, waitMs: 1_500 })
    );
    const cmds = await commands(ORG_A, paired.runnerId);
    expect(cmds.filter((row) => row.envelope.event.type === "session.start")).toHaveLength(2);
    expect(
      cmds.some(
        (row) =>
          row.envelope.event.type === "session.prompt" && row.envelope.event.text === "second"
      )
    ).toBe(true);
  });

  it("sends a queued follow-up once when the turn ends, even if two servers drain", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "first",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    const queuedTurn = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "second",
        sessionId: started.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
      })
    );
    expect(queuedTurn.queued?.some((item) => item.text === "second")).toBe(true);
    await postRunnerEvents(paired.token, [
      event(started.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "",
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      event(started.id, 2, { type: "session.status", status: "working", reason: null }),
      event(started.id, 3, { type: "session.status", status: "idle", reason: null }),
    ]);
    await Promise.all([
      Effect.runPromise(
        drainHostedQueuedPromptEffect({ orgId: ORG_A, sessionId: started.id, env: process.env })
      ),
      Effect.runPromise(
        drainHostedQueuedPromptEffect({ orgId: ORG_A, sessionId: started.id, env: process.env })
      ),
    ]);
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.id, orgId: ORG_A })
    );
    expect(loaded?.queued ?? []).toEqual([]);
    const queued = await commands(ORG_A, paired.runnerId);
    const prompts = queued.filter(
      (row) => row.envelope.event.type === "session.prompt" && row.envelope.event.text === "second"
    );
    expect(prompts).toHaveLength(1);
  });

  it("marks the thread blocked when start and prompt cannot be queued", async () => {
    const paired = await pair(ORG_A, "user-a");
    const path = await Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId: ORG_A,
        segments: ["Dashboard", "runner-channel", paired.runnerId, "commands.json"],
      })
    );
    const filler = Array.from({ length: RUNNER_COMMAND_LIMIT - 1 }, (_, index) => ({
      seq: index + 1,
      commandId: `cmd_fill_${index}`,
      sessionId: "acs_fill",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      persist: false,
      envelope: {
        protocolVersion: 1,
        direction: "console_to_runner",
        sessionId: "acs_fill",
        seq: index + 1,
        at: new Date().toISOString(),
        event: { type: "session.cancel" },
      },
    }));
    const { mkdir } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      `${JSON.stringify({ nextSeq: RUNNER_COMMAND_LIMIT, commands: filler }, null, 2)}\n`
    );
    const blocked = await Effect.runPromiseExit(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    expect(blocked._tag).toBe("Failure");
    const listed = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        mutate: (sessions) => ({
          sessions,
          result: sessions.find((row) => row.status === "blocked"),
        }),
      })
    );
    expect(listed?.status).toBe("blocked");
    expect(listed?.reason).toBeTruthy();
  });

  it("marks the thread blocked when the prompt expires unread", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await Effect.runPromise(
      expireRunnerCommandsEffect({
        orgId: ORG_A,
        runnerId: paired.runnerId,
        now: new Date(Date.now() + 60 * 60 * 1000),
      })
    );
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.id, orgId: ORG_A })
    );
    expect(loaded?.status).toBe("blocked");
    expect(loaded?.reason).toMatch(/did not respond/);
  });

  it("keeps a hosted thread working after session.started until the prompt finishes", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await postRunnerEvents(paired.token, [
      event(started.id, 1, {
        type: "session.started",
        hostLabel: "box",
        workspaceRoot: "",
        codingAgent: "claude",
        runnerKind: "remote",
      }),
      event(started.id, 2, { type: "session.status", status: "working", reason: null }),
    ]);
    const mid = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "during",
        sessionId: started.id,
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
      })
    );
    expect(mid.status).toBe("working");
    expect(mid.queued?.some((item) => item.text === "during")).toBe(true);
    const queued = await commands(ORG_A, paired.runnerId);
    expect(queued.filter((row) => row.envelope.event.type === "session.start")).toHaveLength(1);
  });

  it("uses any online computer that has the agent installed", async () => {
    const first = await pair(ORG_A, "user-a", "first");
    const second = await pair(ORG_A, "user-a", "second");
    const helloMissing = await postHello(
      runnerRequest(first.token, "/api/runner/v1/hello", {
        method: "POST",
        body: JSON.stringify({
          capabilities: {
            ...capabilities,
            agents: [{ id: "claude", label: "Claude Code", available: false, reason: "missing" }],
          },
        }),
      })
    );
    expect(helloMissing.status).toBe(200);
    const helloReady = await postHello(
      runnerRequest(second.token, "/api/runner/v1/hello", {
        method: "POST",
        body: JSON.stringify({ capabilities }),
      })
    );
    expect(helloReady.status).toBe(200);
    const providers = await Effect.runPromise(
      listAgentChatProvidersEffect(process.env, ORG_A, "user-a")
    );
    expect(providers.find((row) => row.id === "claude")?.available).toBe(true);
  });

  it("passes the thread owner into hosted runner MCP injection", async () => {
    const source = await readFile(
      new URL("./agent-chat-turn/hosted-runner-turn.ts", import.meta.url),
      "utf8"
    );
    expect(source).toContain("ownerUserId: session.createdByUserId");
  });

  it("clears a change that no longer exists", async () => {
    const paired = await pair(ORG_A, "user-a");
    const started = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "edit",
        providerId: "claude",
        modelId: "Agent default",
        orgId: ORG_A,
        actor: "a@example.test",
        actorUserId: "user-a",
        runnerId: paired.runnerId,
        projectId: "proj_app",
      })
    );
    await postRunnerEvents(paired.token, [
      event(started.id, 1, {
        type: "change.upsert",
        path: "gone.md",
        status: "added",
        diff: "old",
      }),
      event(started.id, 2, { type: "change.remove", path: "gone.md" }),
    ]);
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.id, orgId: ORG_A })
    );
    expect(loaded?.changes?.some((change) => change.path === "gone.md")).toBe(false);
  });
});
