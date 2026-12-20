import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { commandPassed, runRecordedCommand } from "./agent-chat-command-result";

describe("recorded command result", () => {
  it("passes only when the command itself exits 0", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-check-"));
    const ok = await runRecordedCommand({ cwd, command: "printf pass" });
    expect(ok.exitCode).toBe(0);
    expect(ok.passed).toBe(true);
    expect(ok.output).toBe("pass");

    const failed = await runRecordedCommand({ cwd, command: "exit 7" });
    expect(failed.exitCode).toBe(7);
    expect(failed.passed).toBe(false);
    expect(commandPassed(null, null)).toBe(false);
    expect(commandPassed(0, "SIGTERM")).toBe(false);
  });
});
