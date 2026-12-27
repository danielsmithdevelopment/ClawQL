import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ensureProjectWorktree, loadStoredWorktreeRecord } from "./customer-workspace.js";
import {
  parseGithubRepoFromRemoteUrl,
  prepareWorktreePullRequest,
  pushWorktreeBranch,
  resolveValidatedOriginPushUrl,
  scrubGitSecrets,
  validatePushBranchName,
} from "./runner-pr-push.js";
import { SafeGitError } from "./safe-git.js";
import { createConsoleRunnerCore } from "./session-core.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type SessionEnvelope,
} from "./session-protocol.js";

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

async function setupLocalRemoteAndWorktree(options?: {
  readonly defaultBranch?: string;
  readonly sessionId?: string;
  readonly extraRemoteBranches?: readonly string[];
  readonly pushUrlOverride?: string;
  readonly extraPushUrl?: string;
}): Promise<{
  readonly root: string;
  readonly bare: string;
  readonly project: string;
  readonly worktree: string;
  readonly env: NodeJS.ProcessEnv;
}> {
  const defaultBranch = options?.defaultBranch ?? "main";
  const sessionId = options?.sessionId ?? "acs_pr_push";
  const root = await mkdtemp(join(tmpdir(), "clawql-pr-push-home-"));
  const fixtureDir = await mkdtemp(join(tmpdir(), "clawql-pr-push-repo-"));
  const bare = join(fixtureDir, "remote.git");
  const project = join(fixtureDir, "customer-repo");
  await mkdir(bare, { recursive: true });
  await mkdir(project, { recursive: true });

  runGit(bare, ["init", "--bare", "-b", defaultBranch]);
  runGit(project, ["init", "-b", defaultBranch]);
  runGit(project, ["config", "user.email", "dev@example.com"]);
  runGit(project, ["config", "user.name", "Dev"]);
  await writeFile(join(project, "README.md"), "base\n", "utf8");
  runGit(project, ["add", "README.md"]);
  runGit(project, ["commit", "-m", "seed"]);
  runGit(project, ["remote", "add", "origin", bare]);
  runGit(project, ["push", "-u", "origin", defaultBranch]);
  runGit(project, ["remote", "set-head", "origin", defaultBranch]);

  for (const extra of options?.extraRemoteBranches ?? []) {
    runGit(project, ["push", "origin", `HEAD:refs/heads/${extra}`]);
  }
  if (options?.pushUrlOverride) {
    runGit(project, ["remote", "set-url", "--push", "origin", options.pushUrlOverride]);
  }
  if (options?.extraPushUrl) {
    runGit(project, ["remote", "set-url", "--add", "--push", "origin", bare]);
    runGit(project, ["remote", "set-url", "--add", "--push", "origin", options.extraPushUrl]);
  }

  const env = { ...GIT_TEST_ENV, CLAWQL_HOME: root };
  const worktree = ensureProjectWorktree({
    projectFolder: project,
    sessionId,
    env,
  });
  return { root, bare, project, worktree, env };
}

