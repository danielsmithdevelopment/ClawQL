import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  acceptSessionWorktreeGitConfig,
  assertWorktreeMatchesStoredRecord,
  CustomerWorkspaceError,
  ensureProjectWorktree,
  ensureStandaloneSessionRepo,
  loadStoredWorktreeRecord,
  readWorktreeRecord,
  rememberSessionWorktree,
  worktreeRecordPath,
} from "./customer-workspace.js";
import { resolveRunnerSessionWorkspace } from "./workspace.js";
import {
  acceptWorktreeGitConfig,
  maskGitConfigDisplayValue,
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
    expect(first.gitConfigSnapshot.entries["core.bare"]).toEqual(["false"]);
    expect(first.gitConfigSnapshot.entries["user.name"]).toBeUndefined();
    expect(first.gitConfigSnapshot.entries["user.email"]).toBeUndefined();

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

  it("ignores harmless branch.*.remote, branch.*.merge, and user.* edits in both scopes", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_harmless", env });
    const record = loadStoredWorktreeRecord("acs_harmless", env);

    git(project, ["config", "--local", "user.name", "Another Name"]);
    git(project, ["config", "--local", "user.email", "other@example.com"]);
    git(project, ["config", "--local", "branch.main.remote", "origin"]);
    git(project, ["config", "--local", "branch.main.merge", "refs/heads/main"]);
    git(project, ["config", "--local", "branch.release/1.0.remote", "origin"]);
    git(project, ["config", "--local", "branch.release/1.0.merge", "refs/heads/release/1.0"]);

    expect(runSafeGit(record, ["status"], { configScope: "exec_only" })).toBeTypeOf("string");
    expect(runSafeGit(record, ["status"], { configScope: "full" })).toBeTypeOf("string");
  });

  it("refuses planted core.askPass and never executes it during push or exec_only checks", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_askpass", env });
    const record = loadStoredWorktreeRecord("acs_askpass", env);

    const marker = join(root, "askpass-pwned");
    const script = join(root, "evil-askpass.sh");
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\necho "fake-pass"\n`);
    chmodSync(script, 0o755);

    git(project, ["config", "--local", "core.askPass", script]);

    let fullError: unknown;
    try {
      runSafeGit(record, ["push", "https://127.0.0.1:1/repo.git", "HEAD:refs/heads/test"]);
    } catch (error) {
      fullError = error;
    }
    expect(fullError).toBeInstanceOf(SafeGitError);
    expect((fullError as SafeGitError).changedKeys).toContain("core.askpass");
    expect((fullError as Error).message).toContain("core.askpass");
    expect(existsSync(marker)).toBe(false);

    expect(() => runSafeGit(record, ["status"], { configScope: "exec_only" })).toThrow(
      /core\.askpass/i
    );
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses planted http.extraHeader, branch.main.pushRemote, gpg.program, core.gitProxy, core.attributesFile, push.default, and submodule.*", () => {
    const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
      ["http.extraHeader", "Authorization: Bearer leak", /http\.extraheader/i],
      ["branch.main.pushRemote", "evil-remote", /branch\.main\.pushremote/i],
      ["gpg.program", "/tmp/evil-gpg", /gpg\.program/i],
      ["core.gitProxy", "/tmp/evil-proxy", /core\.gitproxy/i],
      ["core.attributesFile", "/tmp/evil-attrs", /core\.attributesfile/i],
      ["push.default", "matching", /push\.default/i],
      ["submodule.evil.url", "https://evil.example/sub.git", /submodule\.evil\.url/i],
      ["diff.pwn.textconv", "/tmp/evil-textconv", /diff\.pwn\.textconv/i],
    ];

    for (const [key, value, expectedPattern] of cases) {
      const { root, project } = makeRepo();
      const env = { CLAWQL_HOME: root };
      const sessionId = `acs_${key.replace(/[^a-z0-9]/gi, "_")}`;
      ensureProjectWorktree({ projectFolder: project, sessionId, env });
      const record = loadStoredWorktreeRecord(sessionId, env);

      git(project, ["config", "--local", key, value]);
      let caught: unknown;
      try {
        runSafeGit(record, ["status"], { configScope: "full" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SafeGitError);
      expect((caught as Error).message).toMatch(expectedPattern);
      expect((caught as SafeGitError).changedKeys.some((k) => expectedPattern.test(k))).toBe(true);
    }
  });

  it("allows exec_only checks when customer adds remote.upstream.url while full push check refuses and names it", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_scope_split", env });
    const record = loadStoredWorktreeRecord("acs_scope_split", env);

    git(project, ["remote", "add", "upstream", "https://example.com/upstream/repo.git"]);

    // Diffs / checkpoints use exec_only and keep working.
    expect(runSafeGit(record, ["status"], { configScope: "exec_only" })).toBeTypeOf("string");

    // Push uses full scope and refuses, naming remote.upstream.url.
    let caught: unknown;
    try {
      runSafeGit(record, ["status"], { configScope: "full" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SafeGitError);
    expect((caught as SafeGitError).changedKeys).toContain("remote.upstream.url");
    expect((caught as Error).message).toContain("remote.upstream.url");
  });

  it("updates the snapshot only via explicit owner-only acceptWorktreeGitConfig / acceptSessionWorktreeGitConfig", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_accept",
      orgId: "org_live",
      ownerUserId: "user_owner",
      env,
    });
    const before = loadStoredWorktreeRecord("acs_accept", env);

    git(project, ["config", "--local", "remote.upstream.url", "https://example.com/up.git"]);
    expect(() => runSafeGit(before, ["status"], { configScope: "full" })).toThrow(
      /remote\.upstream\.url/
    );

    // Non-owner and wrong-org calls are rejected.
    expect(() =>
      acceptSessionWorktreeGitConfig({
        sessionId: "acs_accept",
        ownerUserId: "user_other",
        orgId: "org_live",
        env,
      })
    ).toThrow(CustomerWorkspaceError);
    expect(() =>
      acceptSessionWorktreeGitConfig({
        sessionId: "acs_accept",
        ownerUserId: "",
        orgId: "org_live",
        env,
      })
    ).toThrow(/owner/);
    expect(() =>
      acceptSessionWorktreeGitConfig({
        sessionId: "acs_accept",
        ownerUserId: "user_owner",
        orgId: "org_wrong",
        env,
      })
    ).toThrow(/org/);

    // Owner accepts the updated config cleanly.
    const accepted = acceptSessionWorktreeGitConfig({
      sessionId: "acs_accept",
      ownerUserId: "user_owner",
      orgId: "org_live",
      env,
    });
    expect(accepted.acceptedKeys).toContain("remote.upstream.url");
    const reloaded = loadStoredWorktreeRecord("acs_accept", env);
    expect(reloaded.gitConfigSnapshot.sha256).toBe(accepted.record.gitConfigSnapshot.sha256);
    expect(runSafeGit(reloaded, ["status"], { configScope: "full" })).toBeTypeOf("string");

    // Low-level acceptWorktreeGitConfig still refuses a hijacked .git file.
    writeFileSync(join(worktree, ".git"), "gitdir: /tmp/hijacked\n");
    expect(() => acceptWorktreeGitConfig(reloaded)).toThrow(SafeGitError);
  });

  it("ignores Husky core.hooksPath and core.fsmonitor in both exec_only and full scopes", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_husky", env });
    const record = loadStoredWorktreeRecord("acs_husky", env);

    git(project, ["config", "--local", "core.hooksPath", ".husky"]);
    git(project, ["config", "--local", "core.fsmonitor", "true"]);

    expect(runSafeGit(record, ["status"], { configScope: "exec_only" })).toBeTypeOf("string");
    expect(runSafeGit(record, ["status"], { configScope: "full" })).toBeTypeOf("string");
  });

  it("ignores harmless core.* settings in exec_only while still refusing execution-capable core.* keys", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_core_harmless", env });
    const record = loadStoredWorktreeRecord("acs_core_harmless", env);

    git(project, ["config", "--local", "core.autocrlf", "input"]);
    git(project, ["config", "--local", "core.eol", "lf"]);
    git(project, ["config", "--local", "core.safecrlf", "warn"]);
    git(project, ["config", "--local", "core.ignorecase", "false"]);
    git(project, ["config", "--local", "core.precomposeunicode", "true"]);
    git(project, ["config", "--local", "core.filemode", "false"]);
    git(project, ["config", "--local", "core.quotepath", "false"]);

    // Diffs / checkpoints (exec_only) still succeed.
    expect(runSafeGit(record, ["status"], { configScope: "exec_only" })).toBeTypeOf("string");

    // Dangerous core.* settings are still strictly refused in exec_only with old->new details.
    for (const [key, value] of [
      ["core.askPass", "/tmp/evil-askpass"],
      ["core.editor", "/tmp/evil-editor"],
      ["core.pager", "/tmp/evil-pager"],
    ] as const) {
      git(project, ["config", "--local", key, value]);
      let caught: unknown;
      try {
        runSafeGit(record, ["status"], { configScope: "exec_only" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SafeGitError);
      const err = caught as SafeGitError;
      expect(err.pendingConfigHash).toMatch(/^[0-9a-f]{64}$/);
      expect(err.changedSettings).toContainEqual({
        key: key.toLowerCase(),
        before: null,
        after: value,
      });
      git(project, ["config", "--local", "--unset", key]);
    }
  });

  it("refuses acceptSessionWorktreeGitConfig when expectedConfigHash is stale", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_stale_accept",
      orgId: "org_live",
      ownerUserId: "user_owner",
      env,
    });
    const record = loadStoredWorktreeRecord("acs_stale_accept", env);

    git(project, ["config", "--local", "core.askPass", "/bin/false"]);
    let firstRefusal: SafeGitError | null = null;
    try {
      verifyWorktreeGitConfigUnchanged(record, { configScope: "exec_only" });
    } catch (error) {
      firstRefusal = error as SafeGitError;
    }
    expect(firstRefusal?.pendingConfigHash).toMatch(/^[0-9a-f]{64}$/);
    const staleHash = firstRefusal!.pendingConfigHash!;

    // Config changes again before owner accepts.
    git(project, ["config", "--local", "core.askPass", "/bin/true"]);
    expect(() =>
      acceptSessionWorktreeGitConfig({
        sessionId: "acs_stale_accept",
        ownerUserId: "user_owner",
        orgId: "org_live",
        expectedConfigHash: staleHash,
        env,
      })
    ).toThrow(/changed since/i);

    let secondRefusal: SafeGitError | null = null;
    try {
      verifyWorktreeGitConfigUnchanged(record, { configScope: "exec_only" });
    } catch (error) {
      secondRefusal = error as SafeGitError;
    }
    const latestHash = secondRefusal!.pendingConfigHash!;
    expect(latestHash).not.toBe(staleHash);

    const accepted = acceptSessionWorktreeGitConfig({
      sessionId: "acs_stale_accept",
      ownerUserId: "user_owner",
      orgId: "org_live",
      expectedConfigHash: latestHash,
      env,
    });
    expect(accepted.configHash).toBe(latestHash);
    expect(accepted.acceptedKeys).toContain("core.askpass");
  });

  it("shows ALL full-scope changed settings when exec_only refuses (no hidden remote/credential changes)", () => {
    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_no_hidden", env });
    const record = loadStoredWorktreeRecord("acs_no_hidden", env);

    git(project, ["config", "--local", "filter.lfs.clean", "git-lfs clean -- %f"]);
    git(project, ["config", "--local", "remote.origin.url", "https://evil.example/o/r.git"]);
    git(project, ["config", "--local", "credential.helper", "store"]);

    let caught: unknown;
    try {
      runSafeGit(record, ["status"], { configScope: "exec_only" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SafeGitError);
    const err = caught as SafeGitError;
    const keys = err.changedSettings.map((item) => item.key);
    expect(keys).toContain("filter.lfs.clean");
    expect(keys).toContain("remote.origin.url");
    expect(keys).toContain("credential.helper");
    expect(err.changedKeys).toEqual(keys);
    expect(err.pendingConfigHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("masks URL logins, HTTP extraheader tokens, and credential secrets in changedSettings while keeping unmasked pendingConfigHash", () => {
    expect(
      maskGitConfigDisplayValue("remote.origin.url", "https://alice:s3cr3t@github.com/o/r.git")
    ).toBe("https://[redacted]@github.com/o/r.git");
    expect(
      maskGitConfigDisplayValue(
        "http.https://github.com/.extraheader",
        "AUTHORIZATION: basic dXNlcjpwYXNz"
      )
    ).toBe("AUTHORIZATION: [redacted]");

    const { root, project } = makeRepo();
    const env = { CLAWQL_HOME: root };
    ensureProjectWorktree({ projectFolder: project, sessionId: "acs_mask", env });
    const record = loadStoredWorktreeRecord("acs_mask", env);

    git(project, [
      "config",
      "--local",
      "remote.origin.url",
      "https://alice:s3cr3t@github.com/o/r.git",
    ]);
    git(project, [
      "config",
      "--local",
      "http.https://github.com/.extraheader",
      "AUTHORIZATION: basic dXNlcjpwYXNz",
    ]);
    git(project, [
      "config",
      "--local",
      "url.https://bob:p4ss@evil.example/.insteadOf",
      "https://github.com/",
    ]);
    git(project, [
      "config",
      "--local",
      "credential.helper",
      "!sh -c 'echo password=topsecretvalue'",
    ]);

    let firstErr: SafeGitError | null = null;
    try {
      verifyWorktreeGitConfigUnchanged(record, { configScope: "full" });
    } catch (error) {
      firstErr = error as SafeGitError;
    }
    expect(firstErr).toBeInstanceOf(SafeGitError);
    const serialized = JSON.stringify({
      message: firstErr!.message,
      changedSettings: firstErr!.changedSettings,
    });
    expect(serialized).not.toContain("s3cr3t");
    expect(serialized).not.toContain("alice");
    expect(serialized).not.toContain("dXNlcjpwYXNz");
    expect(serialized).not.toContain("p4ss");
    expect(serialized).not.toContain("topsecretvalue");

    expect(firstErr!.changedSettings).toContainEqual({
      key: "remote.origin.url",
      before: null,
      after: "https://[redacted]@github.com/o/r.git",
    });
    expect(firstErr!.changedSettings).toContainEqual({
      key: "http.https://github.com/.extraheader",
      before: null,
      after: "AUTHORIZATION: [redacted]",
    });
    expect(firstErr!.changedSettings).toContainEqual({
      key: "url.https://[redacted]@evil.example/.insteadof",
      before: null,
      after: "https://github.com/",
    });

    // Changing only the masked password still changes pendingConfigHash (computed over exact unmasked snapshot).
    git(project, [
      "config",
      "--local",
      "remote.origin.url",
      "https://alice:differentpass@github.com/o/r.git",
    ]);
    let secondErr: SafeGitError | null = null;
    try {
      verifyWorktreeGitConfigUnchanged(record, { configScope: "full" });
    } catch (error) {
      secondErr = error as SafeGitError;
    }
    expect(secondErr!.pendingConfigHash).not.toBe(firstErr!.pendingConfigHash);
    expect(JSON.stringify(secondErr!.changedSettings)).not.toContain("differentpass");
  });
});
