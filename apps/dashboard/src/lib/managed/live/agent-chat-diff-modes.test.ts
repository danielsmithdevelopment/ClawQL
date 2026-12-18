import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { attachTurnCheckpointEffect } from "./agent-chat-turn";
import { listAgentChatDiffEffect, persistAgentChatTipSnapshotEffect } from "./agent-chat-diff-modes";
import { snapshotWorkspace } from "./agent-chat-workspace";
import { createAgentChatSession, mutateAgentChatJournalEffect } from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-diff-modes-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
  };
}

describe("agent chat diff modes (Track C2)", () => {
  it("serves turn, branch, and unstaged scopes without reload", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    let session = createAgentChatSession({
      title: "Diff modes",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "tiny",
    });
    session = { ...session, workspaceLabel: `agent-workspaces/${session.id}` };

    const workspace = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "agent.txt"), "from agent\n", "utf8");
    const after = await snapshotWorkspace(workspace);

    const saved = await Effect.runPromise(
      attachTurnCheckpointEffect({
        orgId: "org_live",
        env,
        session,
        changes: [
          {
            path: "agent.txt",
            status: "added",
            diff: "--- before\n+++ after\n+from agent",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
        afterSnapshot: after,
      })
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: [...sessions.filter((row) => row.id !== saved.id), saved],
          result: saved,
        }),
      })
    );

    await writeFile(join(workspace, "person.txt"), "typed by person\n", "utf8");

    const turn = await Effect.runPromise(
      listAgentChatDiffEffect({
        orgId: "org_live",
        env,
        sessionId: saved.id,
        scope: "turn",
      })
    );
    expect(turn.changes.map((row) => row.path)).toEqual(["agent.txt"]);

    const branch = await Effect.runPromise(
      listAgentChatDiffEffect({
        orgId: "org_live",
        env,
        sessionId: saved.id,
        scope: "branch",
      })
    );
    expect(branch.changes.map((row) => row.path).sort()).toEqual(["agent.txt", "person.txt"]);

    const unstaged = await Effect.runPromise(
      listAgentChatDiffEffect({
        orgId: "org_live",
        env,
        sessionId: saved.id,
        scope: "unstaged",
        personOnly: true,
      })
    );
    expect(unstaged.changes).toHaveLength(1);
    expect(unstaged.changes[0]?.path).toBe("person.txt");
    expect(unstaged.changes[0]?.authoredBy).toBe("person");
  });

  it("persists tip snapshots for unstaged comparison", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const workspace = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", "acs_tip");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "a.txt"), "a\n", "utf8");
    const snap = await snapshotWorkspace(workspace);
    await Effect.runPromise(
      persistAgentChatTipSnapshotEffect({
        orgId: "org_live",
        env,
        sessionId: "acs_tip",
        snapshot: snap,
      })
    );
    expect(snap.get("a.txt")?.text).toBe("a\n");
  });
});
