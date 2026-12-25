import { describe, expect, it } from "vitest";

import { buildRunnerAgentSeatbeltProfile } from "./seatbelt-profile.js";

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
  });
});
