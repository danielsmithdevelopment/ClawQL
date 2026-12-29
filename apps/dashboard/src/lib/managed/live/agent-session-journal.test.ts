import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_SESSION_THREAD_KIND, stateDatabaseUrl } from "clawql-core";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  agentSessionPath,
  readAuditLogText,
  readState,
  seedAgentSessions,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  archiveAgentChatSessionEffect,
  deleteAgentChatSessionEffect,
  forkAgentChatSessionEffect,
  normalizeAgentChatSessionTitle,
  renameAgentChatSessionEffect,
} from "./agent-chat-session-lifecycle";
import {
  AGENT_CHAT_JOURNAL_VERSION,
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  normalizeAgentChatSession,
  normalizeAgentChatSessionStatus,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-journal-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
  };
}

describe("agent session journal schema v2", () => {
  it("keeps where a source points, such as a Word heading, when a thread is reloaded", () => {
    const source = {
      n: 1,
      notePath: "Memory/uploads/report.md",
      title: "report",
      page: null,
      location: "Heading: Findings",
      snippet: "The answer",
    };
    const loaded = normalizeAgentChatSession({
      messages: [{ id: "msg_1", role: "agent", text: "Answer", at: "", sources: [source] }],
    });
    expect(loaded.messages[0]?.sources).toEqual([source]);
  });

  it("maps legacy running/ended statuses", () => {
    expect(normalizeAgentChatSessionStatus("running")).toBe("working");
    expect(normalizeAgentChatSessionStatus("ended")).toBe("done");
    expect(normalizeAgentChatSessionStatus("waiting_approval")).toBe("waiting_approval");
  });

  it("loads a version-1 journal without losing sessions", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const dir = join(home, "orgs", "org_live", "Dashboard");
    await mkdir(dir, { recursive: true });
    await seedAgentSessions(
      join(dir, "agent-sessions.json"),
      [
        {
          id: "acs_legacy",
          title: "Legacy thread",
          status: "running",
          permissionPolicy: "approval-required",
          codingAgent: "Cursor",
          providerId: "cursor",
          providerLabel: "Cursor",
          modelId: "Agent default",
          reason: null,
          createdAt: "2026-12-17T08:00:00.000Z",
          updatedAt: "2026-12-17T08:01:00.000Z",
          messages: [
            {
              id: "msg_1",
              role: "operator",
              text: "hello",
              at: "2026-12-17T08:00:00.000Z",
            },
          ],
          pendingPermission: {
            id: "perm_1",
            prompt: "Write file",
            createdAt: "2026-12-17T08:01:00.000Z",
          },
          activity: [
            {
              id: "act_1",
              kind: "tool",
              title: "Write",
              detail: "src/a.ts",
              at: "2026-12-17T08:00:30.000Z",
            },
          ],
        },
      ],
      env,
      1
    );

    const listed = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("acs_legacy");
    expect(listed[0]?.status).toBe("working");
    expect(listed[0]?.checkpointRef).toBeNull();
    expect(listed[0]?.runnerKind).toBeNull();
    expect(listed[0]?.hostLabel).toBeNull();
    expect(listed[0]?.pendingPermission?.argumentDigest).toBeNull();
    expect(listed[0]?.pendingPermission?.wormEntryId).toBeNull();
    expect(listed[0]?.activity[0]?.policyDecision).toBeNull();
    expect(listed[0]?.activity[0]?.taintLabels).toBeNull();
    expect(listed[0]?.activity[0]?.wormEntryId).toBeNull();
    expect(listed[0]?.activity[0]?.checkpointRef).toBeNull();
    expect(listed[0]?.messages[0]?.text).toBe("hello");
  });

  it("round-trips track-owned fields without colliding", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const base = createAgentChatSession({
      title: "Schema round trip",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    });
    const withActivity = appendAgentChatActivity(base, "tool", "Read", "README.md", {
      policyDecision: { outcome: "allowed", ruleId: "rule.read.ok" },
      taintLabels: ["untrusted-instruction"],
      wormEntryId: "worm_abc",
      checkpointRef: "ckpt_1",
    });
    const saved = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            ...withActivity,
            status: "waiting_approval" as const,
            checkpointRef: "ckpt_session",
            pendingPermission: {
              id: "perm_round",
              prompt: "Parked write",
              createdAt: "2026-12-17T12:00:00.000Z",
              argumentDigest: "sha256:deadbeef",
              wormEntryId: "worm_perm",
            },
            runnerKind: "local_fallback",
            hostLabel: "local-cli@test",
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    expect(saved.activity[0]?.policyDecision).toEqual({
      outcome: "allowed",
      ruleId: "rule.read.ok",
    });
    expect(saved.activity[0]?.taintLabels).toEqual(["untrusted-instruction"]);
    expect(saved.activity[0]?.wormEntryId).toBe("worm_abc");
    expect(saved.activity[0]?.checkpointRef).toBe("ckpt_1");
    expect(saved.checkpointRef).toBe("ckpt_session");
    expect(saved.pendingPermission?.argumentDigest).toBe("sha256:deadbeef");
    expect(saved.runnerKind).toBe("local_fallback");
    expect(saved.hostLabel).toBe("local-cli@test");

    const listed = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    const row = listed[0];
    expect(row?.activity[0]?.policyDecision?.ruleId).toBe("rule.read.ok");
    expect(row?.activity[0]?.taintLabels).toEqual(["untrusted-instruction"]);
    expect(row?.activity[0]?.wormEntryId).toBe("worm_abc");
    expect(row?.activity[0]?.checkpointRef).toBe("ckpt_1");
    expect(row?.checkpointRef).toBe("ckpt_session");
    expect(row?.pendingPermission?.argumentDigest).toBe("sha256:deadbeef");
    expect(row?.pendingPermission?.wormEntryId).toBe("worm_perm");
    expect(row?.runnerKind).toBe("local_fallback");
    expect(row?.hostLabel).toBe("local-cli@test");

    const journal = join(home, "orgs", "org_live", "Dashboard", "agent-sessions.json");
    const stored = await readState<{ version?: number; kind?: string }>(
      agentSessionPath(journal, saved.id, env),
      env
    );
    // The file has one version for all threads. A row says what kind it is.
    if (stateDatabaseUrl(env)) expect(stored.kind).toBe(AGENT_SESSION_THREAD_KIND);
    else expect(stored.version).toBe(AGENT_CHAT_JOURNAL_VERSION);

    // One track updates only its field; others stay intact.
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const current = sessions[0]!;
          const next = {
            ...current,
            activity: current.activity.map((item, index) =>
              index === 0 ? { ...item, wormEntryId: "worm_updated" } : item
            ),
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    const after = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    expect(after[0]?.activity[0]?.wormEntryId).toBe("worm_updated");
    expect(after[0]?.activity[0]?.policyDecision?.ruleId).toBe("rule.read.ok");
    expect(after[0]?.activity[0]?.taintLabels).toEqual(["untrusted-instruction"]);
    expect(after[0]?.activity[0]?.checkpointRef).toBe("ckpt_1");
    expect(after[0]?.pendingPermission?.argumentDigest).toBe("sha256:deadbeef");
  });

  it("normalizes ended sessions to done", () => {
    const session = normalizeAgentChatSession({
      id: "acs_done",
      title: "Finished",
      status: "ended",
      permissionPolicy: "approval-required",
      codingAgent: null,
      providerId: null,
      providerLabel: null,
      modelId: null,
      reason: null,
      createdAt: "2026-12-17T08:00:00.000Z",
      updatedAt: "2026-12-17T08:00:00.000Z",
      messages: [],
      pendingPermission: null,
    });
    expect(session.status).toBe("done");
    expect(session.checkpointRef).toBeNull();
    expect(session.runnerKind).toBeNull();
    expect(session.hostLabel).toBeNull();
    expect(session.activity).toEqual([]);
  });

  it("lists sessions with waiting_approval first (E1 attention)", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const dir = join(home, "orgs", "org_live", "Dashboard");
    await mkdir(dir, { recursive: true });
    await seedAgentSessions(
      join(dir, "agent-sessions.json"),
      [
        {
          id: "acs_done",
          title: "Done",
          status: "done",
          permissionPolicy: "approval-required",
          codingAgent: null,
          providerId: null,
          providerLabel: null,
          modelId: null,
          reason: null,
          createdAt: "2026-12-18T12:00:00.000Z",
          updatedAt: "2026-12-18T12:00:00.000Z",
          messages: [],
          pendingPermission: null,
          workspaceLabel: null,
          activity: [],
          changes: [],
          queued: [],
          checkpointRef: null,
        },
        {
          id: "acs_wait",
          title: "Needs you",
          status: "waiting_approval",
          permissionPolicy: "approval-required",
          codingAgent: null,
          providerId: null,
          providerLabel: null,
          modelId: null,
          reason: null,
          createdAt: "2026-12-18T10:00:00.000Z",
          updatedAt: "2026-12-18T10:00:00.000Z",
          messages: [],
          pendingPermission: {
            id: "perm_1",
            prompt: "Allow?",
            createdAt: "2026-12-18T10:00:00.000Z",
            argumentDigest: null,
            wormEntryId: null,
          },
          workspaceLabel: null,
          activity: [],
          changes: [],
          queued: [],
          checkpointRef: null,
        },
      ],
      env,
      2
    );
    const listed = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    expect(listed.map((s) => s.id)).toEqual(["acs_wait", "acs_done"]);
  });

  it("normalizes missing archivedAt/deletedAt to null", () => {
    const session = normalizeAgentChatSession({
      id: "acs_lifecycle",
      title: "Lifecycle",
      status: "idle",
      permissionPolicy: "approval-required",
      codingAgent: null,
      providerId: null,
      providerLabel: null,
      modelId: null,
      reason: null,
      createdAt: "2026-12-18T08:00:00.000Z",
      updatedAt: "2026-12-18T08:00:00.000Z",
      messages: [],
      pendingPermission: null,
    });
    expect(session.archivedAt).toBeNull();
    expect(session.deletedAt).toBeNull();
  });

  it("hides archived and deleted from the default list", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const base = createAgentChatSession({
      title: "Keep",
      codingAgent: null,
      providerId: null,
      providerLabel: null,
      modelId: null,
    });
    const archived = {
      ...createAgentChatSession({
        title: "Archived",
        codingAgent: null,
        providerId: null,
        providerLabel: null,
        modelId: null,
      }),
      id: "acs_archived",
      archivedAt: "2026-12-18T09:00:00.000Z",
    };
    const deleted = {
      ...createAgentChatSession({
        title: "Deleted",
        codingAgent: null,
        providerId: null,
        providerLabel: null,
        modelId: null,
      }),
      id: "acs_deleted",
      deletedAt: "2026-12-18T09:30:00.000Z",
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: () => ({
          sessions: [base, archived, deleted],
          result: true,
        }),
      })
    );

    const listed = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    expect(listed.map((s) => s.id)).toEqual([base.id]);

    const withArchived = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId: "org_live", env, includeArchived: true })
    );
    expect(withArchived.map((s) => s.id).sort()).toEqual([base.id, "acs_archived"].sort());

    const gotArchived = await Effect.runPromise(
      getAgentChatSessionEffect({ id: "acs_archived", orgId: "org_live", env })
    );
    expect(gotArchived?.id).toBe("acs_archived");

    const gotDeleted = await Effect.runPromise(
      getAgentChatSessionEffect({ id: "acs_deleted", orgId: "org_live", env })
    );
    expect(gotDeleted).toBeNull();
  });

  it("renames, archives, deletes, and forks with activity audit rows", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    expect(normalizeAgentChatSessionTitle("  Hello   world  ")).toBe("Hello world");
    expect(normalizeAgentChatSessionTitle("   ")).toBeNull();

    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = appendAgentChatMessage(
            createAgentChatSession({
              title: "Original",
              codingAgent: "Cursor",
              providerId: "cursor",
              providerLabel: "Cursor",
              modelId: "Agent default",
              createdByUserId: "user_ops",
            }),
            "operator",
            "keep this after delete"
          );
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    const renamed = await Effect.runPromise(
      renameAgentChatSessionEffect({
        sessionId: created.id,
        title: " Renamed thread ",
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );
    expect(renamed.title).toBe("Renamed thread");
    expect(renamed.activity.some((row) => row.title === "Renamed thread")).toBe(true);

    const archived = await Effect.runPromise(
      archiveAgentChatSessionEffect({
        sessionId: created.id,
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );
    expect(archived.archivedAt).toBeTruthy();
    const defaultList = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId: "org_live", env })
    );
    expect(defaultList).toHaveLength(0);

    const forked = await Effect.runPromise(
      forkAgentChatSessionEffect({
        sessionId: created.id,
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );
    expect(forked.id).not.toBe(created.id);
    expect(forked.title).toBe("Renamed thread (copy)");
    expect(forked.archivedAt).toBeNull();
    expect(forked.deletedAt).toBeNull();
    expect(forked.createdByUserId).toBe("user_ops");

    await Effect.runPromise(
      deleteAgentChatSessionEffect({
        sessionId: created.id,
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );
    const afterDelete = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId: "org_live", env, includeArchived: true })
    );
    expect(afterDelete.map((s) => s.id)).toEqual([forked.id]);
    const gotDeleted = await Effect.runPromise(
      getAgentChatSessionEffect({ id: created.id, orgId: "org_live", env })
    );
    expect(gotDeleted).toBeNull();
    const tombstoned = await Effect.runPromise(
      listAgentChatSessionsEffect({
        orgId: "org_live",
        env,
        includeArchived: true,
        includeDeleted: true,
      })
    );
    const row = tombstoned.find((s) => s.id === created.id);
    expect(row?.deletedAt).toBeTruthy();
    expect(row?.messages.some((m) => m.text === "keep this after delete")).toBe(true);
    expect(row?.activity.some((item) => item.title === "Deleted thread")).toBe(true);
    const chain = await readAuditLogText({
      path: join(home, "orgs", "org_live", "Dashboard", "audit-chain.jsonl"),
      orgId: "org_live",
      env,
    });
    expect(chain).toMatch(/agent_chat.delete_session/);
  });
});
