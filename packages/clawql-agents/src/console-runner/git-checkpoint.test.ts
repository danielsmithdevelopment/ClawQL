import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ensureProjectWorktree, loadStoredWorktreeRecord } from "./customer-workspace.js";
import {
  anchorGitCheckpointRef,
  applyGitCheckpointCommit,
  captureGitCheckpointCommit,
  diffAgainstGitCheckpoint,
  diffGitBranch,
  diffGitUnstaged,
  previewGitCheckpointRewind,
  verifyGitCheckpointHash,
} from "./git-checkpoint.js";
import { SafeGitError } from "./safe-git.js";

const GIT_TEST_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
};

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_TEST_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function createWorktreeFixture(sessionId: string): Promise<{
  readonly root: string;
  readonly project: string;
  readonly worktree: string;
  readonly env: NodeJS.ProcessEnv;
}> {
  const root = await mkdtemp(join(tmpdir(), "clawql-git-ckpt-home-"));
  const project = await mkdtemp(join(tmpdir(), "clawql-git-ckpt-proj-"));
  runGit(project, ["init", "-b", "main"]);
  runGit(project, ["config", "user.email", "dev@example.com"]);
  runGit(project, ["config", "user.name", "Dev"]);
  await writeFile(join(project, ".gitignore"), "*.log\n", "utf8");
  await writeFile(join(project, "keep.txt"), "line1\nline2\n", "utf8");
  await writeFile(join(project, "remove-me.txt"), "to be deleted\n", "utf8");
  runGit(project, ["add", "-A"]);
  runGit(project, ["commit", "-m", "seed"]);
  const env = { ...GIT_TEST_ENV, CLAWQL_HOME: root };
  const worktree = ensureProjectWorktree({
    projectFolder: project,
    sessionId,
    env,
  });
  return { root, project, worktree, env };
}

