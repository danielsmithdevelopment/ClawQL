import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertWorktreeMatchesStoredRecord,
  ensureProjectWorktree,
  ensureStandaloneSessionRepo,
  loadStoredWorktreeRecord,
  readWorktreeRecord,
} from "./customer-workspace.js";
import { resolveRunnerSessionWorkspace } from "./workspace.js";
import { runSafeGit, SafeGitError } from "./safe-git.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): { root: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "clawql-safe-git-home-"));
  const project = mkdtempSync(join(tmpdir(), "clawql-safe-git-app-"));
  git(project, ["init"]);
  git(project, ["config", "user.email", "dev@example.com"]);
  git(project, ["config", "user.name", "Dev"]);
  writeFileSync(join(project, "README.md"), "base\n");
  git(project, ["add", "README.md"]);
  git(project, ["commit", "-m", "init"]);
  return { root, project };
}

describe("safe git", () => {
  it("refuses a replaced .git file and does not run the planted command", () => {
    const { root, project } = makeRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_safe",
      env: { CLAWQL_HOME: root },
    });
    const record = readWorktreeRecord(worktree);
    const marker = join(root, "marker");
    const script = join(root, "plant.sh");
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(script, 0o755);
    writeFileSync(join(worktree, ".git"), `gitdir: ${script}\n`);
    expect(() => runSafeGit(record, ["status"])).toThrow(SafeGitError);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(project, "README.md"), "utf8")).toBe("base\n");
  });

  it("commits on the agent branch and leaves the customer checkout unchanged", () => {
    const { root, project } = makeRepo();
    const before = git(project, ["rev-parse", "HEAD"]).trim();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_commit",
      env: { CLAWQL_HOME: root },
    });
    const record = readWorktreeRecord(worktree);
    writeFileSync(join(worktree, "agent.txt"), "from agent\n");
    runSafeGit(record, ["add", "agent.txt"]);
    runSafeGit(record, ["commit", "-m", "agent"]);
    expect(git(project, ["rev-parse", "HEAD"]).trim()).toBe(before);
    expect(readFileSync(join(project, "README.md"), "utf8")).toBe("base\n");
    expect(runSafeGit(record, ["log", "-1", "--pretty=%s"]).trim()).toBe("agent");
  });

  it("refuses an edited commondir", () => {
    const { root, project } = makeRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_common",
      env: { CLAWQL_HOME: root },
    });
    const record = readWorktreeRecord(worktree);
    writeFileSync(join(record.gitDir, "commondir"), "/tmp/elsewhere\n");
    expect(() => runSafeGit(record, ["status"])).toThrow(/commondir/);
  });

  it("saves the worktree record under the runner folder and refuses a later change", () => {
    const { root, project } = makeRepo();
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_saved",
      env: { CLAWQL_HOME: root },
    });
    const stored = loadStoredWorktreeRecord("acs_saved", { CLAWQL_HOME: root });
    expect(stored.workTree).toBe(worktree);
    writeFileSync(join(worktree, ".git"), "gitdir: /tmp/elsewhere\n");
    expect(() => assertWorktreeMatchesStoredRecord("acs_saved", { CLAWQL_HOME: root })).toThrow(
      /not the ones the runner saved/
    );
  });

  it("makes a repository for a thread without a project and keeps git data outside the work folder", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-safe-git-solo-"));
    const env = { CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const worktree = resolveRunnerSessionWorkspace({
      orgId: "org_live",
      sessionId: "acs_solo",
      env,
    });
    ensureStandaloneSessionRepo({ orgId: "org_live", sessionId: "acs_solo", worktree, env });
    const record = loadStoredWorktreeRecord("acs_solo", env);
    expect(record.workTree).toBe(worktree);
    expect(record.commonDir.startsWith(worktree)).toBe(false);
    writeFileSync(join(worktree, "solo.txt"), "solo\n");
    runSafeGit(record, ["add", "solo.txt"]);
    runSafeGit(record, ["commit", "-m", "solo"]);
    expect(runSafeGit(record, ["log", "-1", "--pretty=%s"]).trim()).toBe("solo");
  });

  it("refuses to delete a thread work folder when its .git file is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-safe-git-keep-"));
    const env = { CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const worktree = resolveRunnerSessionWorkspace({
      orgId: "org_live",
      sessionId: "acs_keep",
      env,
    });
    ensureStandaloneSessionRepo({ orgId: "org_live", sessionId: "acs_keep", worktree, env });
    writeFileSync(join(worktree, "customer.txt"), "keep me\n");
    const gitFile = join(worktree, ".git");
    execFileSync("rm", ["-f", gitFile]);
    expect(() =>
      ensureStandaloneSessionRepo({ orgId: "org_live", sessionId: "acs_keep", worktree, env })
    ).toThrow(/will not delete that folder/);
    expect(existsSync(worktree)).toBe(true);
    expect(readFileSync(join(worktree, "customer.txt"), "utf8")).toBe("keep me\n");
  });
});
