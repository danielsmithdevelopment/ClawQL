import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { deleteAgentChatSessionEffect } from "./agent-chat-session-lifecycle";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-teardown-honesty-"));
}

describe("soft-delete worktree teardown honesty", () => {
  it("records teardownNote when worktree remove fails (does not soft-succeed silently)", async () => {
    const home = await tempHome();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_live";
    const repositoryId = "repo_abcdef012345";
    const actorUserId = "user_ops";

    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => {
          const next = createAgentChatSession({
            title: "Leaf",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: actorUserId,
            repository: {
              owner: "acme",
              name: "widgets",
              fullName: "acme/widgets",
              ref: "main",
              cloneUrl: "https://github.com/acme/widgets.git",
              headSha: "abc123",
              provisionedAt: new Date().toISOString(),
              repositoryId,
              materialization: "worktree",
              baseHeadSha: "abc123",
            },
          });
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    // Linked-worktree marker (.git as file) so teardown attempts remove, but the
    // base is not a git repo — `git worktree remove` fails.
    const workspace = join(home, "orgs", orgId, "Dashboard", "agent-workspaces", created.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, ".git"), "gitdir: /nonexistent/gitdir\n", "utf8");
    await mkdir(join(home, "orgs", orgId, "Dashboard", "repo-bases", repositoryId), {
      recursive: true,
    });

    const deleted = await Effect.runPromise(
      deleteAgentChatSessionEffect({
        sessionId: created.id,
        orgId,
        actor: "ops@example.com",
        actorUserId,
        isAdmin: false,
        env,
      })
    );

    expect(deleted.deletedAt).toBeTruthy();
    expect(deleted.repository?.teardownNote).toMatch(/worktree teardown failed/);
    expect(
      deleted.activity.some(
        (row) =>
          row.title === "Worktree teardown failed" &&
          row.detail.includes("leaf and checkpoint anchors may remain")
      )
    ).toBe(true);

    // Soft-delete still hides the row from default get; includeDeleted path is N/A —
    // re-read via mutate to confirm the note persisted.
    const persisted = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => {
          const row = sessions.find((s) => s.id === created.id);
          if (!row) throw new Error("missing");
          return { sessions, result: row };
        },
      })
    );
    expect(persisted.repository?.teardownNote).toMatch(/worktree teardown failed/);
    expect(
      await Effect.runPromise(getAgentChatSessionEffect({ id: created.id, orgId, env }))
    ).toBeNull();
  });
});