describe("runner git-checkpoint on safe-git (T42 PR 2)", () => {
  it("preserves untracked file contents across overwrite and delete without touching real .git/index or .gitignore", async () => {
    const { worktree, env } = await createWorktreeFixture("acs_untracked_preserve");
    const record = loadStoredWorktreeRecord("acs_untracked_preserve", env);

    // Pre-existing ignored file and a real staged edit in .git/index that must stay untouched.
    await writeFile(join(worktree, "debug.log"), "ignored-content\n", "utf8");
    await writeFile(join(worktree, "staged-before.txt"), "customer-staged\n", "utf8");
    runGit(worktree, ["add", "staged-before.txt"]);
    const indexBefore = await readFile(join(record.gitDir, "index"));

    // Turn 1 creates untracked draft.txt with "v1".
    await writeFile(join(worktree, "draft.txt"), "v1\n", "utf8");

    // Capture Turn 2's before-checkpoint using temporary GIT_INDEX_FILE.
    const ckpt2 = captureGitCheckpointCommit(record, { env });
    const anchor2 = anchorGitCheckpointRef(record, "ckpt_222222222222", ckpt2.commitHash, env);

    // Customer's real .git/index is completely untouched!
    expect(await readFile(join(record.gitDir, "index"))).toEqual(indexBefore);

    // Case A: Turn 2 overwrites untracked draft.txt with "v2" and adds turn2-extra.txt.
    await writeFile(join(worktree, "draft.txt"), "v2\n", "utf8");
    await writeFile(join(worktree, "turn2-extra.txt"), "extra\n", "utf8");

    const previewOverwrite = previewGitCheckpointRewind(record, {
      checkpointId: "ckpt_222222222222",
      checkpointCommit: ckpt2.commitHash,
      anchorRef: anchor2,
      env,
    });
    expect(previewOverwrite.files).toEqual([
      { path: "draft.txt", action: "restore" },
      { path: "turn2-extra.txt", action: "delete" },
    ]);

    const appliedOverwrite = applyGitCheckpointCommit(record, {
      checkpointId: "ckpt_222222222222",
      checkpointCommit: ckpt2.commitHash,
      beforeHeadSha: ckpt2.headSha,
      anchorRef: anchor2,
      env,
    });
    expect(appliedOverwrite.paths).toContain("draft.txt");
    expect(await readFile(join(worktree, "draft.txt"), "utf8")).toBe("v1\n");
    await expect(readFile(join(worktree, "turn2-extra.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(worktree, "debug.log"), "utf8")).toBe("ignored-content\n");
    expect(await readFile(join(record.gitDir, "index"))).toEqual(indexBefore);

    // Case B: Turn 2 deletes untracked draft.txt completely.
    await unlink(join(worktree, "draft.txt"));
    const previewDelete = previewGitCheckpointRewind(record, {
      checkpointId: "ckpt_222222222222",
      checkpointCommit: ckpt2.commitHash,
      anchorRef: anchor2,
      env,
    });
    expect(previewDelete.files).toEqual([{ path: "draft.txt", action: "restore" }]);

    applyGitCheckpointCommit(record, {
      checkpointId: "ckpt_222222222222",
      checkpointCommit: ckpt2.commitHash,
      beforeHeadSha: ckpt2.headSha,
      anchorRef: anchor2,
      env,
    });
    expect(await readFile(join(worktree, "draft.txt"), "utf8")).toBe("v1\n");
    expect(await readFile(join(record.gitDir, "index"))).toEqual(indexBefore);
  });

  it("records untrackedTruncated, warns in preview, and NEVER deletes pre-existing skipped files on rewind", async () => {
    const { worktree, env } = await createWorktreeFixture("acs_untracked_cap");
    const record = loadStoredWorktreeRecord("acs_untracked_cap", env);

    const customerPayload = "CUSTOMER_BIG_FILE_CONTENT_" + "x".repeat(4096);
    await writeFile(join(worktree, "small.txt"), "ok\n", "utf8");
    await writeFile(join(worktree, "huge.bin"), customerPayload, "utf8");

    // Capture Turn 2 checkpoint with a tight limit so huge.bin is skipped due to size cap.
    const captured = captureGitCheckpointCommit(record, { env, maxUntrackedBytes: 512 });
    expect(captured.untrackedTruncated).toBe(true);
    expect(captured.skippedPaths).toEqual(["huge.bin"]);
    expect(captured.preexistingUntrackedPaths).toContain("huge.bin");

    const anchor = anchorGitCheckpointRef(record, "ckpt_333333333333", captured.commitHash, env);

    // Turn 2 creates a new file while huge.bin remains untouched on disk.
    await writeFile(join(worktree, "turn2-added.txt"), "remove me on rewind\n", "utf8");

    // Preview runs with the default 25 MiB cap (so liveTree includes huge.bin while ckpt skipped it!):
    // huge.bin MUST NOT be listed as "delete"!
    const preview = previewGitCheckpointRewind(record, {
      checkpointId: "ckpt_333333333333",
      checkpointCommit: captured.commitHash,
      anchorRef: anchor,
      untrackedTruncated: captured.untrackedTruncated,
      skippedPaths: captured.skippedPaths,
      preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
      preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
      env,
    });
    expect(preview.untrackedTruncated).toBe(true);
    expect(preview.skippedPaths).toEqual(["huge.bin"]);
    expect(preview.warning).toContain("huge.bin");
    expect(preview.files.some((f) => f.path === "huge.bin")).toBe(false);
    expect(preview.files).toEqual([{ path: "turn2-added.txt", action: "delete" }]);

    // Rewind removes turn2-added.txt and leaves customer's pre-existing huge.bin untouched!
    const applied = applyGitCheckpointCommit(record, {
      checkpointId: "ckpt_333333333333",
      checkpointCommit: captured.commitHash,
      beforeHeadSha: captured.headSha,
      anchorRef: anchor,
      skippedPaths: captured.skippedPaths,
      preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
      preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
      env,
    });
    expect(applied.paths).not.toContain("huge.bin");
    expect(await readFile(join(worktree, "huge.bin"), "utf8")).toBe(customerPayload);
    await expect(readFile(join(worktree, "turn2-added.txt"), "utf8")).rejects.toThrow();
  });

  it("removes symlinks created during a turn on rewind without touching the symlink target outside the worktree", async () => {
    const { root, worktree, env } = await createWorktreeFixture("acs_rewind_symlink");
    const record = loadStoredWorktreeRecord("acs_rewind_symlink", env);

    const outsideSecret = join(root, "outside-secret.txt");
    await writeFile(outsideSecret, "OUTSIDE_TARGET_MUST_SURVIVE\n", "utf8");

    // Capture checkpoint before Turn 2.
    const captured = captureGitCheckpointCommit(record, { env });
    const anchor = anchorGitCheckpointRef(record, "ckpt_555555555555", captured.commitHash, env);

    // Turn 2 creates a symlink inside the worktree pointing outside.
    const linkPath = join(worktree, "evil-link");
    await symlink(outsideSecret, linkPath);

    const preview = previewGitCheckpointRewind(record, {
      checkpointId: "ckpt_555555555555",
      checkpointCommit: captured.commitHash,
      anchorRef: anchor,
      skippedPaths: captured.skippedPaths,
      preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
      preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
      env,
    });
    expect(preview.files).toEqual([{ path: "evil-link", action: "delete" }]);

    const applied = applyGitCheckpointCommit(record, {
      checkpointId: "ckpt_555555555555",
      checkpointCommit: captured.commitHash,
      beforeHeadSha: captured.headSha,
      anchorRef: anchor,
      skippedPaths: captured.skippedPaths,
      preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
      preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
      env,
    });
    expect(applied.deleted).toBe(1);
    await expect(readFile(linkPath, "utf8")).rejects.toThrow();
    // Outside target is completely untouched!
    expect(await readFile(outsideSecret, "utf8")).toBe("OUTSIDE_TARGET_MUST_SURVIVE\n");
  });

  it("never deletes pre-existing ignored files or folders when a turn edits .gitignore (clean and dirty trees)", async () => {
    for (const mode of ["clean", "dirty"] as const) {
      const sessionId = `acs_gitignore_${mode}`;
      const { worktree, env } = await createWorktreeFixture(sessionId);
      const record = loadStoredWorktreeRecord(sessionId, env);

      // Update .gitignore in base commit so both secret.env and node_modules/ are ignored.
      await writeFile(join(worktree, ".gitignore"), "*.log\nsecret.env\nnode_modules/\n", "utf8");
      runGit(worktree, ["add", ".gitignore"]);
      runGit(worktree, ["commit", "-m", "ignore secret.env and node_modules"]);

      // Pre-existing ignored customer file and ignored directory.
      await writeFile(join(worktree, "secret.env"), "CUSTOMER_SECRET_DO_NOT_DELETE=1\n", "utf8");
      await mkdir(join(worktree, "node_modules", "pkg"), { recursive: true });
      await writeFile(
        join(worktree, "node_modules", "pkg", "a.js"),
        "export const pkg = 'keep';\n",
        "utf8"
      );

      if (mode === "dirty") {
        await writeFile(join(worktree, "keep.txt"), "dirty-before-turn\n", "utf8");
      }

      // Capture checkpoint BEFORE Turn 2 (clean tree exercises the clean fast-path!).
      const captured = captureGitCheckpointCommit(record, { env });
      expect(captured.preexistingIgnoredPaths).toContain("secret.env");
      expect(captured.preexistingIgnoredPaths).toContain("node_modules/");
      const anchor = anchorGitCheckpointRef(record, "ckpt_666666666666", captured.commitHash, env);

      // Turn 2 removes secret.env and node_modules/ from .gitignore and creates a new file.
      await writeFile(join(worktree, ".gitignore"), "*.log\n", "utf8");
      await writeFile(join(worktree, "turn2-temp.txt"), "delete me\n", "utf8");

      const preview = previewGitCheckpointRewind(record, {
        checkpointId: "ckpt_666666666666",
        checkpointCommit: captured.commitHash,
        anchorRef: anchor,
        skippedPaths: captured.skippedPaths,
        preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
        preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
        preexistingIgnoredPaths: captured.preexistingIgnoredPaths,
        env,
      });
      expect(
        preview.files.some((f) => f.path === "secret.env"),
        mode
      ).toBe(false);
      expect(
        preview.files.some((f) => f.path.startsWith("node_modules/")),
        mode
      ).toBe(false);
      expect(preview.files, mode).toEqual([
        { path: ".gitignore", action: "restore" },
        { path: "turn2-temp.txt", action: "delete" },
      ]);

      const applied = applyGitCheckpointCommit(record, {
        checkpointId: "ckpt_666666666666",
        checkpointCommit: captured.commitHash,
        beforeHeadSha: captured.headSha,
        anchorRef: anchor,
        skippedPaths: captured.skippedPaths,
        preexistingUntrackedPaths: captured.preexistingUntrackedPaths,
        preexistingSymlinkPaths: captured.preexistingSymlinkPaths,
        preexistingIgnoredPaths: captured.preexistingIgnoredPaths,
        env,
      });
      expect(applied.paths, mode).not.toContain("secret.env");
      expect(await readFile(join(worktree, ".gitignore"), "utf8"), mode).toContain("secret.env");
      expect(await readFile(join(worktree, "secret.env"), "utf8"), mode).toBe(
        "CUSTOMER_SECRET_DO_NOT_DELETE=1\n"
      );
      expect(await readFile(join(worktree, "node_modules", "pkg", "a.js"), "utf8"), mode).toBe(
        "export const pkg = 'keep';\n"
      );
      await expect(readFile(join(worktree, "turn2-temp.txt"), "utf8")).rejects.toThrow();
    }
  });

  it("computes turn, uncommitted, and branch diffs with modified, added, and deleted files", async () => {
    const { worktree, env } = await createWorktreeFixture("acs_diff_scopes");
    const record = loadStoredWorktreeRecord("acs_diff_scopes", env);

    await writeFile(join(worktree, "branch-only.txt"), "from branch commit\n", "utf8");
    runGit(worktree, ["add", "branch-only.txt"]);
    runGit(worktree, ["commit", "-m", "branch commit"]);

    const before = captureGitCheckpointCommit(record, { env });

    await writeFile(join(worktree, "keep.txt"), "line1\nline2-edited\n", "utf8");
    await writeFile(join(worktree, "new-file.txt"), "brand new content\n", "utf8");
    await unlink(join(worktree, "remove-me.txt"));

    const turn = diffAgainstGitCheckpoint(record, before.commitHash, { env });
    const uncommitted = diffGitUnstaged(record, { env });
    const branch = diffGitBranch(record, { sessionId: "acs_diff_scopes", env });

    for (const [label, result] of [
      ["turn", turn],
      ["uncommitted", uncommitted],
      ["branch", branch],
    ] as const) {
      const byPath = new Map(result.changes.map((c) => [c.path, c]));
      expect(byPath.get("keep.txt")?.status, label).toBe("changed");
      expect(byPath.get("keep.txt")?.diff, label).toContain("line2-edited");
      expect(byPath.get("new-file.txt")?.status, label).toBe("added");
      expect(byPath.get("new-file.txt")?.diff, label).toContain("brand new content");
      expect(byPath.get("remove-me.txt")?.status, label).toBe("removed");
      for (const change of result.changes) {
        expect(["added", "removed", "changed"]).toContain(change.status);
        expect("kind" in change).toBe(false);
        expect("renamedFrom" in change).toBe(false);
      }
    }
    expect(branch.changes.some((c) => c.path === "branch-only.txt")).toBe(true);
    expect(uncommitted.changes.some((c) => c.path === "branch-only.txt")).toBe(false);
  });

  it("never leaks symlinked SSH private keys outside the worktree across turn, uncommitted, and branch diffs", async () => {
    const { root, worktree, env } = await createWorktreeFixture("acs_symlink_leak");
    const record = loadStoredWorktreeRecord("acs_symlink_leak", env);

    const secretMaterial = "FAKE_SSH_PRIVATE_KEY_MATERIAL_DO_NOT_LEAK_9f8e7d6c";
    const folderSecretMaterial = "FAKE_OUTSIDE_FOLDER_SECRET_DO_NOT_LEAK_1a2b3c4d";
    const outsideKey = join(root, "fake_id_ed25519");
    await writeFile(
      outsideKey,
      `-----BEGIN OPENSSH PRIVATE KEY-----\n${secretMaterial}\n-----END OPENSSH PRIVATE KEY-----\n`,
      "utf8"
    );
    const outsideDir = join(root, "outside-ssh");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "id_rsa"), `${folderSecretMaterial}\n`, "utf8");

    const before = captureGitCheckpointCommit(record, { env });
    await symlink(outsideKey, join(worktree, "leaked-key.pem"));
    await symlink(outsideDir, join(worktree, "linked-ssh-dir"));

    const turn = diffAgainstGitCheckpoint(record, before.commitHash, { env });
    const uncommitted = diffGitUnstaged(record, { env });
    const branch = diffGitBranch(record, { sessionId: "acs_symlink_leak", env });

    for (const [label, result] of [
      ["turn", turn],
      ["uncommitted", uncommitted],
      ["branch", branch],
    ] as const) {
      const serialized = JSON.stringify(result);
      expect(serialized, label).not.toContain(secretMaterial);
      expect(serialized, label).not.toContain("BEGIN OPENSSH PRIVATE KEY");
      expect(serialized, label).not.toContain(folderSecretMaterial);
    }
  });

  it("allows adding a remote under exec_only scope while refusing filter.*.clean in .git/config", async () => {
    const { project, worktree, env } = await createWorktreeFixture("acs_filter_tamper");
    const record = loadStoredWorktreeRecord("acs_filter_tamper", env);

    // Adding a non-exec remote setting must NOT break diffs or checkpoints!
    runGit(project, ["remote", "add", "upstream", "https://github.com/acme/upstream.git"]);
    await writeFile(join(worktree, "keep.txt"), "edited-after-remote-add\n", "utf8");
    const captured = captureGitCheckpointCommit(record, { env });
    const anchor = anchorGitCheckpointRef(record, "ckpt_444444444444", captured.commitHash, env);
    expect(verifyGitCheckpointHash(record, captured.commitHash, { anchorRef: anchor, env })).toBe(
      true
    );
    expect(diffGitUnstaged(record, { env }).changes.some((c) => c.path === "keep.txt")).toBe(true);
    expect(
      diffGitBranch(record, { sessionId: "acs_filter_tamper", env }).changes.some(
        (c) => c.path === "keep.txt"
      )
    ).toBe(true);

    // Plant a malicious filter.*.clean in .git/config after thread start -> MUST be refused!
    await appendFile(
      join(project, ".git", "config"),
      '\n[filter "evil"]\n\tclean = touch /tmp/should-never-run\n',
      "utf8"
    );

    expect(() => captureGitCheckpointCommit(record, { env })).toThrow(SafeGitError);
    expect(() => diffGitUnstaged(record, { env })).toThrow(SafeGitError);
    expect(() => diffGitBranch(record, { sessionId: "acs_filter_tamper", env })).toThrow(
      SafeGitError
    );
    expect(() =>
      previewGitCheckpointRewind(record, {
        checkpointId: "ckpt_444444444444",
        checkpointCommit: captured.commitHash,
        anchorRef: anchor,
        env,
      })
    ).toThrow(/no longer matches|Refused git outside the sandbox/i);
  });
});
