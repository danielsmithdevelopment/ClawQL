/**
 * Startup sandbox check. Uses a real worktree, tries a commit, and cleans up.
 * Real `sandbox-exec` runs only on macOS.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { buildRunnerAgentSeatbeltProfile, realSandboxPath, sandboxExecArgv } from "clawql-sandbox";

import {
  ensureProjectWorktree,
  loadStoredWorktreeRecord,
  runnerHome,
  sessionNpmCacheDir,
  sessionThreadTempDir,
} from "./customer-workspace.js";
import { agentGitEnv, runGitBeforeAgent, runSafeGit } from "./safe-git.js";

export type SandboxProbeResult = {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly detail: string;
};

function gitInitRepo(project: string): void {
  runGitBeforeAgent(project, ["init"]);
  runGitBeforeAgent(project, ["config", "user.email", "runner@ontologiql.local"]);
  runGitBeforeAgent(project, ["config", "user.name", "Ontologiql runner"]);
  writeFileSync(join(project, "README.md"), "probe\n");
  runGitBeforeAgent(project, ["add", "README.md"]);
  runGitBeforeAgent(project, ["commit", "-m", "init"]);
}

export function prepareRunnerSandboxProbe(env: NodeJS.ProcessEnv = process.env): {
  readonly root: string;
  readonly worktree: string;
  readonly sessionId: string;
  readonly denied: string;
  readonly profilePath: string;
  readonly threadTempDir: string;
} {
  const home = runnerHome(env);
  const root = mkdtempSync(join(realSandboxPath(tmpdir()), "ontologiql-sandbox-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  gitInitRepo(project);
  const sessionId = "probe_session";
  const worktree = ensureProjectWorktree({
    projectFolder: project,
    sessionId,
    env: { ...env, CLAWQL_HOME: home },
  });
  const record = loadStoredWorktreeRecord(sessionId, { ...env, CLAWQL_HOME: home });
  const threadTempDir = sessionThreadTempDir(sessionId, env);
  const npmCacheDir = sessionNpmCacheDir(sessionId, env);
  mkdirSync(join(home, "runner"), { recursive: true, mode: 0o700 });
  const denied = join(home, "runner", "probe-denied.txt");
  writeFileSync(denied, "secret\n");
  const profile = buildRunnerAgentSeatbeltProfile({
    workDir: worktree,
    gitCommonDir: record.commonDir,
    sessionGitDir: record.gitDir,
    agentStateDirs: [],
    home: homedir(),
    clawqlHome: home,
    threadTempDir,
    npmCacheDir,
  });
  const profilePath = join(home, "runner", "probe.sb");
  writeFileSync(profilePath, profile);
  return { root, worktree, sessionId, denied, profilePath, threadTempDir };
}

export function cleanupRunnerSandboxProbe(
  probe: { readonly root: string; readonly sessionId: string; readonly worktree: string },
  env: NodeJS.ProcessEnv = process.env
): void {
  const home = runnerHome(env);
  rmSync(probe.root, { recursive: true, force: true });
  rmSync(probe.worktree, { recursive: true, force: true });
  rmSync(join(home, "runner", "records", `${probe.sessionId}.json`), { force: true });
  rmSync(join(home, "runner", "probe-denied.txt"), { force: true });
  rmSync(join(home, "runner", "probe.sb"), { force: true });
  rmSync(join(home, "session-repos", probe.sessionId), { recursive: true, force: true });
}

export function runRunnerSandboxProbe(env: NodeJS.ProcessEnv = process.env): SandboxProbeResult {
  if (process.platform !== "darwin") {
    return {
      ok: true,
      skipped: true,
      detail: "Linux CI skips real sandbox-exec checks.",
    };
  }
  const probe = prepareRunnerSandboxProbe(env);
  try {
    const record = loadStoredWorktreeRecord(probe.sessionId, env);
    const gitEnv = { ...process.env, ...agentGitEnv(record), TMPDIR: probe.threadTempDir };
    const readDenied = spawnSync(
      "sandbox-exec",
      sandboxExecArgv(probe.profilePath, {}, "/bin/cat", [probe.denied]),
      { encoding: "utf8" }
    );
    const writeOutside = spawnSync(
      "sandbox-exec",
      sandboxExecArgv(probe.profilePath, {}, "/usr/bin/touch", [
        join(homedir(), "Desktop", "ontologiql-probe"),
      ]),
      { encoding: "utf8" }
    );
    const writeInside = spawnSync(
      "sandbox-exec",
      sandboxExecArgv(probe.profilePath, {}, "/usr/bin/touch", [join(probe.worktree, "ok")]),
      { encoding: "utf8" }
    );
    writeFileSync(join(probe.worktree, "probe-commit.txt"), "commit\n");
    const add = spawnSync(
      "sandbox-exec",
      sandboxExecArgv(probe.profilePath, {}, "git", ["add", "probe-commit.txt"]),
      { encoding: "utf8", cwd: probe.worktree, env: gitEnv }
    );
    const commit = spawnSync(
      "sandbox-exec",
      sandboxExecArgv(probe.profilePath, {}, "git", [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-m",
        "probe",
      ]),
      { encoding: "utf8", cwd: probe.worktree, env: gitEnv }
    );
    const ok =
      readDenied.status !== 0 &&
      writeOutside.status !== 0 &&
      writeInside.status === 0 &&
      add.status === 0 &&
      commit.status === 0;
    return {
      ok,
      skipped: false,
      detail: ok ? "Sandbox check passed." : "The sandbox check failed. Agents will not start.",
    };
  } finally {
    cleanupRunnerSandboxProbe(probe, env);
  }
}

/** Linux-safe part of the startup check: make a worktree, commit with the saved record, clean up. */
export function runWorktreeCommitProbe(env: NodeJS.ProcessEnv = process.env): SandboxProbeResult {
  const probe = prepareRunnerSandboxProbe(env);
  try {
    const record = loadStoredWorktreeRecord(probe.sessionId, env);
    writeFileSync(join(probe.worktree, "probe-commit.txt"), "commit\n");
    runSafeGit(record, ["add", "probe-commit.txt"]);
    runSafeGit(record, ["commit", "-m", "probe"]);
    return { ok: true, skipped: false, detail: "Worktree commit check passed." };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      detail: error instanceof Error ? error.message : "Worktree commit check failed.",
    };
  } finally {
    cleanupRunnerSandboxProbe(probe, env);
  }
}
