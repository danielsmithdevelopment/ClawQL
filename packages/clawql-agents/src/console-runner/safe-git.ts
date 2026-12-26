/**
 * T11-safe git argv prefix for runner worktrees (no hooks, no fsmonitor, no external diff).
 */
import { execFile, type ExecFileOptions } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GIT_SAFE_PREFIX = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "diff.external=",
] as const;

export function gitBin(env: NodeJS.ProcessEnv | undefined): string {
  return env?.CLAWQL_AGENT_CHAT_GIT_BIN?.trim() || "git";
}

export async function runGitInDir(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  const bin = gitBin(env);
  const extra: ExecFileOptions = {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 120_000,
  };
  try {
    const result = await execFileAsync(bin, [...GIT_SAFE_PREFIX, ...args], extra);
    return {
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
    };
  } catch (cause) {
    const err = cause as { stdout?: string; stderr?: string; message?: string };
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
    const wrapped = new Error(detail || `git ${args.join(" ")} failed`);
    if (cause instanceof Error) wrapped.cause = cause;
    throw wrapped;
  }
}

/** Push uses the customer's normal git setup (outside the sandbox) but still disables hooks. */
export async function runGitPushInDir(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  const bin = gitBin(env);
  const hookSafe = ["-c", "core.hooksPath=/dev/null"] as const;
  try {
    const result = await execFileAsync(bin, [...hookSafe, ...args], {
      cwd,
      env: env ?? process.env,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 180_000,
    });
    return {
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
    };
  } catch (cause) {
    const err = cause as { stdout?: string; stderr?: string; message?: string };
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
    const wrapped = new Error(detail || `git ${args.join(" ")} failed`);
    if (cause instanceof Error) wrapped.cause = cause;
    throw wrapped;
  }
}
