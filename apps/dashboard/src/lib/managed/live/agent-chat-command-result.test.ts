import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { commandPassed, runRecordedCommand } from "./agent-chat-command-result";

describe("recorded command result", () => {
  it("passes only when the command itself exits 0", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-check-"));
    const ok = await runRecordedCommand({
      cwd,
      command: "printf pass",
      sessionId: "acs_test",
      orgId: "org_test",
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.passed).toBe(true);
    expect(ok.output).toBe("pass");

    const failed = await runRecordedCommand({
      cwd,
      command: "exit 7",
      sessionId: "acs_test",
      orgId: "org_test",
    });
    expect(failed.exitCode).toBe(7);
    expect(failed.passed).toBe(false);
    expect(commandPassed(null, null)).toBe(false);
    expect(commandPassed(0, "SIGTERM")).toBe(false);
  });

  it("does not pass runner credentials into the command environment", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-check-env-"));
    const previous = process.env.CLAWQL_SYNC_ACCESS_KEY_ID;
    process.env.CLAWQL_SYNC_ACCESS_KEY_ID = "must-not-leak";
    try {
      const result = await runRecordedCommand({
        cwd,
        command: "printf '%s' \"${CLAWQL_SYNC_ACCESS_KEY_ID-absent}\"",
        sessionId: "acs_test",
        orgId: "org_test",
      });
      expect(result.passed).toBe(true);
      expect(result.output).toBe("absent");
    } finally {
      if (previous === undefined) delete process.env.CLAWQL_SYNC_ACCESS_KEY_ID;
      else process.env.CLAWQL_SYNC_ACCESS_KEY_ID = previous;
    }
  });

  it("does not let the command read a token planted in the runner HOME npmrc", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-check-home-"));
    const runnerHome = await mkdtemp(join(tmpdir(), "clawql-runner-home-"));
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(runnerHome, ".npmrc"), "planted-npm-token\n");
    const previous = process.env.HOME;
    process.env.HOME = runnerHome;
    try {
      const result = await runRecordedCommand({
        cwd,
        sessionId: "acs_home",
        orgId: "org_home",
        command:
          'if grep -q planted-npm-token "$HOME/.npmrc" 2>/dev/null; then printf leaked; else printf clean; fi',
      });
      expect(result.passed).toBe(true);
      expect(result.output).toBe("clean");
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  it("points the command npm cache at this org only", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-check-cache-"));
    const result = await runRecordedCommand({
      cwd,
      sessionId: "acs_cache",
      orgId: "org_cache_alpha",
      command: 'printf %s "$npm_config_cache"',
    });
    expect(result.passed).toBe(true);
    expect(result.output.endsWith("/clawql-build-npm-cache/org_cache_alpha")).toBe(true);
    expect(result.output).not.toContain("org_cache_beta");
  });
});
