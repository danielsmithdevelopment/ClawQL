import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { persistAgentChatCheckpointEffect } from "./agent-chat-checkpoints";
import { revertAgentChatTurnEffect } from "./agent-chat-revert";
import {
  serializeWorkspaceSnapshot,
  snapshotWorkspace,
} from "./agent-chat-workspace";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-revert-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
  };
}

describe("Agent Chat turn revert (C3)", () => {
  it("restores text files, removes orphans, and records a revert activity", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Revert me",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "add a file");
    session = appendAgentChatMessage(session, "agent", "done");
    const tipMessage = session.messages[session.messages.length - 1]!;

    const workspace = join(
      home,
      "orgs",
      orgId,
      "Dashboard",
      "agent-workspaces",
      session.id
    );
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "keep.txt"), "before\n", "utf8");
    const before = await snapshotWorkspace(workspace);

    await writeFile(join(workspace, "keep.txt"), "after\n", "utf8");
    await writeFile(join(workspace, "orphan.txt"), "new\n", "utf8");

    const checkpoint = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: session.id,
        messageId: tipMessage.id,
        changes: [
          {
            path: "keep.txt",
            status: "changed",
            diff: "--- before\n+++ after\n-before\n+after",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
          {
            path: "orphan.txt",
            status: "added",
            diff: "+new",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
        beforeFiles: serializeWorkspaceSnapshot(before),
      })
    );

    session = {
      ...appendAgentChatActivity(
        session,
        "status",
        "Turn checkpoint",
        "2 file changes this turn.",
        { checkpointRef: checkpoint.id }
      ),
      checkpointRef: checkpoint.id,
      status: "idle",
    };

    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: true,
        }),
      })
    );

    const reverted = await Effect.runPromise(
      revertAgentChatTurnEffect({
        orgId,
        actor: "dana@example.test",
        sessionId: session.id,
        checkpointRef: checkpoint.id,
        env,
      })
    );

    expect(await readFile(join(workspace, "keep.txt"), "utf8")).toBe("before\n");
    await expect(readFile(join(workspace, "orphan.txt"), "utf8")).rejects.toThrow();
    expect(reverted.activity.some((row) => row.title === "Reverted turn")).toBe(true);
    expect(reverted.activity.some((row) => row.wormEntryId)).toBe(true);
    expect(reverted.messages.some((row) => row.text === "done")).toBe(false);
    expect(reverted.messages.some((row) => row.text === "add a file")).toBe(true);
    expect(reverted.checkpointRef).toBeNull();
  });
});
