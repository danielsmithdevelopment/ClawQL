import { existsSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  prepareRunnerSandboxProbe,
  runRunnerSandboxProbe,
  runWorktreeCommitProbe,
  cleanupRunnerSandboxProbe,
} from "./sandbox-probe.js";

describe("runner sandbox probe", () => {
  it("commits in a real worktree and cleans up", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-probe-home-"));
    const result = runWorktreeCommitProbe({ CLAWQL_HOME: root });
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, "worktrees", "probe_session"))).toBe(false);
    expect(existsSync(join(root, "runner", "probe-denied.txt"))).toBe(false);
    expect(existsSync(join(root, "runner", "probe.sb"))).toBe(false);
  });

  it("skips real sandbox-exec checks on Linux", () => {
    const result = runRunnerSandboxProbe({
      CLAWQL_HOME: mkdtempSync(join(tmpdir(), "clawql-probe-")),
    });
    if (process.platform === "darwin") {
      expect(result.skipped).toBe(false);
    } else {
      expect(result.skipped).toBe(true);
      expect(result.detail).toMatch(/skips real sandbox-exec/);
    }
  });

  it("prepares a real worktree for the Mac check", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-probe-prep-"));
    const probe = prepareRunnerSandboxProbe({ CLAWQL_HOME: root });
    try {
      expect(existsSync(join(probe.worktree, ".git"))).toBe(true);
      expect(existsSync(probe.profilePath)).toBe(true);
    } finally {
      cleanupRunnerSandboxProbe(probe, { CLAWQL_HOME: root });
    }
  });
});

describe.skipIf(process.platform !== "darwin")("runner sandbox probe on a Mac", () => {
  it("runs sandbox-exec against a real worktree", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-probe-mac-"));
    const result = runRunnerSandboxProbe({ CLAWQL_HOME: root });
    expect(result.skipped).toBe(false);
    expect(result.ok).toBe(true);
  });
});
