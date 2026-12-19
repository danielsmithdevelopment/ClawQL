import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  anchorGitCheckpointRef,
  applyGitBeforeRef,
  captureGitBeforeState,
  clawqlCheckpointRefName,
  deleteGitCheckpointRef,
  diffAgainstGitRef,
  isLinkedGitWorktree,
  listGitUntrackedPaths,
  workspaceHasGitDir,
} from "./agent-chat-git-checkpoint";

const execFileAsync = promisify(execFile);

async function initRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "clawql-git-diff-"));
  await execFileAsync("git", ["init"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: root });
  await writeFile(join(root, "tracked.txt"), "v1\n", "utf8");
  await execFileAsync("git", ["add", "tracked.txt"], { cwd: root });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: root });
  return root;
}

describe("git-backed Changes + porcelain remove", () => {
  it("diffs tracked edits and untracked additions against beforeGitRef", async () => {
    const root = await initRepo();
    const before = await captureGitBeforeState(root);
    expect(before?.beforeGitRef).toMatch(/^[0-9a-f]{40}$/i);
    expect(before?.beforeUntrackedPaths).toEqual([]);

    await writeFile(join(root, "tracked.txt"), "v2\n", "utf8");
    await writeFile(join(root, "new.txt"), "fresh\n", "utf8");
    await mkdir(join(root, "apps"), { recursive: true });
    // Many files — beyond the old 40-change walk cap.
    for (let i = 0; i < 60; i += 1) {
      await writeFile(join(root, "apps", `f${i}.ts`), `export const n = ${i};\n`, "utf8");
    }

    const diff = await diffAgainstGitRef(root, before!.beforeGitRef, { authoredBy: "agent" });
    expect(diff.truncated).toBe(false);
    expect(diff.changes.length).toBeGreaterThan(40);
    expect(diff.changes.some((c) => c.path === "tracked.txt" && c.status === "changed")).toBe(true);
    expect(diff.changes.some((c) => c.path === "new.txt" && c.status === "added")).toBe(true);
    expect(diff.changes.filter((c) => c.path.startsWith("apps/")).length).toBe(60);
  });

  it("anchors stash-create objects so gc cannot prune them", async () => {
    const root = await initRepo();
    await writeFile(join(root, "tracked.txt"), "dirty\n", "utf8");
    const before = await captureGitBeforeState(root);
    expect(before?.beforeGitRef).toMatch(/^[0-9a-f]{40}$/i);
    const ckptId = "ckpt_aabbccddeeff";
    const ref = await anchorGitCheckpointRef(root, ckptId, before!.beforeGitRef);
    expect(ref).toBe(clawqlCheckpointRefName(ckptId));
    const { stdout: pointed } = await execFileAsync("git", ["rev-parse", ref], { cwd: root });
    expect(pointed.trim()).toBe(before!.beforeGitRef);

    // Without the anchor, pruneExpire=now would drop the dangling stash object.
    await execFileAsync("git", ["-c", "gc.pruneExpire=now", "gc", "--prune=now"], {
      cwd: root,
    });
    const { stdout: still } = await execFileAsync("git", ["cat-file", "-t", before!.beforeGitRef], {
      cwd: root,
    });
    expect(still.trim()).toBe("commit");

    await deleteGitCheckpointRef(root, ckptId);
    await expect(
      execFileAsync("git", ["rev-parse", "--verify", ref], { cwd: root })
    ).rejects.toBeTruthy();
  });

  it("keeps checkpoint anchors per-worktree so sibling sessions cannot delete them", async () => {
    const root = await initRepo();
    const head = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" })
    ).stdout.trim();
    const wt1 = join(root, "session-a");
    const wt2 = join(root, "session-b");
    await execFileAsync("git", ["worktree", "add", "--detach", wt1, head], { cwd: root });
    await execFileAsync("git", ["worktree", "add", "--detach", wt2, head], { cwd: root });

    expect(await workspaceHasGitDir(wt1)).toBe(true);
    expect(await isLinkedGitWorktree(wt1)).toBe(true);
    expect(await isLinkedGitWorktree(wt2)).toBe(true);

    const before1 = await captureGitBeforeState(wt1);
    expect(before1?.beforeGitRef).toBeTruthy();
    const ckptA = "ckpt_aaaaaaaaaaaa";
    const ckptB = "ckpt_bbbbbbbbbbbb";
    const refA = await anchorGitCheckpointRef(wt1, ckptA, before1!.beforeGitRef);
    expect(refA).toBe(clawqlCheckpointRefName(ckptA, { worktreeLocal: true }));

    const before2 = await captureGitBeforeState(wt2);
    const refB = await anchorGitCheckpointRef(wt2, ckptB, before2!.beforeGitRef);
    expect(refB).toBe(clawqlCheckpointRefName(ckptB, { worktreeLocal: true }));

    // Sibling worktree must not see (or be able to delete) the other session's anchor.
    await expect(
      execFileAsync("git", ["rev-parse", "--verify", refA], { cwd: wt2 })
    ).rejects.toBeTruthy();
    await deleteGitCheckpointRef(wt2, ckptA);
    const { stdout: stillA } = await execFileAsync("git", ["rev-parse", refA], { cwd: wt1 });
    expect(stillA.trim()).toBe(before1!.beforeGitRef);

    const { stdout: stillB } = await execFileAsync("git", ["rev-parse", refB], { cwd: wt2 });
    expect(stillB.trim()).toBe(before2!.beforeGitRef);
  });

  it("removes only turn-introduced untracked via porcelain delta", async () => {
    const root = await initRepo();
    await writeFile(join(root, "pre-existing.txt"), "keep\n", "utf8");
    const before = await captureGitBeforeState(root);
    expect(before?.beforeUntrackedPaths).toContain("pre-existing.txt");

    await writeFile(join(root, "tracked.txt"), "dirty\n", "utf8");
    await writeFile(join(root, "turn-added.txt"), "drop me\n", "utf8");

    const applied = await applyGitBeforeRef(root, before!.beforeGitRef, {
      beforeUntrackedPaths: before!.beforeUntrackedPaths,
    });
    expect(applied.removedViaPorcelain).toBe(true);
    expect(applied.removed).toBe(1);

    const left = await listGitUntrackedPaths(root);
    expect(left).toContain("pre-existing.txt");
    expect(left).not.toContain("turn-added.txt");

    const tracked = await import("node:fs/promises").then((fs) =>
      fs.readFile(join(root, "tracked.txt"), "utf8")
    );
    expect(tracked).toBe("v1\n");
  });

  it("restores from the anchored ref after git gc --prune=now (ACK-02)", async () => {
    const root = await initRepo();
    await writeFile(join(root, "tracked.txt"), "dirty\n", "utf8");
    const before = await captureGitBeforeState(root);
    const ckptId = "ckpt_aabbccddee02";
    await anchorGitCheckpointRef(root, ckptId, before!.beforeGitRef);
    await writeFile(join(root, "tracked.txt"), "after-turn\n", "utf8");
    await execFileAsync("git", ["-c", "gc.pruneExpire=now", "gc", "--prune=now"], { cwd: root });
    const { stdout: still } = await execFileAsync("git", ["cat-file", "-t", before!.beforeGitRef], {
      cwd: root,
    });
    expect(still.trim()).toBe("commit");
    await applyGitBeforeRef(root, before!.beforeGitRef, {
      beforeUntrackedPaths: before!.beforeUntrackedPaths,
    });
    const tracked = await import("node:fs/promises").then((fs) =>
      fs.readFile(join(root, "tracked.txt"), "utf8")
    );
    expect(tracked).toBe("dirty\n");
  });
});
