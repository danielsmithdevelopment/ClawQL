import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

import { attachTurnCheckpointEffect } from "./agent-chat-turn";
import {
  listAgentChatDiffEffect,
  persistAgentChatTipSnapshotEffect,
} from "./agent-chat-diff-modes";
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

  it("serves git branch and unstaged scopes past the walk cap", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    let session = createAgentChatSession({
      title: "Git diff modes",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "tiny",
    });
    session = { ...session, workspaceLabel: `agent-workspaces/${session.id}` };
    const workspace = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await execFileAsync("git", ["init"], { cwd: workspace });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: workspace });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: workspace });
    await writeFile(join(workspace, "tracked.txt"), "v1\n", "utf8");
    await execFileAsync("git", ["add", "tracked.txt"], { cwd: workspace });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: workspace });
    await execFileAsync("git", ["checkout", "-b", "feature"], { cwd: workspace });
    for (let i = 0; i < 45; i += 1) {
      await writeFile(join(workspace, `f${i}.txt`), `n${i}\n`, "utf8");
    }
    await execFileAsync("git", ["add", "."], { cwd: workspace });
    await execFileAsync("git", ["commit", "-m", "many"], { cwd: workspace });
    await writeFile(join(workspace, "person.txt"), "typed\n", "utf8");

    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: [...sessions.filter((row) => row.id !== session.id), session],
          result: session,
        }),
      })
    );

    const branch = await Effect.runPromise(
      listAgentChatDiffEffect({
        orgId: "org_live",
        env,
        sessionId: session.id,
        scope: "branch",
      })
    );
    expect(branch.changes.length).toBeGreaterThan(40);
    expect(branch.truncated).toBe(false);

    const unstaged = await Effect.runPromise(
      listAgentChatDiffEffect({
        orgId: "org_live",
        env,
        sessionId: session.id,
        scope: "unstaged",
        personOnly: true,
      })
    );
    expect(unstaged.changes.some((row) => row.path === "person.txt")).toBe(true);
  });

  it("records a walk fallback and snapshot truncation when git diff fails", async () => {
    const home = await tempHome();
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_GIT_BIN: "/bin/false",
    };
    let session = createAgentChatSession({
      title: "Git fallback",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "tiny",
    });
    session = { ...session, workspaceLabel: `agent-workspaces/${session.id}` };
    const workspace = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await execFileAsync("git", ["init"], { cwd: workspace });
    for (let i = 0; i < 210; i += 1) {
      await writeFile(join(workspace, `f${i}.txt`), `n${i}\n`, "utf8");
    }
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: [...sessions.filter((row) => row.id !== session.id), session],
          result: session,
        }),
      })
    );

    const unstaged = await Effect.runPromise(
      listAgentChatDiffEffect({
        orgId: "org_live",
        env,
        sessionId: session.id,
        scope: "unstaged",
      })
    );
    expect(unstaged.fallbackNote).toMatch(/Git diff failed/);
    expect(unstaged.truncated).toBe(true);

    const branch = await Effect.runPromise(
      listAgentChatDiffEffect({
        orgId: "org_live",
        env,
        sessionId: session.id,
        scope: "branch",
      })
    );
    expect(branch.fallbackNote).toMatch(/Git diff failed/);
    expect(branch.truncated).toBe(true);
  });
});
