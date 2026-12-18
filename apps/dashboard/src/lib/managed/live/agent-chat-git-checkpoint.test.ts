import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  applyGitBeforeRef,
  captureGitBeforeRef,
  isSafeGitObjectName,
  workspaceHasGitDir,
} from "./agent-chat-git-checkpoint";

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-git-ckpt-"));
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@test",
    },
  });
}

describe("agent chat git checkpoints (L2)", () => {
  it("rejects non-hex object names", () => {
    expect(isSafeGitObjectName("HEAD")).toBe(false);
    expect(isSafeGitObjectName("../evil")).toBe(false);
    expect(isSafeGitObjectName("abc")).toBe(false);
    expect(isSafeGitObjectName("a".repeat(40))).toBe(true);
  });

  it("returns null when the workspace has no .git", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "a.txt"), "x\n", "utf8");
    expect(await workspaceHasGitDir(root)).toBe(false);
    expect(await captureGitBeforeRef(root)).toBeNull();
  });

  it("captures HEAD on a clean tree and restores tracked edits + scoped additions", async () => {
    const root = await tempRoot();
    git(root, ["init"]);
    await writeFile(join(root, "tracked.txt"), "before\n", "utf8");
    await mkdir(join(root, "deep"), { recursive: true });
    await writeFile(join(root, "deep", "nested.txt"), "nested-before\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);

    const ref = await captureGitBeforeRef(root);
    expect(ref).toMatch(/^[0-9a-f]{40}$/i);

    await writeFile(join(root, "tracked.txt"), "after\n", "utf8");
    await writeFile(join(root, "deep", "nested.txt"), "nested-after\n", "utf8");
    await writeFile(join(root, "orphan.txt"), "new\n", "utf8");
    await writeFile(join(root, "keep-untracked.txt"), "person\n", "utf8");

    const applied = await applyGitBeforeRef(root, ref!, {
      removeOnly: new Set(["orphan.txt"]),
    });
    expect(applied.restoredTracked).toBe(true);
    expect(applied.removed).toBe(1);
    expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("before\n");
    expect(await readFile(join(root, "deep", "nested.txt"), "utf8")).toBe("nested-before\n");
    await expect(readFile(join(root, "orphan.txt"), "utf8")).rejects.toThrow();
    // Pre-existing untracked file outside removeOnly must survive (no git clean).
    expect(await readFile(join(root, "keep-untracked.txt"), "utf8")).toBe("person\n");
  });

  it("captures dirty tracked state via stash create (not only HEAD)", async () => {
    const root = await tempRoot();
    git(root, ["init"]);
    await writeFile(join(root, "wip.txt"), "committed\n", "utf8");
    git(root, ["add", "wip.txt"]);
    git(root, ["commit", "-m", "seed"]);
    await writeFile(join(root, "wip.txt"), "dirty-before-turn\n", "utf8");

    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const ref = await captureGitBeforeRef(root);
    expect(ref).toBeTruthy();
    expect(ref).not.toBe(head);

    await writeFile(join(root, "wip.txt"), "agent-edit\n", "utf8");
    await applyGitBeforeRef(root, ref!, { removeOnly: new Set() });
    expect(await readFile(join(root, "wip.txt"), "utf8")).toBe("dirty-before-turn\n");
  });
});
