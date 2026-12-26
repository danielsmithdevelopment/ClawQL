import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ensureProjectWorktree } from "./customer-workspace.js";
import {
  clipDiffForEncodedEvent,
  diffSessionWorktree,
  RUNNER_EVENT_MAX_BYTES,
} from "./worktree-diff.js";

async function gitRepo(): Promise<{ root: string; project: string }> {
  const root = await mkdtemp(join(tmpdir(), "clawql-diff-home-"));
  const project = await mkdtemp(join(tmpdir(), "clawql-diff-app-"));
  execFileSync("git", ["init"], { cwd: project });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: project });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: project });
  await writeFile(join(project, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: project });
  execFileSync("git", ["commit", "-m", "init"], { cwd: project });
  return { root, project };
}

describe("runner worktree diff", () => {
  it("sends a file link target and never the linked file contents", async () => {
    const { root, project } = await gitRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_file_link",
      env: { CLAWQL_HOME: root },
    });
    const secret = join(root, "throwaway-secret.txt");
    await writeFile(secret, "THROWAWAY_SECRET_VALUE_NOT_A_CREDENTIAL\n", "utf8");
    await symlink(secret, join(worktree, "notes.txt"));
    const diff = diffSessionWorktree(worktree);
    const row = diff.changes.find((change) => change.path === "notes.txt");
    expect(row).toBeTruthy();
    expect(row?.diff).toContain("symlink ->");
    expect(row?.diff).toContain(secret);
    expect(JSON.stringify(diff)).not.toContain("THROWAWAY_SECRET_VALUE_NOT_A_CREDENTIAL");
  });

  it("does not read files through a folder link that leaves the worktree", async () => {
    const { root, project } = await gitRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_dir_link",
      env: { CLAWQL_HOME: root },
    });
    const outside = join(root, "outside-folder");
    await mkdir(outside);
    await writeFile(join(outside, "hidden.txt"), "FOLDER_LINK_SECRET_VALUE\n", "utf8");
    await symlink(outside, join(worktree, "linked-dir"));
    const diff = diffSessionWorktree(worktree);
    expect(JSON.stringify(diff)).not.toContain("FOLDER_LINK_SECRET_VALUE");
    expect(diff.changes.some((change) => change.path.includes("hidden.txt"))).toBe(false);
  });

  it("still lists a committed change against the starting commit", async () => {
    const { root, project } = await gitRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_commit",
      env: { CLAWQL_HOME: root },
    });
    const start = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree }).toString().trim();
    await writeFile(join(worktree, "README.md"), "edited\n");
    execFileSync("git", ["add", "README.md"], { cwd: worktree });
    execFileSync("git", ["commit", "-m", "edit"], { cwd: worktree });
    const againstStart = diffSessionWorktree(worktree, start, { CLAWQL_HOME: root }, "acs_commit");
    expect(againstStart.changes.some((change) => change.path === "README.md")).toBe(true);
    const stored = diffSessionWorktree(worktree, null, { CLAWQL_HOME: root }, "acs_commit");
    expect(stored.changes.some((change) => change.path === "README.md")).toBe(true);
  });

  it("does not follow a replaced worktree .git file", async () => {
    const { root, project } = await gitRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_swapped",
      env: { CLAWQL_HOME: root },
    });
    await writeFile(join(worktree, ".git"), "gitdir: /tmp/elsewhere\n", "utf8");
    const diff = diffSessionWorktree(worktree, null, { CLAWQL_HOME: root }, "acs_swapped");
    expect(diff.changes).toEqual([]);
  });

  it("refuses to run a planted filter in .git/config during worktree diff", async () => {
    const { root, project } = await gitRepo();
    const env = { CLAWQL_HOME: root };
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_filter_diff",
      env,
    });
    const marker = join(root, "diff-filter-pwned");
    await writeFile(join(worktree, ".gitattributes"), "* filter=pwn\n", "utf8");
    await writeFile(join(worktree, "README.md"), "modified\n", "utf8");
    execFileSync(
      "git",
      ["config", "--local", "filter.pwn.clean", `sh -c 'touch "${marker}"; cat'`],
      {
        cwd: project,
      }
    );
    const diff = diffSessionWorktree(worktree, null, env, "acs_filter_diff");
    expect(diff.changes).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("parses a rename and a file name with a space using NUL output", async () => {
    const { root, project } = await gitRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_rename",
      env: { CLAWQL_HOME: root },
    });
    const start = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree }).toString().trim();
    execFileSync("git", ["mv", "README.md", "read me.md"], { cwd: worktree });
    const diff = diffSessionWorktree(worktree, start);
    expect(diff.changes.some((change) => change.path === "read me.md")).toBe(true);
  });

  it("clips a 1 MB file and non-English text by encoded event size and says shortened", async () => {
    const huge = "あ".repeat(400_000);
    const clipped = clipDiffForEncodedEvent({
      sessionId: "acs_clip",
      seq: 4,
      at: "2026-12-25T00:00:00.000Z",
      path: "big.txt",
      status: "added",
      diff: huge,
    });
    expect(clipped.endsWith("shortened")).toBe(true);
    const encoded = Buffer.byteLength(
      JSON.stringify({
        protocolVersion: 1,
        direction: "runner_to_console",
        sessionId: "acs_clip",
        seq: 4,
        at: "2026-12-25T00:00:00.000Z",
        event: { type: "change.upsert", path: "big.txt", status: "added", diff: clipped },
      }),
      "utf8"
    );
    expect(encoded).toBeLessThanOrEqual(RUNNER_EVENT_MAX_BYTES);

    const { root, project } = await gitRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_big",
      env: { CLAWQL_HOME: root },
    });
    await writeFile(join(worktree, "big.txt"), "x".repeat(1024 * 1024), "utf8");
    const diff = diffSessionWorktree(worktree);
    const row = diff.changes.find((change) => change.path === "big.txt");
    expect(row?.diff).toMatch(/shortened/);
    expect(Buffer.byteLength(row?.diff ?? "", "utf8")).toBeLessThan(1024 * 1024);
  });
});