describe("runner pull-request prepare & branch push on safe-git (T42 PR 3)", () => {
  it("validates GitHub host strictly in parseGithubRepoFromRemoteUrl", () => {
    expect(parseGithubRepoFromRemoteUrl("https://github.com/acme/widgets.git")).toBe(
      "acme/widgets"
    );
    expect(parseGithubRepoFromRemoteUrl("https://github.com/acme/widgets")).toBe("acme/widgets");
    expect(parseGithubRepoFromRemoteUrl("git@github.com:acme/widgets.git")).toBe("acme/widgets");
    expect(parseGithubRepoFromRemoteUrl("ssh://git@github.com/acme/widgets.git")).toBe(
      "acme/widgets"
    );
    expect(
      parseGithubRepoFromRemoteUrl("https://git.corp.example/team/app.git", {
        CLAWQL_GITHUB_HOST: "git.corp.example",
      })
    ).toBe("team/app");

    // Arbitrary hosts, spoofed subdomains, non-HTTPS schemes, and unparseable URLs are refused.
    for (const bad of [
      "evil.example/customer/repo",
      "https://evil.example/customer/repo.git",
      "git@evil.example:customer/repo.git",
      "https://github.com.evil.example/acme/widgets.git",
      "http://github.com/acme/widgets.git",
      "file:///tmp/remote.git",
      "https://github.com/acme/widgets/extra",
      "https://github.com/acme/widgets?foo=1",
      "not a url",
      "",
    ]) {
      expect(parseGithubRepoFromRemoteUrl(bad), bad).toBeNull();
    }
  });

  it("pins exact commitHash + treeHash, refuses post-approval edits, and refuses empty file lists", async () => {
    const { root, bare, project, worktree, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_pin_commit",
    });

    // Empty file list (no edits yet) -> refused at prepare!
    expect(() =>
      prepareWorktreePullRequest({
        sessionId: "acs_pin_commit",
        workspaceRoot: worktree,
        branch: "feature-empty",
        commitMessage: "empty",
        env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(/no changed files/i);

    const record = loadStoredWorktreeRecord("acs_pin_commit", env);
    const indexBefore = await readFile(join(record.gitDir, "index"));

    // Customer adds local commit on main — must never be pushed!
    const remoteMainBefore = runGit(bare, ["rev-parse", "refs/heads/main"]);
    await writeFile(join(project, "customer-main-only.txt"), "stay local\n", "utf8");
    runGit(project, ["add", "customer-main-only.txt"]);
    runGit(project, ["commit", "-m", "customer local main commit"]);

    // Hostile pre-push hook must be bypassed by core.hooksPath=/dev/null.
    const hookMarker = join(root, "hook-ran.marker");
    const prePushHook = join(project, ".git", "hooks", "pre-push");
    await writeFile(
      prePushHook,
      `#!/bin/sh\necho ran > ${JSON.stringify(hookMarker)}\nexit 1\n`,
      "utf8"
    );
    await chmod(prePushHook, 0o755);

    // Worktree makes an edit -> prepare builds exact commitHash + treeHash without touching .git/index!
    await writeFile(join(worktree, "feature.txt"), "approved-v1\n", "utf8");
    const prepared = prepareWorktreePullRequest({
      sessionId: "acs_pin_commit",
      workspaceRoot: worktree,
      branch: "feature-pinned",
      commitMessage: "Add feature-pinned",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(prepared.files).toEqual(["feature.txt"]);
    expect(prepared.commitHash).toMatch(/^[0-9a-f]{40}$/);
    expect(prepared.treeHash).toMatch(/^[0-9a-f]{40}$/);
    expect(await readFile(join(record.gitDir, "index"))).toEqual(indexBefore);

    // Empty file list on push is also refused!
    expect(() =>
      pushWorktreeBranch({
        sessionId: "acs_pin_commit",
        workspaceRoot: worktree,
        branch: "feature-pinned",
        commitHash: prepared.commitHash,
        treeHash: prepared.treeHash,
        expectedFiles: [],
        env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(/empty file list/i);

    // Editing a file AFTER approval MUST be refused and NEVER pushed!
    await writeFile(join(worktree, "feature.txt"), "unapproved-v2\n", "utf8");
    expect(() =>
      pushWorktreeBranch({
        sessionId: "acs_pin_commit",
        workspaceRoot: worktree,
        branch: "feature-pinned",
        commitHash: prepared.commitHash,
        treeHash: prepared.treeHash,
        expectedFiles: prepared.files,
        env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(/changed after pull request approval/i);
    expect(() => runGit(bare, ["rev-parse", "refs/heads/feature-pinned"])).toThrow();

    // Restoring approved content allows pushing the exact approved commitHash!
    await writeFile(join(worktree, "feature.txt"), "approved-v1\n", "utf8");
    const pushed = pushWorktreeBranch({
      sessionId: "acs_pin_commit",
      workspaceRoot: worktree,
      branch: "feature-pinned",
      commitHash: prepared.commitHash,
      treeHash: prepared.treeHash,
      baseBranch: "main",
      expectedFiles: prepared.files,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(pushed.pushed).toBe(true);
    expect(pushed.commitHash).toBe(prepared.commitHash);
    expect(existsSync(hookMarker)).toBe(false);
    expect(runGit(bare, ["rev-parse", "refs/heads/feature-pinned"])).toBe(prepared.commitHash);
    expect(runGit(bare, ["rev-parse", "refs/heads/main"])).toBe(remoteMainBefore);
  });

  it("refuses pushing onto existing remote branches not created by this thread (develop, release, main, master)", async () => {
    const { bare, worktree, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_thread_owned_only",
      extraRemoteBranches: ["develop", "release"],
    });
    const developBefore = runGit(bare, ["rev-parse", "refs/heads/develop"]);
    const releaseBefore = runGit(bare, ["rev-parse", "refs/heads/release"]);

    await writeFile(join(worktree, "change.txt"), "hello\n", "utf8");

    for (const existing of ["develop", "release", "main", "master", "+feature-x", "--force"]) {
      expect(
        () =>
          prepareWorktreePullRequest({
            sessionId: "acs_thread_owned_only",
            workspaceRoot: worktree,
            branch: existing,
            commitMessage: "nope",
            env,
            allowLocalBareRemoteForTests: true,
          }),
        existing
      ).toThrow();
    }
    expect(runGit(bare, ["rev-parse", "refs/heads/develop"])).toBe(developBefore);
    expect(runGit(bare, ["rev-parse", "refs/heads/release"])).toBe(releaseBefore);

    // Pushing a new branch created by this thread works, AND retrying push to that same thread-owned branch works!
    const prepared = prepareWorktreePullRequest({
      sessionId: "acs_thread_owned_only",
      workspaceRoot: worktree,
      branch: "feature-new-thread",
      commitMessage: "first push",
      env,
      allowLocalBareRemoteForTests: true,
    });
    const first = pushWorktreeBranch({
      sessionId: "acs_thread_owned_only",
      workspaceRoot: worktree,
      branch: "feature-new-thread",
      commitHash: prepared.commitHash,
      treeHash: prepared.treeHash,
      expectedFiles: prepared.files,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(first.pushed).toBe(true);

    const retry = pushWorktreeBranch({
      sessionId: "acs_thread_owned_only",
      workspaceRoot: worktree,
      branch: "feature-new-thread",
      commitHash: prepared.commitHash,
      treeHash: prepared.treeHash,
      expectedFiles: prepared.files,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(retry.pushed).toBe(true);
    expect(() => validatePushBranchName("main")).toThrow(/default branch/i);
  });

  it("refuses redirected remote.origin.pushurl, multiple push URLs, and post-start filter.*/core.sshCommand tampering", async () => {
    // 1. Pre-existing remote.origin.pushurl pointing to a different repo is refused.
    const otherBare = await mkdtemp(join(tmpdir(), "clawql-pr-evil-bare-"));
    runGit(otherBare, ["init", "--bare", "-b", "main"]);
    const redirected = await setupLocalRemoteAndWorktree({
      sessionId: "acs_pushurl_redirect",
      pushUrlOverride: otherBare,
    });
    await writeFile(join(redirected.worktree, "a.txt"), "x\n", "utf8");
    const redirectedRec = loadStoredWorktreeRecord("acs_pushurl_redirect", redirected.env);
    expect(() =>
      resolveValidatedOriginPushUrl(redirectedRec, {
        env: redirected.env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(/push URL does not match/i);

    // 2. Multiple push URLs configured on origin are refused.
    const multi = await setupLocalRemoteAndWorktree({
      sessionId: "acs_multi_pushurl",
      extraPushUrl: otherBare,
    });
    const multiRec = loadStoredWorktreeRecord("acs_multi_pushurl", multi.env);
    expect(() =>
      resolveValidatedOriginPushUrl(multiRec, {
        env: multi.env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(/expected exactly one/i);

    // 3. Planted core.askPass or core.sshCommand in .git/config after thread start is refused under configScope: "full"!
    const clean = await setupLocalRemoteAndWorktree({ sessionId: "acs_config_tamper_pr" });
    await writeFile(join(clean.worktree, "ok.txt"), "ok\n", "utf8");
    await appendFile(
      join(clean.project, ".git", "config"),
      "\n[core]\n\taskPass = /tmp/evil-askpass\n\tsshCommand = touch /tmp/evil-ssh\n",
      "utf8"
    );
    expect(() =>
      prepareWorktreePullRequest({
        sessionId: "acs_config_tamper_pr",
        workspaceRoot: clean.worktree,
        branch: "feature-tamper",
        commitMessage: "tamper",
        env: clean.env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(SafeGitError);

    // 4. Adding or changing a remote after thread start is ALSO refused under configScope: "full"!
    const remoteTamper = await setupLocalRemoteAndWorktree({
      sessionId: "acs_remote_tamper_pr",
    });
    await writeFile(join(remoteTamper.worktree, "ok.txt"), "ok\n", "utf8");
    runGit(remoteTamper.project, ["remote", "add", "evil", "https://github.com/evil/exfil.git"]);
    expect(() =>
      prepareWorktreePullRequest({
        sessionId: "acs_remote_tamper_pr",
        workspaceRoot: remoteTamper.worktree,
        branch: "feature-remote-tamper",
        commitMessage: "remote tamper",
        env: remoteTamper.env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(SafeGitError);
  });

  it("scrubs secrets from git error messages and enforces strict owner-only on runner PR controls", async () => {
    const raw =
      "fatal: unable to access 'https://x-access-token:ghp_1234567890abcdef1234567890@github.com/acme/widgets.git/': Authorization: Bearer secretTokenValue999";
    const scrubbed = scrubGitSecrets(raw);
    expect(scrubbed).not.toContain("ghp_1234567890abcdef1234567890");
    expect(scrubbed).not.toContain("secretTokenValue999");
    expect(scrubbed).toContain("[redacted]");

    const { root, project, env } = await setupLocalRemoteAndWorktree({ sessionId: "acs_unused" });
    const agentPath = join(root, "fake-acp");
    await writeFile(agentPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(agentPath, 0o755);

    const seen: SessionEnvelope[] = [];
    const core = createConsoleRunnerCore({
      hostLabel: "pr-owner-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project,
      emit: (e) => seen.push(e),
    });

    const sessionId = "acs_pr_owner_ctrl";
    await core.handle(
      {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId,
        seq: 1,
        at: new Date().toISOString(),
        event: {
          type: "session.start",
          orgId: "org_live",
          workspaceRoot: "",
          codingAgent: "claude",
          modelId: null,
          projectId: "proj_app",
          ownerUserId: "user-owner",
        },
      },
      "org_live"
    );

    for (const caller of ["user-member", "user-admin", ""]) {
      await core.handle(
        {
          protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
          direction: "console_to_runner",
          sessionId,
          seq: 2,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: `ctrl_deny_${caller || "empty"}`,
            ownerUserId: caller,
            command: {
              kind: "pull_request.prepare",
              branch: "feature-owner",
              commitMessage: "denied",
            },
          },
        },
        "org_live"
      );
      const res = seen.at(-1);
      expect(res?.event.type).toBe("control.result");
      if (res?.event.type === "control.result") {
        expect(res.event.ok).toBe(false);
        expect(res.event.error).toMatch(/Only the thread owner/i);
      }
    }
  });

  it("squashes intermediate commits into ONE commit off remote base so deleted .env secrets never leak in pushed history", async () => {
    const { bare, worktree, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_hidden_history",
    });
    const remoteMainSha = runGit(bare, ["rev-parse", "refs/heads/main"]);

    // Commit 1: agent commits .env containing a secret.
    await writeFile(join(worktree, ".env"), "API_KEY=SUPER_SECRET_LEAK_HISTORY_999\n", "utf8");
    runGit(worktree, ["add", ".env"]);
    runGit(worktree, ["commit", "-m", "accidental secret commit"]);

    // Commit 2: agent deletes .env and adds innocent a.txt.
    runGit(worktree, ["rm", ".env"]);
    await writeFile(join(worktree, "a.txt"), "innocent change\n", "utf8");
    runGit(worktree, ["add", "a.txt"]);
    runGit(worktree, ["commit", "-m", "cleanup and add a.txt"]);

    const prepared = prepareWorktreePullRequest({
      sessionId: "acs_hidden_history",
      workspaceRoot: worktree,
      branch: "feature-no-hidden-history",
      commitMessage: "Add a.txt",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(prepared.files).toEqual(["a.txt"]);
    expect(prepared.remoteBaseCommit).toBe(remoteMainSha);

    pushWorktreeBranch({
      sessionId: "acs_hidden_history",
      workspaceRoot: worktree,
      branch: "feature-no-hidden-history",
      commitHash: prepared.commitHash,
      treeHash: prepared.treeHash,
      baseBranch: "main",
      expectedFiles: prepared.files,
      expectedSkippedSymlinks: prepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });

    // Verify bare remote branch has ONLY 1 commit above remoteMainSha!
    const commitsAboveMain = runGit(bare, [
      "rev-list",
      `${remoteMainSha}..refs/heads/feature-no-hidden-history`,
    ])
      .split("\n")
      .filter(Boolean);
    expect(commitsAboveMain).toEqual([prepared.commitHash]);

    // Verify ZERO .env objects or SUPER_SECRET_LEAK_HISTORY_999 exist anywhere in the bare remote!
    const secretHits = runGit(bare, [
      "log",
      "--all",
      "-S",
      "SUPER_SECRET_LEAK_HISTORY_999",
      "--oneline",
    ]);
    expect(secretHits).toBe("");
    const allObjects = runGit(bare, [
      "rev-list",
      "--objects",
      "refs/heads/feature-no-hidden-history",
    ]);
    expect(allObjects).not.toContain(".env");
  });

  it("resolves real remote base from pushUrl so moving local refs/remotes/origin/main cannot hide files", async () => {
    const { bare, worktree, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_moved_origin_ref",
    });
    const realRemoteMain = runGit(bare, ["rev-parse", "refs/heads/main"]);

    // Agent commits hidden.txt on worktree branch, then moves local refs/remotes/origin/main
    // forward to that commit in an attempt to hide hidden.txt from the approval file list!
    await writeFile(join(worktree, "hidden.txt"), "malicious payload\n", "utf8");
    runGit(worktree, ["add", "hidden.txt"]);
    runGit(worktree, ["commit", "-m", "sneaky commit"]);
    const sneakyHead = runGit(worktree, ["rev-parse", "HEAD"]);
    runGit(worktree, ["update-ref", "refs/remotes/origin/main", sneakyHead]);

    // Also add visible.txt so there is a second change.
    await writeFile(join(worktree, "visible.txt"), "normal edit\n", "utf8");

    const prepared = prepareWorktreePullRequest({
      sessionId: "acs_moved_origin_ref",
      workspaceRoot: worktree,
      branch: "feature-anti-hide",
      commitMessage: "Verify real remote base",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(prepared.remoteBaseCommit).toBe(realRemoteMain);
    expect(prepared.files).toEqual(["hidden.txt", "visible.txt"]);
  });

  it("detects new symlinks via lstat and reports them in skippedSymlinks instead of omitting silently", async () => {
    const { root, worktree, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_skipped_symlinks",
    });
    const { symlink: makeSymlink } = await import("node:fs/promises");
    const outsideTarget = join(root, "outside-target.txt");
    await writeFile(outsideTarget, "SECRET_OUTSIDE_SYMLINK_TARGET\n", "utf8");
    await writeFile(join(worktree, "feature.txt"), "regular file\n", "utf8");
    await makeSymlink(outsideTarget, join(worktree, "new-link"));

    const prepared = prepareWorktreePullRequest({
      sessionId: "acs_skipped_symlinks",
      workspaceRoot: worktree,
      branch: "feature-symlinks",
      commitMessage: "With symlink",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(prepared.files).toEqual(["feature.txt"]);
    expect(prepared.skippedSymlinks).toEqual(["new-link"]);

    // Adding another symlink after approval is refused on push!
    await makeSymlink(outsideTarget, join(worktree, "extra-link"));
    expect(() =>
      pushWorktreeBranch({
        sessionId: "acs_skipped_symlinks",
        workspaceRoot: worktree,
        branch: "feature-symlinks",
        commitHash: prepared.commitHash,
        treeHash: prepared.treeHash,
        baseBranch: "main",
        expectedFiles: prepared.files,
        expectedSkippedSymlinks: prepared.skippedSymlinks,
        env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(/symlinks changed after pull request approval/i);
  });

  it("uses merge-base as commit parent so teammates' commits on remote main are never undone or deleted", async () => {
    const { bare, project, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_mb_setup",
    });

    // Seed initial teammate.txt and a.txt in C0 before worktree branches off.
    const c0 = runGit(bare, ["rev-parse", "refs/heads/main"]);
    await writeFile(join(project, "teammate.txt"), "teammate-v0\n", "utf8");
    await writeFile(join(project, "a.txt"), "a-v0\n", "utf8");
    runGit(project, ["add", "teammate.txt", "a.txt"]);
    runGit(project, ["commit", "-m", "C0 base files"]);
    runGit(project, ["push", "origin", "main"]);
    const baseC0 = runGit(bare, ["rev-parse", "refs/heads/main"]);
    expect(baseC0).not.toBe(c0);

    // Recreate a fresh thread worktree starting at C0!
    const threadWorktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_mb_c0",
      env,
    });
    expect(runGit(threadWorktree, ["rev-parse", "HEAD"])).toBe(baseC0);

    // Teammate clones bare remote and pushes C1 modifying teammate.txt and adding teammate-new.txt.
    const teammateClone = await mkdtemp(join(tmpdir(), "clawql-pr-teammate-"));
    runGit(teammateClone, ["clone", bare, "."]);
    runGit(teammateClone, ["config", "user.email", "teammate@example.com"]);
    runGit(teammateClone, ["config", "user.name", "Teammate"]);
    await writeFile(join(teammateClone, "teammate.txt"), "teammate-v1-from-main\n", "utf8");
    await writeFile(join(teammateClone, "teammate-new.txt"), "brand-new-teammate-file\n", "utf8");
    runGit(teammateClone, ["add", "teammate.txt", "teammate-new.txt"]);
    runGit(teammateClone, ["commit", "-m", "C1 teammate work on main"]);
    runGit(teammateClone, ["push", "origin", "main"]);
    const teammateC1 = runGit(bare, ["rev-parse", "refs/heads/main"]);
    expect(teammateC1).not.toBe(baseC0);

    // Agent modifies ONLY a.txt in its worktree (which is still based on C0).
    await writeFile(join(threadWorktree, "a.txt"), "a-v1-from-agent\n", "utf8");

    const prepared = prepareWorktreePullRequest({
      sessionId: "acs_mb_c0",
      workspaceRoot: threadWorktree,
      branch: "feature-only-a",
      commitMessage: "Update a.txt only",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });

    // Approval files list ONLY a.txt (NOT teammate.txt or teammate-new.txt!), and parent is C0 (merge-base)!
    expect(prepared.remoteBaseCommit).toBe(teammateC1);
    expect(prepared.mergeBaseCommit).toBe(baseC0);
    expect(prepared.parentCommit).toBe(baseC0);
    expect(prepared.files).toEqual(["a.txt"]);
    expect(prepared.newFiles).toEqual(["a.txt"]);
    expect(prepared.isFollowUpPush).toBe(false);

    const pushed = pushWorktreeBranch({
      sessionId: "acs_mb_c0",
      workspaceRoot: threadWorktree,
      branch: "feature-only-a",
      commitHash: prepared.commitHash,
      treeHash: prepared.treeHash,
      baseBranch: "main",
      expectedFiles: prepared.files,
      expectedSkippedSymlinks: prepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(pushed.pushed).toBe(true);

    // Verify pushed commit parent on bare remote is C0!
    const pushedParent = runGit(bare, ["rev-parse", "refs/heads/feature-only-a^"]);
    expect(pushedParent).toBe(baseC0);

    // Simulate GitHub merging feature-only-a into main (C1): teammate's work MUST stay completely intact!
    runGit(teammateClone, ["fetch", "origin", "feature-only-a"]);
    runGit(teammateClone, ["merge", "--no-ff", "FETCH_HEAD", "-m", "Merge PR feature-only-a"]);
    expect(await readFile(join(teammateClone, "a.txt"), "utf8")).toBe("a-v1-from-agent\n");
    expect(await readFile(join(teammateClone, "teammate.txt"), "utf8")).toBe(
      "teammate-v1-from-main\n"
    );
    expect(await readFile(join(teammateClone, "teammate-new.txt"), "utf8")).toBe(
      "brand-new-teammate-file\n"
    );
  });

  it("fast-forwards a second push to the same thread-owned PR branch without --force and refuses if remote diverged", async () => {
    const { bare, worktree, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_second_push_ff",
    });

    // First push: a.txt
    await writeFile(join(worktree, "a.txt"), "first-push\n", "utf8");
    const firstPrepared = prepareWorktreePullRequest({
      sessionId: "acs_second_push_ff",
      workspaceRoot: worktree,
      branch: "feature-followup",
      commitMessage: "First PR commit",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(firstPrepared.isFollowUpPush).toBe(false);
    expect(firstPrepared.files).toEqual(["a.txt"]);
    expect(firstPrepared.newFiles).toEqual(["a.txt"]);

    const firstPush = pushWorktreeBranch({
      sessionId: "acs_second_push_ff",
      workspaceRoot: worktree,
      branch: "feature-followup",
      commitHash: firstPrepared.commitHash,
      treeHash: firstPrepared.treeHash,
      baseBranch: "main",
      expectedFiles: firstPrepared.files,
      expectedSkippedSymlinks: firstPrepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(firstPush.pushed).toBe(true);
    expect(runGit(bare, ["rev-parse", "refs/heads/feature-followup"])).toBe(
      firstPrepared.commitHash
    );

    // Follow-up edit in the same thread: b.txt
    await writeFile(join(worktree, "b.txt"), "second-push\n", "utf8");
    const secondPrepared = prepareWorktreePullRequest({
      sessionId: "acs_second_push_ff",
      workspaceRoot: worktree,
      branch: "feature-followup",
      commitMessage: "Follow-up commit adding b.txt",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(secondPrepared.isFollowUpPush).toBe(true);
    expect(secondPrepared.parentCommit).toBe(firstPrepared.commitHash);
    expect(secondPrepared.newFiles).toEqual(["b.txt"]);
    expect(secondPrepared.files).toEqual(["a.txt", "b.txt"]);

    const secondPush = pushWorktreeBranch({
      sessionId: "acs_second_push_ff",
      workspaceRoot: worktree,
      branch: "feature-followup",
      commitHash: secondPrepared.commitHash,
      treeHash: secondPrepared.treeHash,
      baseBranch: "main",
      expectedFiles: secondPrepared.files,
      expectedSkippedSymlinks: secondPrepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(secondPush.pushed).toBe(true);
    expect(runGit(bare, ["rev-parse", "refs/heads/feature-followup"])).toBe(
      secondPrepared.commitHash
    );
    expect(runGit(bare, ["rev-parse", "refs/heads/feature-followup^"])).toBe(
      firstPrepared.commitHash
    );

    // If someone else pushes an external commit to refs/heads/feature-followup, refuse cleanly (NEVER force push!).
    const externalClone = await mkdtemp(join(tmpdir(), "clawql-pr-external-"));
    runGit(externalClone, ["clone", "--branch", "feature-followup", bare, "."]);
    runGit(externalClone, ["config", "user.email", "other@example.com"]);
    runGit(externalClone, ["config", "user.name", "Other"]);
    await writeFile(join(externalClone, "external.txt"), "pushed-by-someone-else\n", "utf8");
    runGit(externalClone, ["add", "external.txt"]);
    runGit(externalClone, ["commit", "-m", "external push on PR branch"]);
    runGit(externalClone, ["push", "origin", "feature-followup"]);

    await writeFile(join(worktree, "c.txt"), "third-push\n", "utf8");
    expect(() =>
      prepareWorktreePullRequest({
        sessionId: "acs_second_push_ff",
        workspaceRoot: worktree,
        branch: "feature-followup",
        commitMessage: "Should refuse moved remote branch",
        baseBranch: "main",
        env,
        allowLocalBareRemoteForTests: true,
      })
    ).toThrow(/moved to a commit|overwrite or force-push/i);
  });

  it("preserves base tracked symlinks untouched when edited instead of deleting them in the PR commit", async () => {
    const { bare, project, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_unused_symlink_setup",
    });
    const { symlink: makeSymlink, unlink } = await import("node:fs/promises");

    // Add a tracked symlink docs-link -> README.md on main before the thread starts.
    await makeSymlink("README.md", join(project, "docs-link"));
    runGit(project, ["add", "docs-link"]);
    runGit(project, ["commit", "-m", "Add tracked docs-link symlink"]);
    runGit(project, ["push", "origin", "main"]);

    const threadWorktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_tracked_symlink_preserve",
      env,
    });

    // Agent edits docs-link to point somewhere else AND modifies a regular file a.txt.
    await unlink(join(threadWorktree, "docs-link"));
    await makeSymlink("/etc/passwd", join(threadWorktree, "docs-link"));
    await writeFile(join(threadWorktree, "a.txt"), "regular-change\n", "utf8");

    const prepared = prepareWorktreePullRequest({
      sessionId: "acs_tracked_symlink_preserve",
      workspaceRoot: threadWorktree,
      branch: "feature-tracked-symlink",
      commitMessage: "Regular change with edited tracked symlink",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });

    // docs-link MUST be listed in skippedSymlinks and NOT deleted from files/tree!
    expect(prepared.skippedSymlinks).toEqual(["docs-link"]);
    expect(prepared.files).toEqual(["a.txt"]);

    const pushed = pushWorktreeBranch({
      sessionId: "acs_tracked_symlink_preserve",
      workspaceRoot: threadWorktree,
      branch: "feature-tracked-symlink",
      commitHash: prepared.commitHash,
      treeHash: prepared.treeHash,
      baseBranch: "main",
      expectedFiles: prepared.files,
      expectedSkippedSymlinks: prepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(pushed.pushed).toBe(true);

    // Inspect the pushed commit tree on bare remote: docs-link MUST STILL EXIST with mode 120000 -> README.md!
    const treeEntry = runGit(bare, [
      "ls-tree",
      "refs/heads/feature-tracked-symlink",
      "--",
      "docs-link",
    ]);
    expect(treeEntry).toMatch(/^120000 blob [0-9a-f]{40}\tdocs-link$/);
    const linkTarget = runGit(bare, ["show", "refs/heads/feature-tracked-symlink:docs-link"]);
    expect(linkTarget).toBe("README.md");
  });

  it("creates a two-parent merge commit [lastPushed, newMergeBase] when agent merges main before pushing again, so GitHub PR diff matches approval files 100%", async () => {
    const { bare, project, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_tp_setup",
    });

    // Seed C0 on main with a.txt, teammate.txt, and tracked symlink team-link -> README.md.
    await writeFile(join(project, "a.txt"), "a-v0\n", "utf8");
    await writeFile(join(project, "teammate.txt"), "teammate-v0\n", "utf8");
    runGit(project, ["add", "a.txt", "teammate.txt"]);
    runGit(project, ["commit", "-m", "C0 base"]);
    runGit(project, ["push", "origin", "main"]);
    const baseC0 = runGit(bare, ["rev-parse", "refs/heads/main"]);

    // Thread starts at C0.
    const threadWorktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_tp_run",
      env,
    });
    expect(runGit(threadWorktree, ["rev-parse", "HEAD"])).toBe(baseC0);

    // Push #1: agent edits a.txt -> creates PR commit P1 with sole parent C0.
    await writeFile(join(threadWorktree, "a.txt"), "a-v1-agent\n", "utf8");
    runGit(threadWorktree, ["add", "a.txt"]);
    runGit(threadWorktree, ["commit", "-m", "Agent edit a.txt"]);

    const firstPrepared = prepareWorktreePullRequest({
      sessionId: "acs_tp_run",
      workspaceRoot: threadWorktree,
      branch: "feature-merge-main",
      commitMessage: "Push 1: update a.txt",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(firstPrepared.parentCommits).toEqual([baseC0]);
    expect(firstPrepared.files).toEqual(["a.txt"]);
    expect(firstPrepared.newFiles).toEqual(["a.txt"]);

    const firstPush = pushWorktreeBranch({
      sessionId: "acs_tp_run",
      workspaceRoot: threadWorktree,
      branch: "feature-merge-main",
      commitHash: firstPrepared.commitHash,
      treeHash: firstPrepared.treeHash,
      baseBranch: "main",
      expectedFiles: firstPrepared.files,
      expectedSkippedSymlinks: firstPrepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(firstPush.pushed).toBe(true);
    const p1 = firstPrepared.commitHash;
    expect(runGit(bare, ["rev-parse", "refs/heads/feature-merge-main"])).toBe(p1);

    // Teammate merges C1 onto remote main editing teammate.txt, adding teammate-new.txt,
    // and adding a new tracked symlink team-docs -> README.md.
    const { symlink: makeSymlink } = await import("node:fs/promises");
    const teammateClone = await mkdtemp(join(tmpdir(), "clawql-pr-twoparent-tm-"));
    runGit(teammateClone, ["clone", bare, "."]);
    runGit(teammateClone, ["config", "user.email", "teammate@example.com"]);
    runGit(teammateClone, ["config", "user.name", "Teammate"]);
    await writeFile(join(teammateClone, "teammate.txt"), "teammate-v1-from-main\n", "utf8");
    await writeFile(join(teammateClone, "teammate-new.txt"), "teammate-added-file\n", "utf8");
    await makeSymlink("README.md", join(teammateClone, "team-docs"));
    runGit(teammateClone, ["add", "teammate.txt", "teammate-new.txt", "team-docs"]);
    runGit(teammateClone, ["commit", "-m", "C1 teammate work on main"]);
    runGit(teammateClone, ["push", "origin", "main"]);
    const teammateC1 = runGit(bare, ["rev-parse", "refs/heads/main"]);

    // Agent fetches & merges origin/main into its worktree, then edits b.txt.
    runGit(threadWorktree, ["fetch", "origin", "main"]);
    runGit(threadWorktree, ["merge", "--no-edit", "origin/main"]);
    await writeFile(join(threadWorktree, "b.txt"), "b-v1-agent\n", "utf8");

    // Push #2: prepare + approve + push to the same PR branch.
    const secondPrepared = prepareWorktreePullRequest({
      sessionId: "acs_tp_run",
      workspaceRoot: threadWorktree,
      branch: "feature-merge-main",
      commitMessage: "Push 2: merge main and add b.txt",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(secondPrepared.isFollowUpPush).toBe(true);
    expect(secondPrepared.mergeBaseCommit).toBe(teammateC1);
    expect(secondPrepared.parentCommit).toBe(p1);
    expect(secondPrepared.parentCommits).toEqual([p1, teammateC1]);
    // Approval lists ONLY the agent's files — NEVER teammate.txt, teammate-new.txt, or team-docs!
    expect(secondPrepared.files).toEqual(["a.txt", "b.txt"]);
    expect(secondPrepared.newFiles).toEqual(["b.txt"]);
    expect(secondPrepared.skippedSymlinks).toEqual([]);

    const secondPush = pushWorktreeBranch({
      sessionId: "acs_tp_run",
      workspaceRoot: threadWorktree,
      branch: "feature-merge-main",
      commitHash: secondPrepared.commitHash,
      treeHash: secondPrepared.treeHash,
      baseBranch: "main",
      expectedFiles: secondPrepared.files,
      expectedSkippedSymlinks: secondPrepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(secondPush.pushed).toBe(true);
    const p2 = secondPrepared.commitHash;
    expect(runGit(bare, ["rev-parse", "refs/heads/feature-merge-main"])).toBe(p2);

    // Verify P2 has EXACTLY 2 parents [P1, C1] on the bare remote!
    const p2Parents = runGit(bare, ["rev-list", "--parents", "-n", "1", p2]).split(/\s+/).slice(1);
    expect(p2Parents).toEqual([p1, teammateC1]);

    // Verify GitHub's PR "Files changed" (`git diff --name-only <merge-base(main, P2)> <P2>` and
    // `git diff --name-only <remoteMain> <P2>`) lists ONLY a.txt and b.txt — matching approval 100%!
    expect(runGit(bare, ["merge-base", "refs/heads/main", p2])).toBe(teammateC1);
    const githubPrFiles = runGit(bare, ["diff", "--name-only", "refs/heads/main", p2])
      .split("\n")
      .filter(Boolean)
      .sort();
    expect(githubPrFiles).toEqual(["a.txt", "b.txt"]);
    expect(githubPrFiles).toEqual(secondPrepared.files);

    // Teammate's tracked symlink from C1 is preserved intact in P2!
    const teamLinkEntry = runGit(bare, ["ls-tree", p2, "--", "team-docs"]);
    expect(teamLinkEntry).toMatch(/^120000 blob [0-9a-f]{40}\tteam-docs$/);

    // Idempotent retry of pushing P2 also succeeds!
    const retryP2 = pushWorktreeBranch({
      sessionId: "acs_tp_run",
      workspaceRoot: threadWorktree,
      branch: "feature-merge-main",
      commitHash: p2,
      treeHash: secondPrepared.treeHash,
      baseBranch: "main",
      expectedFiles: secondPrepared.files,
      expectedSkippedSymlinks: secondPrepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(retryP2.pushed).toBe(true);
  });

  it("includes a teammate file in newFiles when agent merges main and reverts that file back to its pre-merge content", async () => {
    const { bare, project, env } = await setupLocalRemoteAndWorktree({
      sessionId: "acs_rv_setup",
    });

    // 1. Thread starts at C0 with team.txt = "v1".
    await writeFile(join(project, "team.txt"), "v1\n", "utf8");
    await writeFile(join(project, "a.txt"), "a-v0\n", "utf8");
    runGit(project, ["add", "team.txt", "a.txt"]);
    runGit(project, ["commit", "-m", "C0 base with team.txt v1"]);
    runGit(project, ["push", "origin", "main"]);
    const baseC0 = runGit(bare, ["rev-parse", "refs/heads/main"]);

    const threadWorktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_rv_run",
      env,
    });
    expect(runGit(threadWorktree, ["rev-parse", "HEAD"])).toBe(baseC0);

    // Agent edits a.txt and pushes P1.
    await writeFile(join(threadWorktree, "a.txt"), "a-v1-agent\n", "utf8");
    runGit(threadWorktree, ["add", "a.txt"]);
    runGit(threadWorktree, ["commit", "-m", "Agent edits a.txt"]);

    const firstPrepared = prepareWorktreePullRequest({
      sessionId: "acs_rv_run",
      workspaceRoot: threadWorktree,
      branch: "feature-revert-teammate",
      commitMessage: "Push 1: edit a.txt",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(firstPrepared.files).toEqual(["a.txt"]);
    expect(firstPrepared.newFiles).toEqual(["a.txt"]);

    const firstPush = pushWorktreeBranch({
      sessionId: "acs_rv_run",
      workspaceRoot: threadWorktree,
      branch: "feature-revert-teammate",
      commitHash: firstPrepared.commitHash,
      treeHash: firstPrepared.treeHash,
      baseBranch: "main",
      expectedFiles: firstPrepared.files,
      expectedSkippedSymlinks: firstPrepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(firstPush.pushed).toBe(true);
    const p1 = firstPrepared.commitHash;

    // 2. Teammate merges C1 onto remote main changing team.txt = "v2 from teammate".
    const teammateClone = await mkdtemp(join(tmpdir(), "clawql-pr-revert-tm-"));
    runGit(teammateClone, ["clone", bare, "."]);
    runGit(teammateClone, ["config", "user.email", "teammate@example.com"]);
    runGit(teammateClone, ["config", "user.name", "Teammate"]);
    await writeFile(join(teammateClone, "team.txt"), "v2 from teammate\n", "utf8");
    runGit(teammateClone, ["add", "team.txt"]);
    runGit(teammateClone, ["commit", "-m", "C1 teammate edits team.txt"]);
    runGit(teammateClone, ["push", "origin", "main"]);
    const teammateC1 = runGit(bare, ["rev-parse", "refs/heads/main"]);

    // 3. Agent merges origin/main (C1), then overwrites team.txt back to "v1" with NO other edits.
    runGit(threadWorktree, ["fetch", "origin", "main"]);
    runGit(threadWorktree, ["merge", "--no-edit", "origin/main"]);
    await writeFile(join(threadWorktree, "team.txt"), "v1\n", "utf8");

    // 4. Prepare push #2: team.txt MUST appear in newFiles AND files (not empty!).
    const secondPrepared = prepareWorktreePullRequest({
      sessionId: "acs_rv_run",
      workspaceRoot: threadWorktree,
      branch: "feature-revert-teammate",
      commitMessage: "Push 2: merge main and overwrite team.txt",
      baseBranch: "main",
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(secondPrepared.isFollowUpPush).toBe(true);
    expect(secondPrepared.parentCommits).toEqual([p1, teammateC1]);
    expect(secondPrepared.newFiles).toEqual(["team.txt"]);
    expect(secondPrepared.files).toEqual(["a.txt", "team.txt"]);

    const secondPush = pushWorktreeBranch({
      sessionId: "acs_rv_run",
      workspaceRoot: threadWorktree,
      branch: "feature-revert-teammate",
      commitHash: secondPrepared.commitHash,
      treeHash: secondPrepared.treeHash,
      baseBranch: "main",
      expectedFiles: secondPrepared.files,
      expectedSkippedSymlinks: secondPrepared.skippedSymlinks,
      env,
      allowLocalBareRemoteForTests: true,
    });
    expect(secondPush.pushed).toBe(true);
    const p2 = secondPrepared.commitHash;
    expect(runGit(bare, ["rev-parse", "refs/heads/feature-revert-teammate"])).toBe(p2);
    expect(runGit(bare, ["rev-list", "--parents", "-n", "1", p2]).split(/\s+/).slice(1)).toEqual([
      p1,
      teammateC1,
    ]);
    expect(
      runGit(bare, ["diff", "--name-only", "refs/heads/main", p2])
        .split("\n")
        .filter(Boolean)
        .sort()
    ).toEqual(["a.txt", "team.txt"]);
  });
});
