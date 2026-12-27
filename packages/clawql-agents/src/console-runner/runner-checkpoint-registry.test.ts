import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  getRunnerCheckpoint,
  isRunnerCheckpointId,
  pruneRunnerCheckpointsFrom,
  rememberRunnerCheckpoint,
  runnerCheckpointRegistryPath,
} from "./runner-checkpoint-registry.js";

describe("runner checkpoint registry", () => {
  it("stores checkpoint commit hashes under ~/.ClawQL/runner/checkpoints outside the worktree", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ckpt-reg-"));
    const env = { CLAWQL_HOME: home };
    const id = "ckpt_0123456789ab";

    rememberRunnerCheckpoint({
      sessionId: "acs_reg",
      checkpointId: id,
      beforeGitRef: "a".repeat(40),
      beforeHeadSha: "b".repeat(40),
      anchorRef: `refs/worktree/clawql/checkpoints/${id}`,
      at: "2026-12-26T00:00:00.000Z",
      messageId: "msg_1",
      untrackedTruncated: true,
      skippedPaths: ["big.bin"],
      transcriptLengthBeforeTurn: 2,
      env,
    });

    const path = runnerCheckpointRegistryPath("acs_reg", env);
    expect(path).toBe(join(home, "runner", "checkpoints", "acs_reg.json"));
    expect(existsSync(path)).toBe(true);

    const row = getRunnerCheckpoint("acs_reg", id, env);
    expect(row?.beforeGitRef).toBe("a".repeat(40));
    expect(row?.beforeHeadSha).toBe("b".repeat(40));
    expect(row?.untrackedTruncated).toBe(true);
    expect(row?.skippedPaths).toEqual(["big.bin"]);
    expect(row?.transcriptLengthBeforeTurn).toBe(2);
  });

  it("refuses invalid checkpoint ids and traversal session ids", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ckpt-bad-"));
    const env = { CLAWQL_HOME: home };

    expect(isRunnerCheckpointId("../etc/passwd")).toBe(false);
    expect(isRunnerCheckpointId("ckpt_short")).toBe(false);
    expect(isRunnerCheckpointId("ckpt_abcdef012345")).toBe(true);

    expect(() =>
      rememberRunnerCheckpoint({
        sessionId: "../escape",
        checkpointId: "ckpt_abcdef012345",
        beforeGitRef: "a".repeat(40),
        beforeHeadSha: "b".repeat(40),
        at: "2026-12-26T00:00:00.000Z",
        messageId: null,
        env,
      })
    ).toThrow(/single path segment/i);
  });

  it("prunes checkpoints at and after a rewound checkpoint", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ckpt-prune-"));
    const env = { CLAWQL_HOME: home };

    rememberRunnerCheckpoint({
      sessionId: "acs_p",
      checkpointId: "ckpt_111111111111",
      beforeGitRef: "1".repeat(40),
      beforeHeadSha: "1".repeat(40),
      at: "2026-12-26T00:01:00.000Z",
      messageId: "m1",
      transcriptLengthBeforeTurn: 0,
      env,
    });
    rememberRunnerCheckpoint({
      sessionId: "acs_p",
      checkpointId: "ckpt_222222222222",
      beforeGitRef: "2".repeat(40),
      beforeHeadSha: "2".repeat(40),
      at: "2026-12-26T00:02:00.000Z",
      messageId: "m2",
      transcriptLengthBeforeTurn: 2,
      env,
    });
    rememberRunnerCheckpoint({
      sessionId: "acs_p",
      checkpointId: "ckpt_333333333333",
      beforeGitRef: "3".repeat(40),
      beforeHeadSha: "3".repeat(40),
      at: "2026-12-26T00:03:00.000Z",
      messageId: "m3",
      transcriptLengthBeforeTurn: 4,
      env,
    });

    const pruned = pruneRunnerCheckpointsFrom("acs_p", "ckpt_222222222222", env);
    expect(pruned.previousCheckpointId).toBe("ckpt_111111111111");
    expect([...pruned.removedIds].sort()).toEqual(["ckpt_222222222222", "ckpt_333333333333"]);
    expect(getRunnerCheckpoint("acs_p", "ckpt_111111111111", env)).not.toBeNull();
    expect(getRunnerCheckpoint("acs_p", "ckpt_222222222222", env)).toBeNull();
  });
});
