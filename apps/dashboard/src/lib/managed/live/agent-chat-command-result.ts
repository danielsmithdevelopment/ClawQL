/**
 * Run an org-stored command and record its own exit status.
 * A finished process with no exit code is not a pass.
 */
import { spawn } from "node:child_process";

import { buildNpmCacheDir, buildScratchHome, prepareBuildChildEnv } from "clawql-agents";

import { assertHostExecutionAllowed } from "@/lib/managed/live/hosted-execution-guard";

export type AgentChatCommandResult = {
  readonly command: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly output: string;
  readonly passed: boolean;
  readonly at: string;
};

const OUTPUT_CAP = 8_000;

export function commandPassed(exitCode: number | null, signal: string | null): boolean {
  return exitCode === 0 && !signal;
}

export async function runRecordedCommand(input: {
  readonly cwd: string;
  readonly command: string;
  readonly sessionId: string;
  readonly orgId: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatCommandResult> {
  assertHostExecutionAllowed("runRecordedCommand", input.env ?? process.env);
  const command = input.command.trim();
  if (!command) {
    throw new Error("A command is required.");
  }
  const timeoutMs = input.timeoutMs ?? 120_000;
  const env = await prepareBuildChildEnv({
    scratchHome: buildScratchHome(input.cwd, input.sessionId),
    cacheDir: buildNpmCacheDir(input.orgId, process.env),
  });
  return await new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", command], {
      cwd: input.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer) => {
      if (output.length >= OUTPUT_CAP) return;
      output = `${output}${chunk.toString("utf8")}`.slice(0, OUTPUT_CAP);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const exitCode = typeof code === "number" ? code : null;
      const signalName = signal ?? null;
      resolve({
        command,
        exitCode,
        signal: signalName,
        output: output.trim(),
        passed: commandPassed(exitCode, signalName),
        at: new Date().toISOString(),
      });
    });
  });
}
