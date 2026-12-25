import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { writeRunnerCredentials } from "clawql-agents";

import { runRunnerCli, runnerBackgroundArgv } from "./runner-cli.js";

describe("runner cli", () => {
  it("passes --no-sandbox to a background child when that flag was used", () => {
    expect(runnerBackgroundArgv({ noSandbox: true, cliPath: "/tmp/cli.js" })).toEqual([
      "/tmp/cli.js",
      "runner",
      "up",
      "--no-sandbox",
    ]);
    expect(runnerBackgroundArgv({ noSandbox: false, cliPath: "/tmp/cli.js" })).toEqual([
      "/tmp/cli.js",
      "runner",
      "up",
    ]);
  });

  it("does not print started when the background child exits", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "clawql-runner-bg-"));
    writeRunnerCredentials(
      {
        runnerId: "run_test",
        token: "token",
        url: "https://cloud.ontologiql.com",
        label: "test",
      },
      { CLAWQL_HOME: root }
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const code = await runRunnerCli({
      subcmd: "up",
      rest: [],
      flags: { background: true, noSandbox: true },
      env: { ...process.env, CLAWQL_HOME: root },
    });
    const printed = log.mock.calls.map((row) => String(row[0])).join("\n");
    log.mockRestore();
    err.mockRestore();
    expect(printed).not.toContain("Runner started in the background.");
    expect(code).toBe(1);
  });
});
