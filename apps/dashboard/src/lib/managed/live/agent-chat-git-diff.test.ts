import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  applyGitBeforeRef,
  captureGitBeforeState,
  diffAgainstGitRef,
  listGitUntrackedPaths,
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
});
