import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  promptAgentChatEnvChildEffect,
  startAgentChatEnvChildEffect,
  waitAgentChatEnvChildEffect,
} from "./agent-chat-env";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-env-"));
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

async function seedParent(env: NodeJS.ProcessEnv) {
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: "org_live",
      env,
      mutate: (sessions) => {
        const next = createAgentChatSession({
          title: "Parent work",
          codingAgent: "Cursor",
          providerId: "cursor",
          providerLabel: "Cursor",
          modelId: "Agent default",
          repository: parentRepository,
          createdByUserId: "user_ops",
        });
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    })
  );
}

describe("agent chat environment operations", () => {
  it("lets an agent-scoped call start a child bound to the parent repository", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = await seedParent(env);

    const started = await Effect.runPromise(
      startAgentChatEnvChildEffect({
        orgId: "org_live",
        sessionId: parent.id,
        actor: "agent-chat:parent",
        env,
      })
    );

    expect(started.ok).toBe(true);
    expect(started.child.parentSessionId).toBe(parent.id);
    expect(started.child.repositoryFullName).toBe("acme/widgets");
    expect(started.child.repositoryId).toBe("repo_abc123");
    expect(started.child.permissionPolicy).toBe("approval-required");

    const child = await Effect.runPromise(
      getAgentChatSessionEffect({ id: started.child.id, orgId: "org_live", env })
    );
    expect(child?.parentSessionId).toBe(parent.id);
    expect(child?.repository?.fullName).toBe("acme/widgets");
    expect(child?.permissionPolicy).toBe("approval-required");

    const reloadedParent = await Effect.runPromise(
      getAgentChatSessionEffect({ id: parent.id, orgId: "org_live", env })
    );
    expect(reloadedParent?.activity.some((row) => row.title === "Started child thread")).toBe(true);
    expect(reloadedParent?.activity.some((row) => row.detail.includes(started.child.id))).toBe(
      true
    );
  });

  it("refuses a child that requests a different repository", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = await seedParent(env);
    const started = await Effect.runPromise(
      startAgentChatEnvChildEffect({
        orgId: "org_live",
        sessionId: parent.id,
        actor: "agent-chat:parent",
        env,
      })
    );

    await expect(
      Effect.runPromise(
        startAgentChatEnvChildEffect({
          orgId: "org_live",
          sessionId: started.child.id,
          actor: "agent-chat:child",
          repository: "other/repo",
          env,
        })
      )
    ).rejects.toThrow(/cannot start another child/);

    await expect(
      Effect.runPromise(
        startAgentChatEnvChildEffect({
          orgId: "org_live",
          sessionId: started.child.id,
          actor: "agent-chat:child",
          env,
        })
      )
    ).rejects.toThrow(/cannot start another child/);

    await expect(
      Effect.runPromise(
        promptAgentChatEnvChildEffect({
          orgId: "org_live",
          sessionId: parent.id,
          actor: "agent-chat:parent",
          childSessionId: started.child.id,
          prompt: "Continue on another repo",
          repository: "other/repo",
          env,
        })
      )
    ).rejects.toThrow(/cannot choose a different repository/);
  });

  it("returns waiting_approval without treating the wait as success of the child turn", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = await seedParent(env);
    const started = await Effect.runPromise(
      startAgentChatEnvChildEffect({
        orgId: "org_live",
        sessionId: parent.id,
        actor: "agent-chat:parent",
        env,
      })
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const current = sessions.find((session) => session.id === started.child.id);
          if (!current) throw new Error("child missing");
          const next = {
            ...current,
            status: "waiting_approval" as const,
            pendingPermission: {
              id: "perm_child_wait",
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

    const waited = await Effect.runPromise(
      waitAgentChatEnvChildEffect({
        orgId: "org_live",
        sessionId: parent.id,
        actor: "agent-chat:parent",
        childSessionId: started.child.id,
        timeoutMs: 500,
        env,
      })
    );
    expect(waited.timedOut).toBe(false);
    expect(waited.child.status).toBe("waiting_approval");
    expect(waited.pendingPermissionId).toBe("perm_child_wait");
    expect(waited.child.waitingApproval).toBe(true);
  });

  it("refuses a ninth child from the same parent", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const parent = await seedParent(env);
    for (let index = 0; index < 8; index += 1) {
      await Effect.runPromise(
        startAgentChatEnvChildEffect({
          orgId: "org_live",
          sessionId: parent.id,
          actor: "agent-chat:parent",
          env,
        })
      );
    }
    await expect(
      Effect.runPromise(
        startAgentChatEnvChildEffect({
          orgId: "org_live",
          sessionId: parent.id,
          actor: "agent-chat:parent",
          env,
        })
      )
    ).rejects.toThrow(/at most 8 child threads/);
  });
});
