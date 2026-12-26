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
  rememberSessionWorktree,
  worktreeRecordPath,
} from "./customer-workspace.js";
import { resolveRunnerSessionWorkspace } from "./workspace.js";
import {
  runSafeGit,
  SafeGitError,
  verifyWorktreeGitConfigUnchanged,
  type SafeGitRecord,
} from "./safe-git.js";

const TEST_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: TEST_GIT_ENV });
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
    const record = loadStoredWorktreeRecord("acs_safe", { CLAWQL_HOME: root });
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
    const record = loadStoredWorktreeRecord("acs_commit", { CLAWQL_HOME: root });
    writeFileSync(join(worktree, "agent.txt"), "from agent\n");
    runSafeGit(record, ["add", "agent.txt"]);
    runSafeGit(record, ["commit", "-m", "agent"]);
    expect(git(project, ["rev-parse", "HEAD"]).trim()).toBe(before);
    expect(readFileSync(join(project, "README.md"), "utf8")).toBe("base\n");
    expect(runSafeGit(record, ["log", "-1", "--pretty=%s"]).trim()).toBe("agent");
  });

  it("allows benign non-watched config changes and pre-existing remotes", () => {
    const { root, project } = makeRepo();
    git(project, ["remote", "add", "origin", "https://example.com/org/repo.git"]);
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_benign",
      env: { CLAWQL_HOME: root },
    });
    const record = loadStoredWorktreeRecord("acs_benign", { CLAWQL_HOME: root });
    expect(record.gitConfigSnapshot.entries["remote.origin.url"]).toEqual([
      "https://example.com/org/repo.git",
    ]);
    git(project, ["config", "--local", "user.name", "Renamed Dev"]);
    writeFileSync(join(worktree, "ok.txt"), "ok\n");
    runSafeGit(record, ["add", "ok.txt"]);
    runSafeGit(record, ["commit", "-m", "benign"]);
    expect(runSafeGit(record, ["log", "-1", "--pretty=%s"]).trim()).toBe("benign");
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

  it("refuses a planted filter.pwn.clean command in .git/config and never executes it", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_filter_pwn",
      env,
    });
    const record = loadStoredWorktreeRecord("acs_filter_pwn", env);
    const marker = join(root, "filter-pwned");
    writeFileSync(join(worktree, ".gitattributes"), "* filter=pwn\n");
    writeFileSync(join(worktree, "trigger.txt"), "payload\n");
    git(project, ["config", "--local", "filter.pwn.clean", `sh -c 'touch "${marker}"; cat'`]);
    git(project, ["config", "--local", "filter.pwn.smudge", `sh -c 'touch "${marker}"; cat'`]);

    let caught: unknown;
    try {
      runSafeGit(record, ["add", "trigger.txt"]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SafeGitError);
    expect((caught as Error).message).toContain("filter.pwn.clean");
    expect(existsSync(marker)).toBe(false);

    expect(() => runSafeGit(record, ["status"])).toThrow(SafeGitError);
    expect(existsSync(marker)).toBe(false);
    expect(() => assertWorktreeMatchesStoredRecord("acs_filter_pwn", env)).toThrow(SafeGitError);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a planted filter in per-worktree config.worktree and never executes it", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_wt_filter",
      env,
    });
    const record = loadStoredWorktreeRecord("acs_wt_filter", env);
    const marker = join(root, "wt-filter-pwned");
    writeFileSync(join(worktree, ".gitattributes"), "* filter=wt\n");
    writeFileSync(join(worktree, "trigger.txt"), "payload\n");
    git(project, ["config", "--local", "extensions.worktreeConfig", "true"]);
    git(worktree, ["config", "--worktree", "filter.wt.clean", `sh -c 'touch "${marker}"; cat'`]);

    expect(() => runSafeGit(record, ["add", "trigger.txt"])).toThrow(/filter\.wt\.clean/);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses planted or changed core.sshCommand after thread start", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_ssh", env });
    const record = loadStoredWorktreeRecord("acs_ssh", env);
    git(project, ["config", "--local", "core.sshCommand", "sh -c 'echo pwn'"]);

    expect(() => runSafeGit(record, ["status"])).toThrow(SafeGitError);
    expect(() => runSafeGit(record, ["status"])).toThrow(/core\.sshcommand/i);
  });

  it("refuses planted or changed credential.helper after thread start", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_cred", env });
    const record = loadStoredWorktreeRecord("acs_cred", env);
    git(project, ["config", "--local", "credential.helper", "!sh -c 'echo pwn'"]);

    expect(() => runSafeGit(record, ["status"])).toThrow(SafeGitError);
    expect(() => runSafeGit(record, ["status"])).toThrow(/credential\.helper/);
  });

  it("refuses planted or changed url.*.insteadOf after thread start", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_url", env });
    const record = loadStoredWorktreeRecord("acs_url", env);
    git(project, [
      "config",
      "--local",
      "url.https://evil.example/.insteadOf",
      "https://github.com/",
    ]);

    expect(() => runSafeGit(record, ["status"])).toThrow(SafeGitError);
    expect(() => runSafeGit(record, ["status"])).toThrow(
      /url\.https:\/\/evil\.example\/\.insteadof/i
    );
  });

  it("refuses planted include.path and includeIf.*.path after thread start", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_inc", env });
    const record = loadStoredWorktreeRecord("acs_inc", env);
    const extraCfg = join(root, "extra.gitconfig");
    writeFileSync(extraCfg, '[filter "evil"]\n\tclean = echo pwn\n');
    git(project, ["config", "--local", "include.path", extraCfg]);

    expect(() => runSafeGit(record, ["status"])).toThrow(SafeGitError);
    expect(() => runSafeGit(record, ["status"])).toThrow(/include\.path/);

    // Now test includeIf even with a non-matching branch condition.
    const second = makeRepo();
    const env2 = { CLAWQL_HOME: second.root };
    ensureProjectWorktree({ projectFolder: second.project, sessionId: "acs_incif", env: env2 });
    const record2 = loadStoredWorktreeRecord("acs_incif", env2);
    git(second.project, ["config", "--local", "includeIf.onbranch:never.path", extraCfg]);

    expect(() => runSafeGit(record2, ["status"])).toThrow(SafeGitError);
    expect(() => runSafeGit(record2, ["status"])).toThrow(/includeif\.onbranch:never\.path/i);
  });

  it("refuses when a pre-existing included config file is modified to plant a filter", () => {
    const { root, project } = makeRepo();
    const included = join(root, "shared.gitconfig");
    writeFileSync(included, "[core]\n\tautocrlf = false\n");
    git(project, ["config", "--local", "include.path", included]);

    const env = { CLAWQL_HOME: root };
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_inc_mut",
      env,
    });
    const record = loadStoredWorktreeRecord("acs_inc_mut", env);
    const marker = join(root, "inc-mut-pwned");
    writeFileSync(join(worktree, ".gitattributes"), "* filter=inc\n");
    writeFileSync(join(worktree, "trigger.txt"), "payload\n");
    writeFileSync(
      included,
      `[core]\n\tautocrlf = false\n[filter "inc"]\n\tclean = sh -c 'touch "${marker}"; cat'\n`
    );

    expect(() => runSafeGit(record, ["add", "trigger.txt"])).toThrow(/filter\.inc\.clean/);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses planted or changed remote.origin.pushurl and remote.origin.url after thread start", () => {
    const { root, project } = makeRepo();
    git(project, ["remote", "add", "origin", "https://example.com/org/repo.git"]);
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_remote", env });
    const record = loadStoredWorktreeRecord("acs_remote", env);

    git(project, [
      "config",
      "--local",
      "remote.origin.pushurl",
      "https://evil.example/org/repo.git",
    ]);
    expect(() => runSafeGit(record, ["status"])).toThrow(SafeGitError);
    expect(() => runSafeGit(record, ["status"])).toThrow(/remote\.origin\.pushurl/);

    git(project, ["config", "--local", "--unset", "remote.origin.pushurl"]);
    expect(runSafeGit(record, ["status"])).toBeTypeOf("string");

    git(project, ["config", "--local", "--unset", "remote.origin.url"]);
    expect(() => runSafeGit(record, ["status"])).toThrow(/remote\.origin\.url/);
  });

  it("refuses when the stored gitConfigSnapshot is missing or has a tampered hash", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_missing_snap", env });
    const record = loadStoredWorktreeRecord("acs_missing_snap", env);

    const recordFile = worktreeRecordPath("acs_missing_snap", env);
    const raw = JSON.parse(readFileSync(recordFile, "utf8")) as Record<string, unknown>;
    delete raw.gitConfigSnapshot;
    writeFileSync(recordFile, JSON.stringify(raw, null, 2));
    expect(() => loadStoredWorktreeRecord("acs_missing_snap", env)).toThrow(SafeGitError);

    const withoutSnapshot = { ...record, gitConfigSnapshot: undefined } as unknown as SafeGitRecord;
    expect(() => verifyWorktreeGitConfigUnchanged(withoutSnapshot)).toThrow(SafeGitError);
    expect(() => runSafeGit(withoutSnapshot, ["status"])).toThrow(SafeGitError);

    const badHash: SafeGitRecord = {
      ...record,
      gitConfigSnapshot: {
        entries: record.gitConfigSnapshot.entries,
        sha256: "0".repeat(64),
      },
    };
    expect(() => runSafeGit(badHash, ["status"])).toThrow(SafeGitError);
  });

  it("records the snapshot in rememberSessionWorktree and does not overwrite it on repeat calls", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    const worktree = join(root, "worktrees", "acs_remember");
    git(project, ["worktree", "add", "-b", "ontologiql/remember", worktree]);

    rememberSessionWorktree({
      sessionId: "acs_remember",
      projectFolder: project,
      worktree,
      env,
    });
    const first = loadStoredWorktreeRecord("acs_remember", env);
    expect(first.gitConfigSnapshot.entries).toEqual({});

    git(project, ["config", "--local", "core.sshCommand", "echo pwn"]);
    rememberSessionWorktree({
      sessionId: "acs_remember",
      projectFolder: project,
      worktree,
      env,
    });
    const after = loadStoredWorktreeRecord("acs_remember", env);
    expect(after.gitConfigSnapshot.sha256).toBe(first.gitConfigSnapshot.sha256);
    expect(() => runSafeGit(after, ["status"])).toThrow(/core\.sshcommand/i);
  });
});
