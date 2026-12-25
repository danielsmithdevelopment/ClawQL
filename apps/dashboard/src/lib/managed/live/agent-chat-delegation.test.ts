import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  childRepositoryConflict,
  delegateAgentChatSessionEffect,
  forkAgentChatSessionEffect,
  inheritAgentChatRepositoryBinding,
  surfaceChildApprovalOnParentEffect,
} from "./agent-chat-session-lifecycle";
import { decideAgentChatPermissionEffect, sendAgentChatTurnEffect } from "./agent-chat-turn";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";
import { loadManagedAuditChainRecordsEffect } from "./audit-chain";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-delegate-"));
}

async function loadAudit(env: NodeJS.ProcessEnv) {
  return Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId: "org_live", env }));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
  };
}

const parentRepository = {
  owner: "acme",
  name: "widgets",
  fullName: "acme/widgets",
  ref: "main",
  cloneUrl: "https://github.com/acme/widgets.git",
  headSha: "abc1234",
  provisionedAt: "2026-12-19T00:00:00.000Z",
  repositoryId: "repo_abc123",
  materialization: "worktree" as const,
  baseHeadSha: "abc1234",
};

describe("agent chat child delegation", () => {
  it("creates a child thread that inherits the parent repository and records the parent link", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            ...createAgentChatSession({
              title: "Parent work",
              codingAgent: "Cursor",
              providerId: "cursor",
              providerLabel: "Cursor",
              modelId: "Agent default",
              repository: parentRepository,
              createdByUserId: "user_ops",
            }),
            workspaceLabel: "Dashboard/agent-workspaces/acs_parent",
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    const child = await Effect.runPromise(
      delegateAgentChatSessionEffect({
        sessionId: parent.id,
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );

    expect(child.id).not.toBe(parent.id);
    expect(child.parentSessionId).toBe(parent.id);
    expect(child.permissionPolicy).toBe("approval-required");
    expect(child.messages).toEqual([]);
    expect(child.workspaceLabel).toBeNull();
    expect(child.repository?.fullName).toBe("acme/widgets");
    expect(child.repository?.repositoryId).toBe("repo_abc123");
    expect(child.repository?.ref).toBe("main");
    expect(child.repository?.materialization).toBeNull();
    expect(child.repository?.provisionedAt).toBeNull();

    const reloadedParent = await Effect.runPromise(
      getAgentChatSessionEffect({ id: parent.id, orgId: "org_live", env })
    );
    expect(reloadedParent?.activity.some((row) => row.title === "Started child thread")).toBe(true);

    await expect(
      Effect.runPromise(
        delegateAgentChatSessionEffect({
          sessionId: child.id,
          orgId: "org_live",
          actor: "ops@example.com",
          actorUserId: "user_ops",
          isAdmin: false,
          env,
        })
      )
    ).rejects.toThrow(/cannot start another child/);
    expect(reloadedParent?.activity.some((row) => row.detail.includes(child.id))).toBe(true);

    const otherOrg = await Effect.runPromise(
      getAgentChatSessionEffect({
        id: child.id,
        orgId: "org_other",
        env: { ...env, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      })
    );
    expect(otherOrg).toBeNull();
  });

  it("refuses a child thread when the parent has no repository", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = createAgentChatSession({
      title: "Unbound parent",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local model",
      modelId: "qwen2.5:0.5b",
      createdByUserId: "user_ops",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, parent),
          result: parent,
        }),
      })
    );
    await expect(
      Effect.runPromise(
        delegateAgentChatSessionEffect({
          sessionId: parent.id,
          orgId: "org_live",
          actor: "ops@example.com",
          actorUserId: "user_ops",
          isAdmin: false,
          env,
        })
      )
    ).rejects.toThrow(/parent that has a repository/);
  });

  it("refuses an unbound child send that names a repository", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const child = createAgentChatSession({
      title: "Unbound child",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
      parentSessionId: "acs_parent_unbound",
      createdByUserId: "user_ops",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, child),
          result: child,
        }),
      })
    );
    expect(
      childRepositoryConflict({
        session: child,
        requestedFullName: "other/repo",
      })
    ).toMatch(/cannot choose a repository/);
    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Bind this child to a repository",
          sessionId: child.id,
          providerId: "cursor",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "ops@example.com",
          repository: { fullName: "other/repo", ref: "main" },
          env,
        })
      )
    ).rejects.toThrow(/cannot choose a repository/);
  });

  it("refuses a child send that names a different repository", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = createAgentChatSession({
      title: "Bound parent",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
      repository: parentRepository,
      createdByUserId: "user_ops",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, parent),
          result: parent,
        }),
      })
    );
    const child = await Effect.runPromise(
      delegateAgentChatSessionEffect({
        sessionId: parent.id,
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );

    expect(
      childRepositoryConflict({
        session: child,
        requestedFullName: "other/repo",
      })
    ).toMatch(/cannot choose a different repository/);

    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Continue on another repo",
          sessionId: child.id,
          providerId: "cursor",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "ops@example.com",
          repository: { fullName: "other/repo", ref: "main" },
          env,
        })
      )
    ).rejects.toThrow(/cannot choose a different repository/);
  });

  it("journals a child approval on the child, surfaces it on the parent, and seals the parent id", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = createAgentChatSession({
      title: "Parent approvals",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
      repository: parentRepository,
      createdByUserId: "user_ops",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, parent),
          result: parent,
        }),
      })
    );
    const child = await Effect.runPromise(
      delegateAgentChatSessionEffect({
        sessionId: parent.id,
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );

    const parked = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const current = sessions.find((session) => session.id === child.id);
          if (!current) throw new Error("child missing");
          const next = {
            ...current,
            status: "waiting_approval" as const,
            pendingPermission: {
              id: "perm_child_1",
              prompt: "Write src/app.ts",
              createdAt: "2026-12-19T12:00:00.000Z",
              argumentDigest: "sha256:child",
              wormEntryId: null,
              argumentsJson: null,
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    await Effect.runPromise(
      surfaceChildApprovalOnParentEffect({
        orgId: "org_live",
        child: parked,
        kind: "parked",
        permissionId: "perm_child_1",
        env,
      })
    );

    const parentAfterPark = await Effect.runPromise(
      getAgentChatSessionEffect({ id: parent.id, orgId: "org_live", env })
    );
    expect(
      parentAfterPark?.activity.some(
        (row) =>
          row.title === "Child waiting for approval" &&
          row.detail.includes(`parent=${parent.id}`) &&
          row.detail.includes(`child=${child.id}`)
      )
    ).toBe(true);

    const decided = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: "perm_child_1",
        decision: "reject-once",
        orgId: "org_live",
        actor: "ops@example.com",
        env,
      })
    );
    expect(decided.id).toBe(child.id);
    expect(decided.pendingPermission).toBeNull();
    expect(decided.lastPermissionDecision?.decision).toBe("reject-once");

    const parentAfterDecide = await Effect.runPromise(
      getAgentChatSessionEffect({ id: parent.id, orgId: "org_live", env })
    );
    expect(
      parentAfterDecide?.activity.some(
        (row) =>
          row.title === "Child approval decided" &&
          row.detail.includes(`parent=${parent.id}`) &&
          row.detail.includes("decision=reject-once")
      )
    ).toBe(true);

    const deadline = Date.now() + 1000;
    let decisionRow: Awaited<ReturnType<typeof loadAudit>>[number] | undefined;
    while (Date.now() < deadline) {
      const audit = await loadAudit(env);
      decisionRow = audit.find((row) => row.action === "agent_chat.permission_decided");
      if (decisionRow) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(decisionRow?.outcome).toContain(`parent=${parent.id}`);
    expect(decisionRow?.outcome).toContain(`child=${child.id}`);
    expect(decisionRow?.hash).toBeTruthy();
  });

  it("does not describe Copy for another agent as delegation", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = createAgentChatSession({
      title: "Copy source",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
      createdByUserId: "user_ops",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, parent),
          result: parent,
        }),
      })
    );
    const copied = await Effect.runPromise(
      forkAgentChatSessionEffect({
        sessionId: parent.id,
        orgId: "org_live",
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        handoff: true,
        env,
      })
    );
    expect(copied.parentSessionId).toBeNull();
    expect(copied.handoffFromSessionId).toBe(parent.id);
    expect(copied.activity.some((row) => /delegat/i.test(row.title + row.detail))).toBe(false);
    expect(copied.activity.some((row) => row.title === "Copied for another agent")).toBe(true);
  });

  it("inherits repository identity without copying the parent leaf", () => {
    const inherited = inheritAgentChatRepositoryBinding(parentRepository);
    expect(inherited?.fullName).toBe("acme/widgets");
    expect(inherited?.repositoryId).toBe("repo_abc123");
    expect(inherited?.headSha).toBeNull();
    expect(inherited?.materialization).toBeNull();
  });
});
