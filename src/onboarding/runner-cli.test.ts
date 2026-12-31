import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runRunnerCli } from "./runner-cli.js";

describe("runner pair and unpair", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let checkpoints: string[];
  let work: string;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    home = mkdtempSync(join(tmpdir(), "clawql-runner-cli-"));
    env = { CLAWQL_HOME: home, CLAWQL_RUNNER_LAUNCH_AGENTS_DIR: join(home, "agents") };
    checkpoints = ["checkpoint-stores/acs_1.git", "checkpoints/acs_1.json"].map((path) =>
      join(home, "runner", path)
    );
    work = join(home, "worktrees", "acs_1", "app.txt");
    for (const path of [...checkpoints, work]) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "saved");
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it("removes saved checkpoints and keeps the work folders on unpair", async () => {
    expect(await runRunnerCli({ subcmd: "unpair", rest: [], flags: {}, env })).toBe(0);
    expect(checkpoints.map(existsSync)).toEqual([false, false]);
    expect(existsSync(work)).toBe(true);
  });

  it("removes checkpoints of an earlier pairing only once the new pairing works", async () => {
    const pair = (response: Response) =>
      runRunnerCli({
        subcmd: "pair",
        rest: [],
        flags: { code: "clpair_x", url: "http://127.0.0.1:9", label: "box" },
        env,
        fetchImpl: async () => response,
      });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await pair(new Response("{}", { status: 401 }))).toBe(1);
    expect(checkpoints.map(existsSync)).toEqual([true, true]);
    expect(await pair(Response.json({ runnerId: "rnr_1", token: "t" }))).toBe(0);
    expect(checkpoints.map(existsSync)).toEqual([false, false]);
    expect(existsSync(work)).toBe(true);
  });
});
