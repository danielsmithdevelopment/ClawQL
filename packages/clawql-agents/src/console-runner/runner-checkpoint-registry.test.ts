import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  getRunnerCheckpoint,
  isRunnerCheckpointId,
  rememberRunnerCheckpoint,
  readRunnerCheckpointFile,
} from "./runner-checkpoint-registry.js";

describe("runner checkpoint registry", () => {
  it("stores and reads checkpoint commits outside the worktree", () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-runner-"));
    const env = { CLAWQL_HOME: home };
    const sessionId = "acs_test123";
    const id = "ckpt_aabbccddeeff";
    expect(isRunnerCheckpointId(id)).toBe(true);
    rememberRunnerCheckpoint({
      sessionId,
      checkpointId: id,
      beforeGitRef: "a".repeat(40),
      at: "2026-12-26T00:00:00.000Z",
      messageId: null,
      env,
    });
    const row = getRunnerCheckpoint(sessionId, id, env);
    expect(row?.beforeGitRef).toBe("a".repeat(40));
    expect(readRunnerCheckpointFile(sessionId, env).checkpoints[id]).toBeTruthy();
    rmSync(home, { recursive: true, force: true });
  });
});
