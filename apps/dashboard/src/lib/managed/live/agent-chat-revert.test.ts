import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  breakAuditLog,
  readAuditLogText,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  markAgentChatCheckpointsUnrevertibleEffect,
  persistAgentChatCheckpointEffect,
} from "./agent-chat-checkpoints";
import { captureGitBeforeState, diffTurnWorkspace } from "./agent-chat-git-checkpoint";
import {
  removablePathsFromCheckpointChanges,
  revertAgentChatTurnEffect,
} from "./agent-chat-revert";
import { serializeWorkspaceSnapshot, snapshotWorkspace } from "./agent-chat-workspace";
import { loadManagedAuditChainRecordsEffect } from "./audit-chain";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

function gitInitCommit(cwd: string): void {
  execFileSync("git", ["init"], { cwd, stdio: "ignore" });
  execFileSync("git", ["-c", "user.email=t@test", "-c", "user.name=t", "add", "-A"], {
    cwd,
    stdio: "ignore",
  });
  execFileSync("git", ["-c", "user.email=t@test", "-c", "user.name=t", "commit", "-m", "seed"], {
    cwd,
    stdio: "ignore",
  });
}

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-revert-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
  };
}

describe("Agent Chat turn revert (C3)", () => {
  it("restores text files, removes only recorded additions, and seals activity", async () => {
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

    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "keep.txt"), "before\n", "utf8");
    const before = await snapshotWorkspace(workspace);

    await writeFile(join(workspace, "keep.txt"), "after\n", "utf8");
    await writeFile(join(workspace, "orphan.txt"), "new\n", "utf8");
    // Untouched file that must survive even if a naive live∖before delete ran.
    await writeFile(join(workspace, "untouched.txt"), "still here\n", "utf8");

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

    expect(removablePathsFromCheckpointChanges(checkpoint.changes).has("orphan.txt")).toBe(true);
    expect(removablePathsFromCheckpointChanges(checkpoint.changes).has("untouched.txt")).toBe(
      false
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
    expect(await readFile(join(workspace, "untouched.txt"), "utf8")).toBe("still here\n");
    expect(reverted.activity.some((row) => row.title === "Reverted text changes")).toBe(true);
    expect(reverted.activity.some((row) => row.wormEntryId)).toBe(true);
    const chainRaw = await readAuditLogText({
      path: join(home, "Dashboard", "audit-chain.jsonl"),
      orgId,
      env,
    });
    expect(chainRaw).toContain('"cryptoVersion":"v1"');
    const decryptedChain = await Effect.runPromise(
      loadManagedAuditChainRecordsEffect({ orgId, env })
    );
    const revertEntries = decryptedChain.filter(
      (row) => row.action === "agent_chat.revert_turn"
    );
    expect(revertEntries.length).toBe(2);
    expect(revertEntries[0]?.outcome).toMatch(/sealing before workspace restore/);
    expect(revertEntries[1]?.outcome).toMatch(/restored|removed/);
    expect(reverted.messages.some((row) => row.text === "done")).toBe(false);
    expect(reverted.messages.some((row) => row.text === "add a file")).toBe(true);
    expect(reverted.checkpointRef).toBeNull();
  });

  it("refuses revert when the change list was truncated at the 40-change cap", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Changes truncated",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "many adds");
    const tipMessage = session.messages[session.messages.length - 1]!;
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "a.txt"), "a\n", "utf8");
    const before = await snapshotWorkspace(workspace);

    const checkpoint = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: session.id,
        messageId: tipMessage.id,
        changes: [
          {
            path: "orphan.txt",
            status: "added",
            diff: "+x",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
        beforeFiles: serializeWorkspaceSnapshot(before),
        changesTruncated: true,
      })
    );
    session = {
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "cap", {
        checkpointRef: checkpoint.id,
      }),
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

    await expect(
      Effect.runPromise(
        revertAgentChatTurnEffect({
          orgId,
          actor: "dana@example.test",
          sessionId: session.id,
          checkpointRef: checkpoint.id,
          env,
        })
      )
    ).rejects.toThrow(/40-change cap/);
    expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("a\n");
  });

  it("refuses revert when the before-snapshot was truncated at the file cap", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Truncated",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "edit");
    const tipMessage = session.messages[session.messages.length - 1]!;
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "a.txt"), "a\n", "utf8");
    const before = await snapshotWorkspace(workspace);

    const checkpoint = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: session.id,
        messageId: tipMessage.id,
        changes: [],
        beforeFiles: serializeWorkspaceSnapshot(before),
        beforeFilesTruncated: true,
      })
    );
    session = {
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "cap", {
        checkpointRef: checkpoint.id,
      }),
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

    await expect(
      Effect.runPromise(
        revertAgentChatTurnEffect({
          orgId,
          actor: "dana@example.test",
          sessionId: session.id,
          checkpointRef: checkpoint.id,
          env,
        })
      )
    ).rejects.toThrow(/200-file cap/);
    expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("a\n");
  });

  it("degrades when outcome seal fails after restore — journal still syncs", async () => {
    const home = await tempHome();
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_REVERT_FAIL_OUTCOME_SEAL: "1",
    };
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Outcome seal fail",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "edit");
    session = appendAgentChatMessage(session, "agent", "done");
    const tipMessage = session.messages[session.messages.length - 1]!;
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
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
            diff: "-before\n+after",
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
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "2", {
        checkpointRef: checkpoint.id,
      }),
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
    expect(reverted.messages.some((row) => row.text === "done")).toBe(false);
    expect(reverted.checkpointRef).toBeNull();
    const row = reverted.activity.find((item) => item.title.startsWith("Reverted text changes"));
    expect(row?.title).toBe("Reverted text changes (seal failed)");
    expect(row?.wormEntryId).toBeNull();
    expect(row?.detail).toMatch(/Outcome audit seal failed/);
  });

  it("refuses revert when the audit chain cannot seal (workspace unchanged)", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "No seal",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "x");
    const tipMessage = session.messages[session.messages.length - 1]!;
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "keep.txt"), "before\n", "utf8");
    const before = await snapshotWorkspace(workspace);
    await writeFile(join(workspace, "keep.txt"), "after\n", "utf8");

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
            diff: "-before\n+after",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
        beforeFiles: serializeWorkspaceSnapshot(before),
      })
    );
    session = {
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "1", {
        checkpointRef: checkpoint.id,
      }),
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

    // Every write to the durable chain fails — seal must refuse.
    await breakAuditLog({ path: join(home, "Dashboard", "audit-chain.jsonl"), orgId, env });

    await expect(
      Effect.runPromise(
        revertAgentChatTurnEffect({
          orgId,
          actor: "dana@example.test",
          sessionId: session.id,
          checkpointRef: checkpoint.id,
          env,
        })
      )
    ).rejects.toThrow(/could not seal audit record/);
    expect(await readFile(join(workspace, "keep.txt"), "utf8")).toBe("after\n");
  });

  it("git path: restores tracked files via beforeGitRef even when the file walk was truncated", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Git revert",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "edit many");
    session = appendAgentChatMessage(session, "agent", "done");
    const tipMessage = session.messages[session.messages.length - 1]!;

    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    // Seed enough tracked files that a 200-file walk would be incomplete if we relied on it alone.
    for (let i = 0; i < 12; i += 1) {
      await writeFile(join(workspace, `seed${String(i).padStart(3, "0")}.txt`), `s${i}\n`, "utf8");
    }
    await writeFile(join(workspace, "keep.txt"), "before\n", "utf8");
    gitInitCommit(workspace);

    const beforeGitRef = (await captureGitBeforeState(workspace))?.beforeGitRef ?? null;
    expect(beforeGitRef).toMatch(/^[0-9a-f]{40}$/i);

    await writeFile(join(workspace, "keep.txt"), "after\n", "utf8");
    await writeFile(join(workspace, "seed000.txt"), "mutated\n", "utf8");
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
            diff: "-before\n+after",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
          {
            path: "seed000.txt",
            status: "changed",
            diff: "-s0\n+mutated",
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
        // Truncated walk would refuse without beforeGitRef — prove the git path wins.
        beforeFiles: serializeWorkspaceSnapshot(await snapshotWorkspace(workspace)),
        beforeFilesTruncated: true,
        beforeGitRef,
      })
    );

    session = {
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "3", {
        checkpointRef: checkpoint.id,
      }),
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
    expect(await readFile(join(workspace, "seed000.txt"), "utf8")).toBe("s0\n");
    await expect(readFile(join(workspace, "orphan.txt"), "utf8")).rejects.toThrow();
    expect(reverted.activity.some((row) => row.title === "Reverted tracked files (git)")).toBe(
      true
    );
    expect(
      reverted.activity.some((row) => row.detail?.includes("git restore covered tracked"))
    ).toBe(true);
    expect(reverted.messages.some((row) => row.text === "done")).toBe(false);
    expect(reverted.checkpointRef).toBeNull();
  });

  it("does not delete untouched files when an early path is removed mid-window", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Window shift",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "delete early");
    const tipMessage = session.messages[session.messages.length - 1]!;
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    for (let i = 0; i < 8; i += 1) {
      await writeFile(join(workspace, `f${String(i).padStart(3, "0")}.txt`), `v${i}\n`, "utf8");
    }
    const before = await snapshotWorkspace(workspace);
    await unlink(join(workspace, "f000.txt"));
    await writeFile(join(workspace, "added.txt"), "new\n", "utf8");

    const checkpoint = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: session.id,
        messageId: tipMessage.id,
        changes: [
          {
            path: "f000.txt",
            status: "removed",
            diff: "-v0",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
          {
            path: "added.txt",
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
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "2", {
        checkpointRef: checkpoint.id,
      }),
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

    await Effect.runPromise(
      revertAgentChatTurnEffect({
        orgId,
        actor: "dana@example.test",
        sessionId: session.id,
        checkpointRef: checkpoint.id,
        env,
      })
    );

    await expect(access(join(workspace, "added.txt"))).rejects.toThrow();
    for (let i = 0; i < 8; i += 1) {
      const name = `f${String(i).padStart(3, "0")}.txt`;
      expect(await readFile(join(workspace, name), "utf8")).toBe(`v${i}\n`);
    }
  });

  it("refuses revert when the checkpoint is marked unrevertible (ACK-10)", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Unrevertible",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "edit");
    const tipMessage = session.messages[session.messages.length - 1]!;
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "keep.txt"), "before\n", "utf8");
    const beforeSnap = await snapshotWorkspace(workspace);
    await writeFile(join(workspace, "keep.txt"), "after\n", "utf8");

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
            diff: "-before\n+after",
            kind: "text",
            renamedFrom: null,
            authoredBy: "agent",
          },
        ],
        beforeFiles: serializeWorkspaceSnapshot(beforeSnap),
      })
    );
    await Effect.runPromise(
      markAgentChatCheckpointsUnrevertibleEffect({
        orgId,
        env,
        sessionId: session.id,
        reason: "worktree teardown; checkpoint anchors removed",
        checkpointIds: [checkpoint.id],
      })
    );

    session = {
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "1", {
        checkpointRef: checkpoint.id,
      }),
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

    await expect(
      Effect.runPromise(
        revertAgentChatTurnEffect({
          orgId,
          actor: "dana@example.test",
          sessionId: session.id,
          checkpointRef: checkpoint.id,
          env,
        })
      )
    ).rejects.toThrow(/no longer revertible/);
    expect(await readFile(join(workspace, "keep.txt"), "utf8")).toBe("after\n");
  });

  it("reverts agent-created paths that git would otherwise quote", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_live";
    let session = createAgentChatSession({
      title: "Quoted paths",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local",
      modelId: "qwen",
    });
    session = appendAgentChatMessage(session, "operator", "add files");
    session = appendAgentChatMessage(session, "agent", "done");
    const tipMessage = session.messages[session.messages.length - 1]!;

    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "keep.txt"), "before\n", "utf8");
    gitInitCommit(workspace);
    execFileSync("git", ["config", "core.quotePath", "true"], { cwd: workspace, stdio: "ignore" });

    const before = await captureGitBeforeState(workspace);
    expect(before?.beforeGitRef).toMatch(/^[0-9a-f]{40}$/i);
    const beforeSnap = await snapshotWorkspace(workspace);

    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(workspace, "src", "café.ts"), "export const n = 1;\n", "utf8");
    await writeFile(join(workspace, "src", "has space.ts"), "export const n = 2;\n", "utf8");
    const afterSnap = await snapshotWorkspace(workspace);
    const diff = await diffTurnWorkspace({
      workspace,
      before: beforeSnap,
      after: afterSnap,
      beforeGitRef: before!.beforeGitRef,
      beforeUntrackedPaths: before!.beforeUntrackedPaths,
      beforeUntrackedHashes: before!.beforeUntrackedHashes,
    });
    expect(diff.changes.map((row) => row.path).sort()).toEqual(["src/café.ts", "src/has space.ts"]);

    const checkpoint = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: session.id,
        messageId: tipMessage.id,
        changes: diff.changes,
        beforeFiles: serializeWorkspaceSnapshot(beforeSnap),
        beforeGitRef: before!.beforeGitRef,
        beforeUntrackedPaths: before!.beforeUntrackedPaths,
      })
    );

    session = {
      ...appendAgentChatActivity(session, "status", "Turn checkpoint", "2", {
        checkpointRef: checkpoint.id,
      }),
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

    await Effect.runPromise(
      revertAgentChatTurnEffect({
        orgId,
        actor: "dana@example.test",
        sessionId: session.id,
        checkpointRef: checkpoint.id,
        env,
      })
    );

    await expect(readFile(join(workspace, "src", "café.ts"), "utf8")).rejects.toThrow();
    await expect(readFile(join(workspace, "src", "has space.ts"), "utf8")).rejects.toThrow();
    expect(await readFile(join(workspace, "keep.txt"), "utf8")).toBe("before\n");
  });
});
