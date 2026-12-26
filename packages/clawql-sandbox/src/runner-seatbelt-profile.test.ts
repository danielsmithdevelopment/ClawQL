import { describe, expect, it } from "vitest";

import {
  buildRunnerAgentSeatbeltProfile,
  RUNNER_KEYCHAIN_MACH_SERVICES,
} from "./seatbelt-profile.js";

describe("runner agent seatbelt profile", () => {
  it("keeps deny rules after the work-folder allow, including names with spaces and quotes", () => {
    const profile = buildRunnerAgentSeatbeltProfile({
      workDir: '/Users/dev/.ClawQL/worktrees/acs "one"',
      gitCommonDir: "/Users/dev/My App/.git",
      sessionGitDir: "/Users/dev/My App/.git/worktrees/acs",
      agentStateDirs: ["/Users/dev/.claude"],
      otherSessionWorkDirs: ["/Users/dev/.ClawQL/worktrees/other"],
      home: "/Users/dev",
      clawqlHome: "/Users/dev/.ClawQL",
    });
    const workAllow = profile.indexOf(
      '(allow file-write* (subpath "/Users/dev/.ClawQL/worktrees/acs \\"one\\""))'
    );
    const gitDeny = profile.indexOf(
      '(deny file-write* (literal "/Users/dev/.ClawQL/worktrees/acs \\"one\\"/.git"))'
    );
    const sshDeny = profile.lastIndexOf('(deny file-read* (subpath "/Users/dev/.ssh"))');
    expect(workAllow).toBeGreaterThan(-1);
    expect(gitDeny).toBeGreaterThan(workAllow);
    expect(sshDeny).toBeGreaterThan(gitDeny);
    expect(profile).toContain("(allow default)");
    expect(profile).not.toContain("(deny network*)");
    expect(profile).toContain("refs/heads/ontologiql");
    expect(profile).toContain("/Users/dev/.ClawQL/worktrees/other");
    expect(profile).toContain("/Users/dev/.netrc");
    expect(profile).toContain("/Users/dev/.npmrc");
    expect(profile).toContain("/Users/dev/.docker");
    expect(profile).toContain("/Users/dev/Library/Keychains");
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.securityd"))');
    expect(profile).not.toContain('(allow mach-lookup (global-name "com.apple.securityd"))');
    for (const name of RUNNER_KEYCHAIN_MACH_SERVICES) {
      expect(profile).toContain(`(deny mach-lookup (global-name "${name}"))`);
      expect(profile).not.toContain(`(allow mach-lookup (global-name "${name}"))`);
    }
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.securityd.xpc"))');
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.secd"))');
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.security.authhost"))');
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.securityd.ckks"))');
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.security.kcsharing"))');
  });

  it("allows ~/.claude.json only for Claude and keeps the Keychain blocked", () => {
    const claude = buildRunnerAgentSeatbeltProfile({
      workDir: "/Users/dev/.ClawQL/worktrees/acs",
      gitCommonDir: "/Users/dev/app/.git",
      sessionGitDir: "/Users/dev/app/.git/worktrees/acs",
      agentStateDirs: ["/Users/dev/.claude"],
      agentStateFiles: ["/Users/dev/.claude.json"],
      otherAgentStateFiles: [],
      home: "/Users/dev",
      clawqlHome: "/Users/dev/.ClawQL",
    });
    const other = buildRunnerAgentSeatbeltProfile({
      workDir: "/Users/dev/.ClawQL/worktrees/acs",
      gitCommonDir: "/Users/dev/app/.git",
      sessionGitDir: "/Users/dev/app/.git/worktrees/acs",
      agentStateDirs: ["/Users/dev/.codex"],
      otherAgentStateFiles: ["/Users/dev/.claude.json"],
      home: "/Users/dev",
      clawqlHome: "/Users/dev/.ClawQL",
    });
    expect(claude).toContain("(allow file-write*");
    expect(claude).toContain('(literal "/Users/dev/.claude.json")');
    expect(other).toContain('(deny file-read* (literal "/Users/dev/.claude.json"))');
    expect(other).not.toContain('(allow file-write*\n  (literal "/Users/dev/.claude.json")');
    expect(claude.lastIndexOf("/Users/dev/Library/Keychains")).toBeGreaterThan(
      claude.indexOf('(literal "/Users/dev/.claude.json")')
    );
  });

  it("allows this thread's temp folder and npm cache, and denies another agent's state folder", () => {
    const profile = buildRunnerAgentSeatbeltProfile({
      workDir: "/Users/dev/.ClawQL/worktrees/acs",
      gitCommonDir: "/Users/dev/app/.git",
      sessionGitDir: "/Users/dev/app/.git/worktrees/acs",
      agentStateDirs: ["/Users/dev/.claude"],
      otherAgentStateDirs: ["/Users/dev/.codex", "/Users/dev/.gemini"],
      threadTempDir: "/private/var/folders/xx/T/ontologiql-runner/acs",
      npmCacheDir: "/private/var/folders/xx/T/ontologiql-runner/acs/npm-cache",
      home: "/Users/dev",
      clawqlHome: "/Users/dev/.ClawQL",
    });
    expect(profile).toContain("/private/var/folders/xx/T/ontologiql-runner/acs");
    expect(profile).toContain("/Users/dev/.codex");
    expect(profile).toContain("/Users/dev/.gemini");
    expect(profile).not.toContain('(deny file-read* (subpath "/Users/dev/.claude"))');
  });
});
