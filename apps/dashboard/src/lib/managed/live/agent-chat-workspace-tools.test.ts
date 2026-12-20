import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { loadManagedAuditChainRecordsEffect } from "./audit-chain";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";
import {
  listAgentChatWorkspaceFiles,
  normalizePreviewUrl,
  readAgentChatWorkspaceFile,
  resolveWorkspaceRelativePath,
  runAgentChatWorkspaceCommand,
  writeAgentChatWorkspaceFile,
} from "./agent-chat-workspace-tools";

describe("agent chat workspace tools", () => {
  it("rejects paths that leave the workspace and preview schemes that are not http", () => {
    expect(() => resolveWorkspaceRelativePath("/tmp/ws", "../secret")).toThrow(/workspace/);
    expect(() => normalizePreviewUrl("javascript:alert(1)")).toThrow(/http/);
    expect(normalizePreviewUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
  });

  it("edits a file and records the shell command exit status", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ws-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const session = createAgentChatSession({
      title: "Workspace",
      codingAgent: null,
      providerId: null,
      providerLabel: null,
      modelId: null,
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
      })
    );
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "README.md"), "before\n", "utf8");

    await writeAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: session.id,
      path: "README.md",
      content: "after\n",
      env,
    });
    const read = await readAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: session.id,
      path: "README.md",
      env,
    });
    expect(read.content).toBe("after\n");
    await expect(
      writeAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: session.id,
        path: "README.md",
        content: "x".repeat(200_001),
        env,
      })
    ).rejects.toThrow(/200000 characters/);
    expect(
      await listAgentChatWorkspaceFiles({ orgId: "org_live", sessionId: session.id, env })
    ).toContain("README.md");

    await expect(
      runAgentChatWorkspaceCommand({
        orgId: "org_live",
        sessionId: session.id,
        command: "exit 3",
        kind: "shell",
        actor: "member@example.test",
        actorUserId: "user_member",
        isAdmin: false,
        env,
      })
    ).rejects.toThrow(/admin/i);
    const untouched = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId: "org_live", env })
    );
    expect(untouched?.lastCommandResult ?? null).toBeNull();

    const failed = await runAgentChatWorkspaceCommand({
      orgId: "org_live",
      sessionId: session.id,
      command: "exit 3",
      kind: "shell",
      actor: "dana@example.test",
      actorUserId: "user_admin",
      isAdmin: true,
      env,
    });
    expect(failed.lastCommandResult?.exitCode).toBe(3);
    expect(failed.lastCommandResult?.passed).toBe(false);
    expect(failed.activity.some((row) => row.detail === "exit 3" && row.wormEntryId)).toBe(true);
    const chain = await Effect.runPromise(
      loadManagedAuditChainRecordsEffect({ orgId: "org_live", env })
    );
    expect(
      chain.some((row) => row.action === "agent_chat.shell" && row.outcome.includes("exit 3"))
    ).toBe(true);
  });
});
