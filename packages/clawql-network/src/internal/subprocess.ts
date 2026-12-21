import { spawn } from "node:child_process";

import { Effect } from "effect";

import { NetworkCommandError } from "../errors.js";

export type SpawnResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

export type SpawnOptions = {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Values stripped from command/stderr in thrown errors (auth keys, tokens). */
  readonly redact?: readonly string[];
};

export const redactSecrets = (text: string, secrets: readonly string[]): string => {
  let out = text;
  for (const secret of secrets) {
    const value = secret.trim();
    if (!value) continue;
    out = out.split(value).join("[redacted]");
  }
  return out;
};

export const spawnCollect = (
  command: string,
  args: readonly string[],
  options: SpawnOptions = {}
): Effect.Effect<SpawnResult, NetworkCommandError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<SpawnResult>((resolve, reject) => {
        const child = spawn(command, [...args], {
          env: { ...process.env, ...options.env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const secrets = options.redact ?? [];
        const commandLabel = redactSecrets([command, ...args].join(" "), secrets);
        const timer =
          options.timeoutMs !== undefined
            ? setTimeout(() => {
                child.kill("SIGKILL");
                reject(
                  new NetworkCommandError({
                    command: commandLabel,
                    exitCode: null,
                    stderr: redactSecrets(stderr, secrets),
                    message: `command timed out after ${options.timeoutMs}ms`,
                  })
                );
              }, options.timeoutMs)
            : undefined;

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", (err) => {
          if (timer) clearTimeout(timer);
          reject(
            new NetworkCommandError({
              command: commandLabel,
              exitCode: null,
              stderr: redactSecrets(String(err), secrets),
              message: redactSecrets(err.message, secrets),
            })
          );
        });
        child.on("close", (code) => {
          if (timer) clearTimeout(timer);
          const exitCode = code ?? 1;
          if (exitCode !== 0) {
            const safeStderr = redactSecrets(stderr, secrets);
            reject(
              new NetworkCommandError({
                command: commandLabel,
                exitCode,
                stderr: safeStderr,
                message: safeStderr.trim() || `exit ${exitCode}`,
              })
            );
            return;
          }
          resolve({ stdout, stderr, exitCode });
        });
      }),
    catch: (error) => {
      const secrets = options.redact ?? [];
      if (error instanceof NetworkCommandError) {
        return new NetworkCommandError({
          command: redactSecrets(error.command, secrets),
          exitCode: error.exitCode,
          stderr: redactSecrets(error.stderr, secrets),
          message: redactSecrets(error.message, secrets),
        });
      }
      return new NetworkCommandError({
        command: redactSecrets([command, ...args].join(" "), secrets),
        exitCode: null,
        stderr: redactSecrets(String(error), secrets),
        message: redactSecrets(error instanceof Error ? error.message : String(error), secrets),
      });
    },
  });

export const commandAvailable = (command: string): Effect.Effect<boolean, never> =>
  Effect.promise(async () => {
    try {
      const which = process.platform === "win32" ? "where" : "which";
      const child = spawn(which, [command], { stdio: "ignore" });
      return await new Promise<boolean>((resolve) => {
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code === 0));
      });
    } catch {
      return false;
    }
  });
